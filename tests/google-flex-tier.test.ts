import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeContext, type Usage } from "@earendil-works/pi-ai";
import {
	FACTORY_SETTINGS,
	GOOGLE_FLEX_TIERS,
	accumulateJobUsage,
	isFlexUsage,
	isGoogleFlexTier,
	markFlexUsage,
	piUsageToStep,
	resolveSettings,
	sanitizeUserSettings,
	type GoogleFlexTier,
} from "../src/core/index.ts";
import { parseAgentSettingsBody } from "../src/server/settings-body.ts";
import { callCost, jobCost, turnCost } from "../src/server/pricing.ts";
import { callUsage } from "../src/agent/subagents/extraction.ts";
import {
	GOOGLE_FLEX_MAX_RETRIES,
	configureGoogleFlexTier,
	piEngineForSpec,
} from "../src/agent/models.ts";
import { composeGoogleFlexTier } from "../components/settings/agent-section.tsx";

function googleSseOk(text = "ok") {
	const chunk = {
		candidates: [{
			content: { role: "model", parts: [{ text }] },
			finishReason: "STOP",
		}],
		usageMetadata: {
			promptTokenCount: 1000,
			candidatesTokenCount: 200,
			thoughtsTokenCount: 0,
			totalTokenCount: 1200,
		},
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

describe("Google Flex tier settings schema, resolution, validation, and UI composer", () => {
	it("defaults to off and sanitizes valid/invalid stored values", () => {
		assert.equal(FACTORY_SETTINGS.agent.googleFlexTier, "off");
		assert.equal(resolveSettings(null).agent.googleFlexTier, "off");
		for (const tier of GOOGLE_FLEX_TIERS) {
			assert.equal(isGoogleFlexTier(tier), true);
			const cleaned = sanitizeUserSettings({ version: 1, agent: { googleFlexTier: tier } });
			assert.equal(cleaned?.agent?.googleFlexTier, tier);
			assert.equal(resolveSettings(cleaned).agent.googleFlexTier, tier);
		}
		for (const bad of ["flex", "priority", "standard", true, 1, null, {}]) {
			assert.equal(isGoogleFlexTier(bad), false);
			const cleaned = sanitizeUserSettings({ version: 1, agent: { googleFlexTier: bad as never } });
			assert.equal(cleaned?.agent?.googleFlexTier, undefined);
			assert.equal(resolveSettings(cleaned).agent.googleFlexTier, "off");
		}
	});

	it("parseAgentSettingsBody accepts valid values and rejects invalid values strictly", () => {
		for (const tier of GOOGLE_FLEX_TIERS) {
			assert.deepEqual(parseAgentSettingsBody({ googleFlexTier: tier }), {
				ok: true,
				settings: { googleFlexTier: tier },
			});
		}
		const rejected = parseAgentSettingsBody({ googleFlexTier: "priority" });
		assert.equal(rejected.ok, false);
		assert.match(rejected.error, /googleFlexTier/);
	});

	it("composeGoogleFlexTier updates googleFlexTier while preserving sibling agent fields", () => {
		const updated = composeGoogleFlexTier({ workerRequestConcurrency: 4, tools: { research: false } }, "background");
		assert.deepEqual(updated, {
			workerRequestConcurrency: 4,
			tools: { research: false },
			googleFlexTier: "background",
		});
	});
});

describe("Google Flex tier runtime dispatch, retries, and usage tagging", () => {
	it("applies Flex based on mode and background purpose without touching non-Google providers", async () => {
		let mode: GoogleFlexTier = "off";
		configureGoogleFlexTier(() => mode);
		const savedKey = process.env.GEMINI_API_KEY;
		const savedOpenAI = process.env.OPENAI_API_KEY;
		process.env.GEMINI_API_KEY = "AIzaSy-flex-test-key-000001";
		process.env.OPENAI_API_KEY = "sk-flex-test-key-000001";

		async function runGoogle(background: boolean | (() => boolean)) {
			const engine = piEngineForSpec({ provider: "google", id: "gemini-4-hydrogen" }, background);
			const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
			let observedPayload: Record<string, unknown> | undefined;
			const events: string[] = [];
			const stream = engine.streamFn(engine.model, normalizeContext({
				messages: [{ role: "user", content: "Hello", timestamp: 1 }],
			}), {
				maxRetries: 0,
				onPayload(payload) {
					observedPayload = payload as Record<string, unknown>;
				},
				fetch: async (input, init) => {
					const req = new Request(input, init);
					const body = JSON.parse(await req.text()) as Record<string, unknown>;
					requests.push({ url: req.url, headers: req.headers, body });
					return googleSseOk();
				},
			});
			let doneFlexFlag: boolean | undefined;
			for await (const ev of stream) {
				events.push(ev.type);
				if (ev.type === "done") doneFlexFlag = isFlexUsage(ev.message.usage);
			}
			const result = await stream.result();
			return { requests, observedPayload, result, doneFlexFlag, events };
		}

		try {
			// Mode: off -> neither foreground nor background uses Flex.
			mode = "off";
			const offBg = await runGoogle(true);
			assert.equal(offBg.requests.length, 1);
			assert.equal(offBg.requests[0]!.body.serviceTier, undefined);
			assert.equal(offBg.requests[0]!.headers.get("x-server-timeout"), null);
			assert.equal(isFlexUsage(offBg.result.usage), false);
			assert.equal(offBg.doneFlexFlag, false);

			// Mode: background -> foreground skips Flex; background applies Flex.
			mode = "background";
			const bgModeForeground = await runGoogle(false);
			assert.equal(bgModeForeground.requests[0]!.body.serviceTier, undefined);
			assert.equal(isFlexUsage(bgModeForeground.result.usage), false);

			const bgModeBackground = await runGoogle(() => true);
			assert.equal((bgModeBackground.observedPayload?.config as Record<string, unknown>)?.serviceTier, "flex");
			assert.equal(bgModeBackground.requests[0]!.body.serviceTier, "flex");
			assert.equal(bgModeBackground.requests[0]!.headers.get("x-server-timeout"), "600");
			assert.equal(isFlexUsage(bgModeBackground.result.usage), true);
			assert.equal(bgModeBackground.doneFlexFlag, true);

			// Mode: all -> foreground also uses Flex.
			mode = "all";
			const allModeForeground = await runGoogle(false);
			assert.equal(allModeForeground.requests[0]!.body.serviceTier, "flex");
			assert.equal(allModeForeground.requests[0]!.headers.get("x-server-timeout"), "600");
			assert.equal(isFlexUsage(allModeForeground.result.usage), true);

			// Non-Google providers stay untouched even when mode is "all".
			const openaiEngine = piEngineForSpec({ provider: "openai", id: "gpt-4o-mini" }, true);
			const openaiRequests: { headers: Headers; body: Record<string, unknown> }[] = [];
			await openaiEngine.streamFn(openaiEngine.model, normalizeContext({
				messages: [{ role: "user", content: "Hello", timestamp: 1 }],
			}), {
				maxRetries: 0,
				fetch: async (input, init) => {
					const req = new Request(input, init);
					openaiRequests.push({ headers: req.headers, body: JSON.parse(await req.text()) as Record<string, unknown> });
					return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
				},
			}).result();
			assert.equal(openaiRequests.length, 1);
			assert.equal(openaiRequests[0]!.body.service_tier, undefined);
			assert.equal(openaiRequests[0]!.headers.get("x-server-timeout"), null);
		} finally {
			configureGoogleFlexTier(() => "off");
			if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
			if (savedOpenAI === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = savedOpenAI;
		}
	});

	it("retries Flex 503 errors with GOOGLE_FLEX_MAX_RETRIES and never silently falls back to Standard", async () => {
		configureGoogleFlexTier(() => "all");
		const savedKey = process.env.GEMINI_API_KEY;
		process.env.GEMINI_API_KEY = "AIzaSy-flex-retry-key-000001";
		const tiers: unknown[] = [];
		try {
			const engine = piEngineForSpec({ provider: "google", id: "gemini-4-hydrogen" }, true);
			const result = await engine.streamFn(engine.model, normalizeContext({
				messages: [{ role: "user", content: "Retry test", timestamp: 1 }],
			}), {
				maxRetryDelayMs: 1,
				fetch: async (input, init) => {
					const req = new Request(input, init);
					const body = JSON.parse(await req.text()) as Record<string, unknown>;
					tiers.push(body.serviceTier);
					return new Response(JSON.stringify({ error: { code: 503, message: "Flex capacity busy", status: "UNAVAILABLE" } }), {
						status: 503,
						headers: { "content-type": "application/json", "retry-after": "0" },
					});
				},
			}).result();
			assert.equal(result.stopReason, "error");
			assert.equal(tiers.length, GOOGLE_FLEX_MAX_RETRIES + 1);
			assert.ok(tiers.every((tier) => tier === "flex"), "every attempt must stay on Flex (never silently fall back to Standard)");
		} finally {
			configureGoogleFlexTier(() => "off");
			if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
		}
	});
});

describe("Flex 0.5x cost estimation across CallUsage, turns, extractions, and jobs", () => {
	it("propagates serviceTier: flex and halves catalog dollar cost", () => {
		const rawUsage: Usage = {
			input: 1_000_000,
			output: 1_000_000,
			cacheRead: 0,
			cacheWrite: 0,
			cacheWrite1h: 0,
			reasoning: 0,
			totalTokens: 2_000_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const standardCall = callUsage(rawUsage);
		assert.equal(standardCall.serviceTier, undefined);
		const standardDollars = callCost(standardCall, "google:gemini-4-hydrogen");
		assert.ok(standardDollars !== null && standardDollars > 0);

		markFlexUsage(rawUsage);
		const flexCall = callUsage(rawUsage);
		assert.equal(flexCall.serviceTier, "flex");
		const flexDollars = callCost(flexCall, "google:gemini-4-hydrogen");
		assert.equal(flexDollars, standardDollars! * 0.5);

		const flexTurnDollars = turnCost({
			id: "t1",
			messageId: "m1",
			at: "2026-12-02T00:00:00Z",
			model: "google:gemini-4-hydrogen",
			steps: [flexCall, standardCall],
		});
		assert.equal(flexTurnDollars, standardDollars! * 1.5);

		const step = piUsageToStep(rawUsage);
		assert.equal(step.serviceTier, "flex");
		const jobUsage = accumulateJobUsage(undefined, "google:gemini-4-hydrogen", step);
		assert.equal(jobUsage.calls?.[0]?.serviceTier, "flex");
		assert.equal(jobCost({ usage: jobUsage }), standardDollars! * 0.5);
	});
});
