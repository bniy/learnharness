import fs from "node:fs";
import path from "node:path";
import type { Model, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { z } from "zod";
import { PATHS } from "../../config.ts";
import { hasCuratedCatalogModel, setGoogleModelCatalogOverlay } from "../agent/models.ts";
import { writeFileAtomicSync } from "../store/atomic-write.ts";
import { readBoundedJson } from "./custom-provider-body.ts";
import { keyValue } from "./keys.ts";

const FILE = path.join(/* turbopackIgnore: true */ PATHS.data, "google-model-catalog.json");
const GOOGLE_API = "google-generative-ai" as const;
const GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const TTL_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 5;
const MAX_MODELS = 500;
const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const DEFAULT_MAX_TOKENS = 65_536;

const GEMINI_4_THINKING_MAP: ThinkingLevelMap = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
};

const baselineGoogleRoute = getBuiltinModels("google").find(
	(model) => model.api === GOOGLE_API && model.baseUrl === GOOGLE_BASE_URL,
);
const GOOGLE_INPUT_LIMITS = baselineGoogleRoute?.inputLimits;
const GOOGLE_HEADERS = baselineGoogleRoute?.headers;

const VALID_ID = /^[\w.~@-]+$/;
const MEDIA_OR_NON_CHAT_SEGMENT = /(?:^|-)(?:image|tts|transcribe|audio|live|omni|decision|robotics)(?:-|$)/i;
const MEDIA_OR_NON_CHAT_SUBSTRING = /(?:nano-banana|imagen|veo|genie|lyria|embedding|computer-use|aqa)/i;
const GEMINI_MAJOR_VERSION = /^gemini-(\d+)(?:\.\d+)?(?:-|$)/;

/** Admit Gemini 4+ and unnumbered Gemini chat families, excluding legacy <4
 *  snapshots and media/non-chat endpoints. */
export function isEligibleGoogleChatModelId(id: string): boolean {
	if (!id || id.length > 256 || id === "." || id === ".." || !VALID_ID.test(id)) return false;
	const lower = id.toLowerCase();
	if (!lower.startsWith("gemini-")) return false;
	if (MEDIA_OR_NON_CHAT_SEGMENT.test(lower) || MEDIA_OR_NON_CHAT_SUBSTRING.test(lower)) return false;
	const versionMatch = lower.match(GEMINI_MAJOR_VERSION);
	if (versionMatch && Number.parseInt(versionMatch[1]!, 10) < 4) return false;
	return true;
}

const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function positiveTokenLimit(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 100_000_000
		? value
		: fallback;
}

function displayNameOrId(raw: unknown, id: string): string {
	if (typeof raw !== "string") return id;
	const trimmed = raw.trim();
	return trimmed && trimmed.length <= 256 && /^[^\x00-\x1f\x7f]*$/.test(trimmed) ? trimmed : id;
}

function buildGoogleModel(input: {
	id: string;
	name: string;
	reasoning: boolean;
	contextWindow: number;
	maxTokens: number;
}): Model<"google-generative-ai"> {
	return {
		type: "chat",
		id: input.id,
		name: input.name,
		provider: "google",
		api: GOOGLE_API,
		baseUrl: GOOGLE_BASE_URL,
		reasoning: input.reasoning,
		...(input.reasoning ? { thinkingLevelMap: { ...GEMINI_4_THINKING_MAP } } : {}),
		input: ["text", "image"],
		...(GOOGLE_INPUT_LIMITS ? { inputLimits: GOOGLE_INPUT_LIMITS } : {}),
		...(GOOGLE_HEADERS ? { headers: GOOGLE_HEADERS } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: input.contextWindow,
		maxTokens: input.maxTokens,
	};
}

export interface GoogleModelsPage {
	models: Model<"google-generative-ai">[];
	nextPageToken?: string;
}

/** Parse one GET /v1beta/models page into validated chat models. */
export function parseGoogleModelsPage(body: unknown): GoogleModelsPage {
	if (!record(body)) throw new Error("Invalid Google models response");
	const rawModels = body.models === undefined ? [] : body.models;
	if (!Array.isArray(rawModels)) throw new Error("Invalid Google models list");
	const nextPageToken =
		typeof body.nextPageToken === "string" && body.nextPageToken.trim()
			? body.nextPageToken.trim()
			: undefined;
	const models: Model<"google-generative-ai">[] = [];
	for (const row of rawModels) {
		if (!record(row) || typeof row.name !== "string" || !row.name.startsWith("models/")) continue;
		const id = row.name.slice("models/".length);
		if (!isEligibleGoogleChatModelId(id)) continue;
		const methods = row.supportedGenerationMethods;
		if (!Array.isArray(methods) || !methods.includes("generateContent")) continue;
		models.push(buildGoogleModel({
			id,
			name: displayNameOrId(row.displayName, id),
			reasoning: row.thinking === true,
			contextWindow: positiveTokenLimit(row.inputTokenLimit, DEFAULT_CONTEXT_WINDOW),
			maxTokens: positiveTokenLimit(row.outputTokenLimit, DEFAULT_MAX_TOKENS),
		}));
	}
	return { models, ...(nextPageToken ? { nextPageToken } : {}) };
}

const storedRowSchema = z.object({
	id: z.string().min(1).max(256).refine(isEligibleGoogleChatModelId),
	name: z.string().trim().min(1).max(256).regex(/^[^\x00-\x1f\x7f]*$/),
	reasoning: z.boolean(),
	contextWindow: z.number().int().positive().max(100_000_000),
	maxTokens: z.number().int().positive().max(100_000_000),
});

export type GoogleCatalogRefreshOutcome = "updated" | "unchanged" | "cached" | "no-key";

interface State {
	snapshot: readonly Model<"google-generative-ai">[];
	checkedAt?: number;
	lastKey?: string;
	inflight?: { key: string; promise: Promise<GoogleCatalogRefreshOutcome> };
}

const STATE_KEY = Symbol.for("lh.google-model-catalog");
const catalogGlobal = globalThis as typeof globalThis & { [STATE_KEY]?: State };

function restoreSnapshot(): Model<"google-generative-ai">[] {
	try {
		if (fs.statSync(FILE).size > MAX_SNAPSHOT_BYTES) return [];
		const saved: unknown = JSON.parse(fs.readFileSync(FILE, "utf-8"));
		if (!record(saved) || saved.version !== 1 || !Array.isArray(saved.models)) return [];
		const deduped = new Map<string, Model<"google-generative-ai">>();
		for (const raw of saved.models) {
			const parsed = storedRowSchema.safeParse(raw);
			if (!parsed.success) continue;
			deduped.set(parsed.data.id, buildGoogleModel(parsed.data));
			if (deduped.size >= MAX_MODELS) break;
		}
		return [...deduped.values()].sort((a, b) => a.id.localeCompare(b.id));
	} catch {
		/* Missing or unreadable snapshot: bundled pi-ai catalog stays usable. */
		return [];
	}
}

/** Local file only. Startup restores without contacting Google. */
export function initializeGoogleModelCatalog(): void {
	if (catalogGlobal[STATE_KEY]) return;
	const snapshot = restoreSnapshot();
	catalogGlobal[STATE_KEY] = { snapshot };
	setGoogleModelCatalogOverlay(snapshot);
}

async function fetchGoogleModels(apiKey: string, signal: AbortSignal): Promise<Model<"google-generative-ai">[]> {
	const discovered = new Map<string, Model<"google-generative-ai">>();
	let pageToken: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		const url = new URL(`${GOOGLE_BASE_URL}/models`);
		url.searchParams.set("pageSize", "1000");
		if (pageToken) url.searchParams.set("pageToken", pageToken);
		const response = await fetch(url, {
			cache: "no-store",
			credentials: "omit",
			redirect: "error",
			signal,
			headers: {
				accept: "application/json",
				"x-goog-api-key": apiKey,
			},
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`Google model discovery failed with HTTP ${response.status}`);
		}
		const parsed = parseGoogleModelsPage(await readBoundedJson(response, MAX_PAGE_BYTES));
		for (const model of parsed.models) {
			discovered.set(model.id, model);
			if (discovered.size >= MAX_MODELS) return [...discovered.values()];
		}
		if (!parsed.nextPageToken) break;
		pageToken = parsed.nextPageToken;
	}
	return [...discovered.values()];
}

