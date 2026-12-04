/**
 * THE USER SETTINGS RECORD's shape + sanitizer.
 *
 * Pure, browser-safe logic + types only, no node imports. The resolved
 * (fully concrete) view lives in settings-resolution.ts.
 */

import type { CacheRetention, ThinkingLevel } from "./agent-types.ts";
import { AGY_PROVIDER } from "./contracts/agy.ts";
import type { ModelRole } from "../../config.ts";
import { parseFileAccessSettings, type FileAccessSettings } from "./file-access.ts";
import { COLOR_OVERRIDE_KEYS, isThemeId, type AppearanceColorOverrides } from "./themes.ts";
import type { KeyAction } from "./keyboard.ts";

export const CURRENT_SETTINGS_VERSION = 1;

export const BACKGROUND_MODEL_ROLES = [
	"researcher",
	"demoBuilder",
	"visualMaker",
	"extractor",
	"auditor",
	"sideQuestion",
] as const;

export type BackgroundModelRole = (typeof BACKGROUND_MODEL_ROLES)[number];

export interface RoleModelOverride {
	model?: { provider: string; id: string };
	thinkingLevel?: ThinkingLevel;
}

export const MODEL_SLOTS = ["strong", "cheap", "vision"] as const;
export type ModelSlotName = (typeof MODEL_SLOTS)[number];

export const DEFAULT_THINKING_ORDER = [
	"medium",
	"low",
	"high",
	"minimal",
	"xhigh",
	"max",
] as const satisfies readonly ThinkingLevel[];

export const MODELS_NOT_CONFIGURED_CODE = "models_not_configured" as const;
export interface ModelsNotConfigured {
	error: string;
	code: typeof MODELS_NOT_CONFIGURED_CODE;
	missing: ModelSlotName[];
}
export function modelsNotConfigured(missing: ModelSlotName[]): ModelsNotConfigured {
	return {
		error: "No model configured — set up your models first",
		code: MODELS_NOT_CONFIGURED_CODE,
		missing,
	};
}

export function isModelsRefusal(error: string | undefined): boolean {
	return !!error && error.startsWith(modelsNotConfigured([]).error);
}
export class ModelsNotConfiguredError extends Error {
	readonly envelope: ModelsNotConfigured;
	constructor(missing: ModelSlotName[]) {
		super(modelsNotConfigured(missing).error);
		this.name = "ModelsNotConfiguredError";
		this.envelope = modelsNotConfigured(missing);
	}
}

export const PROVIDER_KEY_MISSING_CODE = "provider_key_missing" as const;
export interface ProviderKeyMissing {
	error: string;
	code: typeof PROVIDER_KEY_MISSING_CODE;
	provider: string;
	slots: ModelSlotName[];
}

const AGY_UNAVAILABLE = "Antigravity CLI is not ready or signed in. Set it up in Settings → Antigravity.";
export function providerKeyMissing(provider: string, slots: ModelSlotName[]): ProviderKeyMissing {
	return {
		error: provider === AGY_PROVIDER ? AGY_UNAVAILABLE : AGY_UNAVAILABLE,
		code: PROVIDER_KEY_MISSING_CODE,
		provider,
		slots,
	};
}
export function isProviderKeyRefusal(error: string | undefined): boolean {
	return !!error && error === AGY_UNAVAILABLE;
}
export class ProviderKeyMissingError extends Error {
	readonly envelope: ProviderKeyMissing;
	constructor(provider: string, slots: ModelSlotName[]) {
		const envelope = providerKeyMissing(provider, slots);
		super(envelope.error);
		this.name = "ProviderKeyMissingError";
		this.envelope = envelope;
	}
}

export const CACHE_RETENTIONS = ["none", "short", "long"] as const satisfies readonly CacheRetention[];

export interface ModelSlot {
	cacheRetention?: CacheRetention;
	model?: { provider: string; id: string };
	thinkingLevel?: ThinkingLevel;
}

export interface ModelsSettings {
	strong?: ModelSlot;
	cheap?: ModelSlot;
	vision?: ModelSlot;
}

export function slotsConfigured(models: ModelsSettings | undefined): boolean {
	return Boolean(models?.strong?.model && models?.cheap?.model && models?.vision?.model);
}

export const ROLE_SLOT: Readonly<Record<ModelRole, ModelSlotName>> = {
	prober: "strong",
	teacher: "strong",
	researcher: "cheap",
	demoBuilder: "cheap",
	extractor: "cheap",
	auditor: "cheap",
	visualMaker: "vision",
	pdfReader: "vision",
	sideQuestion: "strong",
};

export interface GeneralSettings {
	autoUpdate?: boolean;
}

/** Antigravity CLI runtime settings (non-secret binary path override only). */
export interface AgySettings {
	/** Optional user-supplied path to a local `agy` executable. Null/absent uses
	 *  LearnHarness's managed installation (or system PATH). */
	binaryOverride?: string | null;
}

