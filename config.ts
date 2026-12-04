import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root (this file is at <root>/config.ts). */
export const ROOT = path.dirname(fileURLToPath(import.meta.url));

/**
 * THE data-location seam (the Electron contract, 2026-09-17): LH_DATA_DIR
 * relocates every MUTABLE record — chat sessions, graph ledgers, the
 * embedding model cache — when set. The desktop shell points it at
 * userData so nothing is written inside the read-only .app bundle
 * (macOS translocation guarantees the bundle is read-only anyway).
 * Unset (plain web dev / repo work) it resolves to the repo's data/,
 * byte-for-byte as before. Read-only assets (prompts) stay ROOT-anchored
 * on purpose: they ship inside the app bundle by design.
 */
// Mutable runtime paths are not deployment assets. Turbopack analyzes each
// path-producing call independently, so derived paths need their own opt-out.
// Keep ROOT/teacherPrompt traceable: read-only shipped assets still belong.
const DATA_ROOT = process.env.LH_DATA_DIR
	? path.resolve(/* turbopackIgnore: true */ process.env.LH_DATA_DIR)
	: path.join(/* turbopackIgnore: true */ ROOT, "data");

export const PATHS = {
	root: ROOT,
	/** Teacher system prompt — the agent's instructions (src/agent/). */
	teacherPrompt: path.join(ROOT, "src", "agent", "system-prompt.md"),
	data: DATA_ROOT,
	/** Chat sessions (AI SDK UIMessage transcripts, one JSON file per chat). */
	chats: path.join(/* turbopackIgnore: true */ DATA_ROOT, "chats"),
	graph: path.join(/* turbopackIgnore: true */ DATA_ROOT, "graph"),
	/** Debug artifacts (env-gated): data/debug/provider-events/<chatId>.jsonl
	 * raw provider stream recordings (src/agent/provider-events.ts). */
	debug: path.join(/* turbopackIgnore: true */ DATA_ROOT, "debug"),
	/** Managed Antigravity CLI installation & per-session custom-agent workspaces. */
	runtime: path.join(/* turbopackIgnore: true */ DATA_ROOT, "runtime"),
} as const;

// ─── Models ────────────────────────────────────────────────────────────────
// Every role resolves from the user's model slots (settings.json models
// section: strong/cheap/vision) over per-role/ChatSettings overrides against
// the dynamic Antigravity CLI (`agy`) model catalog.

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Every agent role in the app. The conversation pair (prober/teacher)
 *  resolves chat.model → strong slot; background roles resolve their own
 *  override → tier slot (core/settings-resolution.ts ROLE_SLOT). */
export type ModelRole =
	| "prober"
	| "teacher"
	| "researcher"
	| "demoBuilder"
	| "visualMaker"
	| "pdfReader"
	| "extractor"
	| "auditor"
	| "sideQuestion";

/**
 * The LIVE graph store (src/store/graph.ts) — owned by the app's extraction
 * pipeline. Line shapes: src/core/contracts.ts. CHAINS ARE THE STORED
 * TRUTH (owner, 2026-09-30): edges are a derived view, never stored.
 */
export const LEDGER_FILES = {
	nodes: path.join(/* turbopackIgnore: true */ PATHS.graph, "nodes.jsonl"),
	chains: path.join(/* turbopackIgnore: true */ PATHS.graph, "chains.jsonl"),
	sessions: path.join(/* turbopackIgnore: true */ PATHS.graph, "sessions.jsonl"),
	coverage: path.join(/* turbopackIgnore: true */ PATHS.graph, "coverage.jsonl"),
} as const;

export const SOURCES_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "sources.json");
export const SOURCE_ORGANIZATION_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "source-organization.json");
export const POSITIONS_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "positions.json");
export const RENDER_SETTINGS_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "render-settings.json");
export const GRAPH_FORMAT_FILE = path.join(/* turbopackIgnore: true */ PATHS.graph, "format.json");
export const SETTINGS_FILE = path.join(/* turbopackIgnore: true */ DATA_ROOT, "settings.json");
export const PROMPTS_OVERRIDE_DIR = path.join(/* turbopackIgnore: true */ DATA_ROOT, "prompts");
export const THEMES_DIR = path.join(/* turbopackIgnore: true */ DATA_ROOT, "themes");
export const AGY_RUNTIME_DIR = path.join(/* turbopackIgnore: true */ DATA_ROOT, "runtime", "agy");