function encodeSnapshot(models: readonly Model<"google-generative-ai">[]): string {
	return JSON.stringify({
		version: 1,
		models: models.map(({ id, name, reasoning, contextWindow, maxTokens }) => ({
			id,
			name,
			reasoning,
			contextWindow,
			maxTokens,
		})),
	});
}

async function runRefresh(state: State, apiKey: string): Promise<GoogleCatalogRefreshOutcome> {
	const controller = new AbortController();
	const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
	try {
		const fetched = await fetchGoogleModels(apiKey, signal);
		signal.throwIfAborted();
		// Keep previously discovered IDs if a later listing omits them so saved
		// slot/chat pins stay resolvable, while refreshing metadata for returned IDs.
		// Curated pi-ai / pi.dev entries own their IDs and pricing.
		const merged = new Map(state.snapshot.map((model) => [model.id, model]));
		for (const model of fetched) {
			if (hasCuratedCatalogModel("google", model.id)) continue;
			if (!merged.has(model.id) && merged.size >= MAX_MODELS) break;
			merged.set(model.id, model);
		}
		const next = [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
		if (keyValue("GEMINI_API_KEY")?.trim() === apiKey) {
			state.lastKey = apiKey;
			state.checkedAt = Date.now();
		}
		const text = encodeSnapshot(next);
		if (text === encodeSnapshot(state.snapshot)) return "unchanged";
		if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES) {
			throw new Error("Google model catalog exceeds snapshot limit");
		}
		fs.mkdirSync(PATHS.data, { recursive: true });
		writeFileAtomicSync(FILE, text);
		state.snapshot = next;
		setGoogleModelCatalogOverlay(next);
		return "updated";
	} finally {
		controller.abort();
	}
}

/** Query Google's /v1beta/models using GEMINI_API_KEY. Cached for 30m per key
 *  unless `force: true` is passed (e.g. manual POST /api/models). */
export function refreshGoogleModelCatalog(options?: {
	force?: boolean;
	allowInTest?: boolean;
}): Promise<GoogleCatalogRefreshOutcome> {
	initializeGoogleModelCatalog();
	const state = catalogGlobal[STATE_KEY]!;
	const apiKey = keyValue("GEMINI_API_KEY")?.trim();
	if (!apiKey) return Promise.resolve("no-key");
	if (!options?.force && process.env.NODE_ENV === "test" && !options?.allowInTest) {
		return Promise.resolve("cached");
	}
	if (
		!options?.force
		&& state.lastKey === apiKey
		&& state.checkedAt !== undefined
		&& Date.now() - state.checkedAt < TTL_MS
	) {
		return Promise.resolve("cached");
	}
	if (state.inflight && state.inflight.key === apiKey) {
		return state.inflight.promise;
	}
	const entry = {
		key: apiKey,
		promise: null as unknown as Promise<GoogleCatalogRefreshOutcome>,
	};
	entry.promise = runRefresh(state, apiKey).finally(() => {
		if (state.inflight === entry) state.inflight = undefined;
	});
	state.inflight = entry;
	return entry.promise;
}