export interface AgentSettings {
	workerRequestConcurrency?: number;
	models?: Partial<Record<BackgroundModelRole, RoleModelOverride>>;
	tools?: Record<string, boolean>;
	graphTools?: { enabled?: boolean };
	prompts?: Record<string, boolean>;
	fileAccess?: FileAccessSettings;
}

export interface MdRenderingSettings {
	headingWeight?: number;
	boldColor?: string | null;
	italicColor?: string | null;
}

export const DISCLOSURES = {
	userThinking: { expandByDefault: true, action: "toggle-user-thinking", label: "Your thinking" },
	why: { expandByDefault: false, action: "toggle-why", label: "Why explanations" },
	agentThinking: { expandByDefault: false, action: "toggle-agent-thinking", label: "Agent thinking" },
} as const satisfies Record<string, { expandByDefault: boolean; action: KeyAction; label: string }>;

export type DisclosureKind = keyof typeof DISCLOSURES;
export const DISCLOSURE_KINDS = Object.keys(DISCLOSURES) as DisclosureKind[];

export interface AppearanceSettings {
	theme?: string;
	background?: string | null;
	colors?: AppearanceColorOverrides;
	fontFamily?: string | null;
	proseFontSize?: number;
	codeLigatures?: boolean;
	sessionNameSerif?: boolean;
	compactSessionList?: boolean;
	transcriptMaxWidth?: number;
	adaptiveQuestions?: boolean;
	mdRendering?: MdRenderingSettings;
	expandByDefault?: Partial<Record<DisclosureKind, boolean>>;
}

export const TRANSCRIPT_WIDTH_MIN_REM = 46;
export const TRANSCRIPT_WIDTH_MAX_REM = 120;
export const TRANSCRIPT_WIDTH_STEP_REM = 2;

export function isTranscriptMaxWidth(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= TRANSCRIPT_WIDTH_MIN_REM &&
		value <= TRANSCRIPT_WIDTH_MAX_REM &&
		(value - TRANSCRIPT_WIDTH_MIN_REM) % TRANSCRIPT_WIDTH_STEP_REM === 0
	);
}

export interface GraphSettings {
	enabled?: boolean;
	rendering?: boolean;
	extractionChunkTokens?: number;
}

export interface UserSettings {
	version: number;
	general?: GeneralSettings;
	agy?: AgySettings;
	agent?: AgentSettings;
	models?: ModelsSettings;
	appearance?: AppearanceSettings;
	graph?: GraphSettings;
	[key: string]: unknown;
}

export interface FactorySettings {
	version: number;
	agent: Required<Pick<AgentSettings, "workerRequestConcurrency">>;
	general: Required<GeneralSettings>;
	agy: { binaryOverride: string | null };
	appearance: {
		theme: string;
		background: string | null;
		colors: AppearanceColorOverrides;
		fontFamily: string | null;
		proseFontSize: number;
		codeLigatures: boolean;
		sessionNameSerif: boolean;
		compactSessionList: boolean;
		transcriptMaxWidth: number | null;
		adaptiveQuestions: boolean;
		mdRendering: {
			headingWeight: number;
			boldColor: string | null;
			italicColor: string | null;
		};
		expandByDefault: Record<DisclosureKind, boolean>;
	};
	graph: Required<GraphSettings>;
}

export const FACTORY_SETTINGS: FactorySettings = {
	version: CURRENT_SETTINGS_VERSION,
	agent: { workerRequestConcurrency: 8 },
	general: { autoUpdate: true },
	agy: { binaryOverride: null },
	appearance: {
		theme: "default",
		background: null,
		colors: {},
		fontFamily: null,
		proseFontSize: 16,
		codeLigatures: false,
		sessionNameSerif: true,
		compactSessionList: false,
		transcriptMaxWidth: null,
		adaptiveQuestions: true,
		mdRendering: { headingWeight: 900, boldColor: null, italicColor: null },
		expandByDefault: Object.fromEntries(
			DISCLOSURE_KINDS.map((kind) => [kind, DISCLOSURES[kind].expandByDefault]),
		) as Record<DisclosureKind, boolean>,
	},
	graph: { enabled: true, rendering: true, extractionChunkTokens: 4096 },
};

export const EXTRACTION_CHUNK_TOKENS_FLOOR = 500;

// ─── Sanitizer ─────────────────────────────────────────────────────────────

const PROSE_FONT_MIN = 12;
const PROSE_FONT_MAX = 24;

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

export function isHexColor(value: string): boolean {
	return /^#[0-9a-fA-F]{3}$/.test(value) || /^#[0-9a-fA-F]{6}$/.test(value);
}

function sanitizeHexOrNull(value: unknown): string | null {
	if (value === null) return null;
	if (typeof value === "string" && isHexColor(value)) return value;
	return null;
}

