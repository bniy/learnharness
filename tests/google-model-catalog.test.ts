import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { AUTH_PROVIDER_ENV_VARS } from "../src/core/auth-keys.ts";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-google-catalog-"));
const googleSnapshot = path.join(scratch, "google-model-catalog.json");
process.env.LH_DATA_DIR = scratch;
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");
for (const key of AUTH_PROVIDER_ENV_VARS) delete process.env[key];
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const {
	initializeGoogleModelCatalog,
	isEligibleGoogleChatModelId,
	parseGoogleModelsPage,
	refreshGoogleModelCatalog,
} = await import("../src/server/google-model-catalog.ts");
const { modelCatalog, refreshConnectionCatalog, validateModelsSettings } = await import("../src/server/model-catalog.ts");
const { initializeModelCatalog, refreshModelCatalog } = await import("../src/server/remote-model-catalog.ts");
const { callCost } = await import("../src/server/pricing.ts");
const { piEngineForSpec, piModels, isUnpricedCatalogModel } = await import("../src/agent/models.ts");
const { GET, POST } = await import("../app/api/models/route.ts");

function startupGoogleModel(dataDir: string, id: string) {
	const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
		let fetches = 0;
		globalThis.fetch = () => { fetches++; throw new Error("startup must not fetch"); };
		const { initializeGoogleModelCatalog } = await import("./src/server/google-model-catalog.ts");
		const { piModels, isUnpricedCatalogModel } = await import("./src/agent/models.ts");
		initializeGoogleModelCatalog();
		const model = piModels().getModel("google", ${JSON.stringify(id)});
		const unpriced = isUnpricedCatalogModel("google", ${JSON.stringify(id)});
		if (fetches) throw new Error("startup attempted to fetch");
		console.log(JSON.stringify({ model, unpriced }));
	`], { env: { ...process.env, LH_DATA_DIR: dataDir }, encoding: "utf-8", timeout: 15_000 });
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout) as { model: Record<string, unknown> | null; unpriced: boolean };
}

test("Google model ID filter admits Gemini 4+ and unnumbered Gemini chat models only", () => {
	for (const admitted of [
		"gemini-4-xenon",
		"gemini-4-krypton-preview",
		"gemini-4.5-pro",
		"gemini-5-alpha",
		"gemini-radon-preview",
		"gemini-exp-1206",
	]) {
		assert.equal(isEligibleGoogleChatModelId(admitted), true, `expected ${admitted} to be admitted`);
	}
	for (const rejected of [
		"gemini-3.8-flash-001",
		"gemini-3.5-flash",
		"gemini-3-flash-preview",
		"gemini-2.5-pro",
		"gemini-2.0-flash",
		"gemini-1.5-pro",
		"gemini-1.0-pro",
		"gemma-3-27b-it",
		"gemma-4-31b-it",
		"gemini-4-image",
		"gemini-4-flash-tts",
		"gemini-4-transcribe",
		"gemini-4-audio-preview",
		"gemini-4-live",
		"gemini-4-omni",
		"gemini-nano-banana-2.1",
		"gemini-4-decision",
		"gemini-4-robotics",
		"gemini-4-computer-use-preview",
		"gemini-embedding-001",
		"imagen-4.0-generate",
		"veo-3.0-generate",
		"genie-4",
		"lyria-3.5",
		"aqa",
		"gemini-4-xenon:free",
		"models/gemini-4-xenon",
		"..",
		"",
	]) {
		assert.equal(isEligibleGoogleChatModelId(rejected), false, `expected ${rejected} to be rejected`);
	}

	const page = parseGoogleModelsPage({
		models: [
			{
				name: "models/gemini-4-xenon",
				displayName: "Gemini 4 Xenon",
				inputTokenLimit: 2_000_000,
				outputTokenLimit: 131_072,
				supportedGenerationMethods: ["generateContent", "countTokens"],
				thinking: true,
			},
			{
				name: "models/gemini-4-fast-no-think",
				displayName: "bad\u0000name",
				supportedGenerationMethods: ["generateContent"],
				thinking: false,
			},
			{
				name: "models/gemini-4-embed-only",
				displayName: "Embed Only",
				supportedGenerationMethods: ["embedContent"],
				thinking: false,
			},
			{
				name: "tunedModels/gemini-4-custom",
				displayName: "Tuned",
				supportedGenerationMethods: ["generateContent"],
			},
			{
				name: "models/gemini-3.8-flash-001",
				displayName: "Legacy 3.8",
				supportedGenerationMethods: ["generateContent"],
				thinking: true,
			},
		],
		nextPageToken: "page-2",
	});
	assert.equal(page.nextPageToken, "page-2");
	assert.deepEqual(page.models.map((m) => m.id), ["gemini-4-xenon", "gemini-4-fast-no-think"]);
	assert.equal(page.models[0]!.name, "Gemini 4 Xenon");
	assert.equal(page.models[0]!.contextWindow, 2_000_000);
	assert.equal(page.models[0]!.maxTokens, 131_072);
	assert.equal(page.models[0]!.reasoning, true);
	assert.deepEqual(page.models[0]!.thinkingLevelMap, {
		off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null,
	});
	assert.equal(page.models[1]!.name, "gemini-4-fast-no-think");
	assert.equal(page.models[1]!.contextWindow, 1_048_576);
	assert.equal(page.models[1]!.maxTokens, 65_536);
	assert.equal(page.models[1]!.reasoning, false);
	assert.equal(page.models[1]!.thinkingLevelMap, undefined);
});

test("live Google discovery paginates, caches per key, stays unpriced until curated, persists offline, and dispatches", async (t) => {
	const requests: { url: string; apiKey: string | null }[] = [];
	const handlers: ((url: URL, init: RequestInit) => Response | Promise<Response>)[] = [];
	t.mock.method(globalThis, "fetch", async (input: URL | string, init: RequestInit = {}) => {
		const url = input instanceof URL ? input : new URL(String(input));
		const headers = new Headers(init.headers);
		requests.push({ url: url.href, apiKey: headers.get("x-goog-api-key") });
		const next = handlers.shift();
		assert.ok(next, `unexpected fetch to ${url.href}`);
		return next(url, init);
	});

	initializeModelCatalog();
	initializeGoogleModelCatalog();
	assert.equal(await refreshGoogleModelCatalog({ force: true }), "no-key");
	assert.equal(requests.length, 0);

	// Returning only models already bundled in pi-ai produces "unchanged" and no snapshot file.
	process.env.GEMINI_API_KEY = "AIzaSy-test-key-one-000001";
	handlers.push((url, init) => {
		assert.equal(url.origin, "https://generativelanguage.googleapis.com");
		assert.equal(url.pathname, "/v1beta/models");
		assert.equal(url.searchParams.get("key"), null, "API key must never be in URL query");
		assert.equal(init.redirect, "error");
		assert.equal(init.cache, "no-store");
		assert.equal(init.credentials, "omit");
		return Response.json({
			models: [
				{ name: "models/gemini-4-argon", displayName: "Overridden Argon", supportedGenerationMethods: ["generateContent"], thinking: true },
				{ name: "models/gemini-4-neon", displayName: "Overridden Neon", supportedGenerationMethods: ["generateContent"], thinking: true },
			],
		});
	});
	assert.equal(await refreshGoogleModelCatalog({ allowInTest: true }), "unchanged");
	assert.equal(fs.existsSync(googleSnapshot), false);
	assert.equal(requests[0]?.apiKey, "AIzaSy-test-key-one-000001");

	// Within the 30m TTL for the same key, auto-refresh returns "cached" with zero network calls.
	assert.equal(await refreshGoogleModelCatalog({ allowInTest: true }), "cached");
	assert.equal(requests.length, 1);

	// Default call in NODE_ENV=test skips network even for a brand-new key.
	process.env.GEMINI_API_KEY = "AIzaSy-test-key-two-000002";
	assert.equal(await refreshGoogleModelCatalog(), "cached");
	assert.equal(requests.length, 1);

	// Key change bypasses the previous key's TTL; pagination merges across pages.
	handlers.push((url) => {
		assert.equal(url.searchParams.get("pageToken"), null);
		return Response.json({
			models: [
				{ name: "models/gemini-4-argon", displayName: "Should Not Override Bundled", supportedGenerationMethods: ["generateContent"], thinking: true },
				{
					name: "models/gemini-4-xenon",
					displayName: "Gemini 4 Xenon",
					inputTokenLimit: 1_048_576,
					outputTokenLimit: 65_536,
					supportedGenerationMethods: ["generateContent"],
					thinking: true,
				},
			],
			nextPageToken: "tok-2",
		});
	});
	handlers.push((url) => {
		assert.equal(url.searchParams.get("pageToken"), "tok-2");
		return Response.json({
			models: [
				{
					name: "models/gemini-radon-preview",
					displayName: "Gemini Radon Preview",
					inputTokenLimit: 524_288,
					outputTokenLimit: 32_768,
					supportedGenerationMethods: ["generateContent"],
					thinking: false,
				},
				{
					name: "models/gemini-3.9-flash-preview",
					displayName: "Ignored 3.x",
					supportedGenerationMethods: ["generateContent"],
					thinking: true,
				},
			],
		});
	});
	assert.equal(await refreshGoogleModelCatalog({ allowInTest: true }), "updated");
	assert.equal(requests.length, 3);
	assert.equal(requests[1]?.apiKey, "AIzaSy-test-key-two-000002");
	assert.equal(requests[2]?.apiKey, "AIzaSy-test-key-two-000002");

	// Disk snapshot contains discovered models and zero key material.
	const saved = fs.readFileSync(googleSnapshot, "utf-8");
	assert.ok(saved.includes("gemini-4-xenon") && saved.includes("gemini-radon-preview"));
	assert.ok(!saved.includes("AIzaSy"));

	// Catalog projection, pricing, validation, and bundled precedence.
	const catalog = modelCatalog();
	const argonDto = catalog.models.find((m) => m.provider === "google" && m.id === "gemini-4-argon");
	const xenonDto = catalog.models.find((m) => m.provider === "google" && m.id === "gemini-4-xenon");
	const radonDto = catalog.models.find((m) => m.provider === "google" && m.id === "gemini-radon-preview");
	assert.equal(argonDto?.name, "Gemini 4 Argon");
	assert.ok(argonDto?.cost && argonDto.cost.input > 0);
	assert.ok(xenonDto);
	assert.equal(xenonDto!.name, "Gemini 4 Xenon");
	assert.equal(xenonDto!.cost, null);
	assert.deepEqual(xenonDto!.input, ["text", "image"]);
	assert.deepEqual(xenonDto!.supportedLevels, ["low", "medium", "high", "xhigh"]);
	assert.ok(radonDto);
	assert.equal(radonDto!.cost, null);
	assert.deepEqual(radonDto!.supportedLevels, ["off"]);
	assert.equal(catalog.models.some((m) => m.id === "gemini-3.9-flash-preview"), false);
	assert.equal(callCost({ inputTokens: 1000, outputTokens: 1000 }, "google:gemini-4-xenon"), null);
	assert.equal(isUnpricedCatalogModel("google", "gemini-4-xenon"), true);
	assert.deepEqual(validateModelsSettings({
		strong: { model: { provider: "google", id: "gemini-4-xenon" } },
		vision: { model: { provider: "google", id: "gemini-4-xenon" } },
	}), { ok: true });

	// Engine resolves unset thinking to "medium" and reaches Google SDK payload with thinkingLevel.
	const engine = piEngineForSpec({ provider: "google", id: "gemini-4-xenon" });
	assert.equal(engine.level, "medium");
	let capturedPayload: Record<string, unknown> | undefined;
	const streamResult = await engine.streamFn(engine.model, normalizeContext({
		messages: [{ role: "user", content: "Offline payload check", timestamp: 1 }],
	}), {
		onPayload(payload) {
			capturedPayload = payload as Record<string, unknown>;
			throw new Error("STOP_BEFORE_NETWORK");
		},
	}).result();
	assert.equal(streamResult.stopReason, "error");
	assert.equal(streamResult.errorMessage, "STOP_BEFORE_NETWORK");
	assert.equal(capturedPayload?.model, "gemini-4-xenon");
	const config = capturedPayload?.config as { thinkingConfig?: { thinkingLevel?: string } } | undefined;
	assert.equal(config?.thinkingConfig?.thinkingLevel, "MEDIUM");

	// Fresh startup restores persisted Google models offline without network calls.
	const restored = startupGoogleModel(scratch, "gemini-4-xenon");
	assert.equal(restored.model?.name, "Gemini 4 Xenon");
	assert.equal(restored.unpriced, true);

	// When pi.dev later ships curated metadata for gemini-4-xenon, pi.dev wins and pricing activates.
	handlers.push((url) => {
		assert.equal(url.href, "https://pi.dev/api/models/providers/google?types=chat");
		return Response.json([{
			id: "gemini-4-xenon",
			name: "Gemini 4 Xenon (Curated)",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 65_536,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null },
			type: "chat",
		}]);
	});
	assert.equal(await refreshModelCatalog(), "updated");
	assert.equal(isUnpricedCatalogModel("google", "gemini-4-xenon"), false);
	const curatedDto = modelCatalog().models.find((m) => m.provider === "google" && m.id === "gemini-4-xenon");
	assert.equal(curatedDto?.name, "Gemini 4 Xenon (Curated)");
	assert.deepEqual(curatedDto?.cost, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 });
	assert.ok((callCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, "google:gemini-4-xenon") ?? 0) > 0);
	assert.equal(piModels().getModels("google").filter((m) => m.id === "gemini-4-xenon").length, 1);

	// GET /api/models stays resilient when Google discovery is unavailable.
	await refreshConnectionCatalog("google");
	const getRes = await GET();
	assert.equal(getRes.status, 200);

	// POST /api/models force-refreshes both pi.dev and Google; upgrades unchanged -> updated.
	handlers.push((url) => {
		assert.equal(url.origin, "https://pi.dev");
		return Response.json([]);
	});
	handlers.push((url) => {
		assert.equal(url.origin, "https://generativelanguage.googleapis.com");
		return Response.json({
			models: [{
				name: "models/gemini-4-krypton",
				displayName: "Gemini 4 Krypton",
				supportedGenerationMethods: ["generateContent"],
				thinking: true,
			}],
		});
	});
	const postUpdated = await POST();
	assert.equal(postUpdated.status, 200);
	const postUpdatedBody = await postUpdated.json() as { outcome: string; catalog: { models: { id: string }[] } };
	assert.equal(postUpdatedBody.outcome, "updated");
	assert.ok(postUpdatedBody.catalog.models.some((m) => m.id === "gemini-4-krypton"));

	// POST /api/models returns 502 if Google fails when Google is the sole configured key.
	handlers.push(() => Response.json([]));
	handlers.push(() => new Response(null, { status: 500 }));
	const postFailed = await POST();
	assert.equal(postFailed.status, 502);

	delete process.env.GEMINI_API_KEY;
});