const boolOrDrop = (value: unknown): boolean | undefined =>
	typeof value === "boolean" ? value : undefined;

function sanitizeGeneral(raw: Record<string, unknown>): GeneralSettings {
	const out: GeneralSettings = {};
	const autoUpdate = boolOrDrop(raw.autoUpdate);
	if (autoUpdate !== undefined) out.autoUpdate = autoUpdate;
	return out;
}

function sanitizeAgy(raw: Record<string, unknown>): AgySettings {
	const out: AgySettings = {};
	if (raw.binaryOverride === null) {
		out.binaryOverride = null;
	} else if (typeof raw.binaryOverride === "string") {
		const trimmed = raw.binaryOverride.trim();
		out.binaryOverride = trimmed ? trimmed : null;
	}
	return out;
}

const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

function sanitizeRoleOverride(raw: unknown): RoleModelOverride | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const r = raw as Record<string, unknown>;
	const out: RoleModelOverride = {};
	if (
		typeof r.model === "object" &&
		r.model !== null &&
		!Array.isArray(r.model) &&
		typeof (r.model as Record<string, unknown>).provider === "string" &&
		typeof (r.model as Record<string, unknown>).id === "string"
	) {
		out.model = {
			provider: (r.model as { provider: string }).provider,
			id: (r.model as { id: string }).id,
		};
	}
	if (typeof r.thinkingLevel === "string" && THINKING_LEVELS.includes(r.thinkingLevel as ThinkingLevel)) {
		out.thinkingLevel = r.thinkingLevel as ThinkingLevel;
	}
	return Object.keys(out).length ? out : undefined;
}

function sanitizeModels(raw: Record<string, unknown>): ModelsSettings {
	const out: ModelsSettings = {};
	for (const slot of MODEL_SLOTS) {
		const cleaned: ModelSlot = sanitizeRoleOverride(raw[slot]) ?? {};
		const value = raw[slot];
		if (value && typeof value === "object" && !Array.isArray(value)) {
			const retention = (value as Record<string, unknown>).cacheRetention;
			if (CACHE_RETENTIONS.includes(retention as CacheRetention)) cleaned.cacheRetention = retention as CacheRetention;
		}
		if (Object.keys(cleaned).length) out[slot] = cleaned;
	}
	return out;
}

function sanitizeBooleanMap(raw: unknown): Record<string, boolean> | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, boolean> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value === "boolean") out[key] = value;
	}
	return Object.keys(out).length ? out : undefined;
}

function sanitizeAgent(raw: Record<string, unknown>): AgentSettings {
	const out: AgentSettings = {};
	if (typeof raw.workerRequestConcurrency === "number" && Number.isSafeInteger(raw.workerRequestConcurrency) && raw.workerRequestConcurrency > 0) {
		out.workerRequestConcurrency = raw.workerRequestConcurrency;
	}
	if (raw.models !== null && typeof raw.models === "object" && !Array.isArray(raw.models)) {
		const models: Partial<Record<BackgroundModelRole, RoleModelOverride>> = {};
		for (const [role, override] of Object.entries(raw.models as Record<string, unknown>)) {
			if ((BACKGROUND_MODEL_ROLES as readonly string[]).includes(role)) {
				const cleaned = sanitizeRoleOverride(override);
				if (cleaned) models[role as BackgroundModelRole] = cleaned;
			}
		}
		if (Object.keys(models).length) out.models = models;
	}
	const tools = sanitizeBooleanMap(raw.tools);
	if (tools) out.tools = tools;
	const prompts = sanitizeBooleanMap(raw.prompts);
	if (prompts) out.prompts = prompts;
	if (raw.graphTools !== null && typeof raw.graphTools === "object" && !Array.isArray(raw.graphTools)) {
		const enabled = (raw.graphTools as Record<string, unknown>).enabled;
		if (enabled === undefined) out.graphTools = {};
		else if (typeof enabled === "boolean") out.graphTools = { enabled };
	}
	if (raw.fileAccess !== undefined) {
		const parsed = parseFileAccessSettings(raw.fileAccess);
		out.fileAccess = parsed.ok ? parsed.settings : { restricted: true, folders: [] };
	}
	return out;
}

function sanitizeMdRendering(raw: unknown): MdRenderingSettings {
	const out: MdRenderingSettings = {};
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
	const r = raw as Record<string, unknown>;
	if (typeof r.headingWeight === "number" && Number.isFinite(r.headingWeight)) {
		out.headingWeight = clamp(Math.round(r.headingWeight), 100, 900);
	}
	if (r.boldColor !== undefined) out.boldColor = sanitizeHexOrNull(r.boldColor);
	if (r.italicColor !== undefined) out.italicColor = sanitizeHexOrNull(r.italicColor);
	return out;
}

function sanitizeAppearance(raw: Record<string, unknown>): AppearanceSettings {
	const out: AppearanceSettings = {};
	if (isThemeId(raw.theme)) out.theme = raw.theme;
	if (raw.background !== undefined) out.background = sanitizeHexOrNull(raw.background);
	if (raw.colors !== null && typeof raw.colors === "object" && !Array.isArray(raw.colors)) {
		const colors: AppearanceColorOverrides = {};
		const c = raw.colors as Record<string, unknown>;
		for (const key of COLOR_OVERRIDE_KEYS) {
			if (c[key] !== undefined) colors[key] = sanitizeHexOrNull(c[key]);
		}
		out.colors = colors;
	}
	if (raw.fontFamily !== undefined) {
		out.fontFamily = typeof raw.fontFamily === "string" && raw.fontFamily.trim() ? raw.fontFamily : null;
	}
	if (typeof raw.proseFontSize === "number" && Number.isFinite(raw.proseFontSize)) {
		out.proseFontSize = clamp(Math.round(raw.proseFontSize), PROSE_FONT_MIN, PROSE_FONT_MAX);
	}
	const codeLigatures = boolOrDrop(raw.codeLigatures);
	if (codeLigatures !== undefined) out.codeLigatures = codeLigatures;
	const sessionNameSerif = boolOrDrop(raw.sessionNameSerif);
	if (sessionNameSerif !== undefined) out.sessionNameSerif = sessionNameSerif;
	const compactSessionList = boolOrDrop(raw.compactSessionList);
	if (compactSessionList !== undefined) out.compactSessionList = compactSessionList;
	if (isTranscriptMaxWidth(raw.transcriptMaxWidth)) out.transcriptMaxWidth = raw.transcriptMaxWidth;
	const adaptiveQuestions = boolOrDrop(raw.adaptiveQuestions);
	if (adaptiveQuestions !== undefined) out.adaptiveQuestions = adaptiveQuestions;
	if (raw.mdRendering !== undefined) out.mdRendering = sanitizeMdRendering(raw.mdRendering);
	if (raw.expandByDefault !== null && typeof raw.expandByDefault === "object" && !Array.isArray(raw.expandByDefault)) {
		const stored = raw.expandByDefault as Record<string, unknown>;
		const expandByDefault: NonNullable<AppearanceSettings["expandByDefault"]> = {};
		for (const kind of DISCLOSURE_KINDS) {
			const open = boolOrDrop(stored[kind]);
			if (open !== undefined) expandByDefault[kind] = open;
		}
		out.expandByDefault = expandByDefault;
	}
	return out;
}

function sanitizeGraph(raw: Record<string, unknown>): GraphSettings {
	const out: GraphSettings = {};
	const enabled = boolOrDrop(raw.enabled);
	if (enabled !== undefined) out.enabled = enabled;
	const rendering = boolOrDrop(raw.rendering);
	if (rendering !== undefined) out.rendering = rendering;
	const rawTokens = raw.extractionChunkTokens;
	if (typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens > 0) {
		out.extractionChunkTokens = Math.max(EXTRACTION_CHUNK_TOKENS_FLOOR, Math.floor(rawTokens));
	}
	return out;
}

export function sanitizeUserSettings(raw: unknown): UserSettings | null {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const out: UserSettings = {
		version: typeof r.version === "number" && Number.isInteger(r.version) && r.version >= 1 ? r.version : CURRENT_SETTINGS_VERSION,
	};
	if (r.general !== null && typeof r.general === "object" && !Array.isArray(r.general)) {
		out.general = sanitizeGeneral(r.general as Record<string, unknown>);
	}
	if (r.agy !== null && typeof r.agy === "object" && !Array.isArray(r.agy)) {
		out.agy = sanitizeAgy(r.agy as Record<string, unknown>);
	}
	if (r.agent !== null && typeof r.agent === "object" && !Array.isArray(r.agent)) {
		out.agent = sanitizeAgent(r.agent as Record<string, unknown>);
	}
	if (r.appearance !== null && typeof r.appearance === "object" && !Array.isArray(r.appearance)) {
		out.appearance = sanitizeAppearance(r.appearance as Record<string, unknown>);
	}
	if (r.models !== null && typeof r.models === "object" && !Array.isArray(r.models)) {
		const models = sanitizeModels(r.models as Record<string, unknown>);
		if (Object.keys(models).length) out.models = models;
	}
	if (r.graph !== null && typeof r.graph === "object" && !Array.isArray(r.graph)) {
		out.graph = sanitizeGraph(r.graph as Record<string, unknown>);
	}
	for (const [key, value] of Object.entries(r)) {
		if (key === "chat" || key === "dictation" || key === "claudeCode" || key === "customProvider" || key === "compaction") continue;
		if (!(key in out)) out[key] = value;
	}
	return out;
}
