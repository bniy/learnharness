/**
 * The SIDE-QUESTION model call: read-only, tool-less streamed generation via
 * `agy acp` with custom role `learnharness-side-chat`.
 */

import fs from "node:fs";
import path from "node:path";
import type { Api, Model, ThinkingLevel, Usage } from "../core/agent-types.ts";
import { PATHS } from "../../config.ts";
import { AcpSessionMissingError, acquireAcpSession } from "./agy/index.ts";
import { readPromptOverride } from "./prompt-segments.ts";

const PROMPTS_DIR = path.join(PATHS.root, "src", "agent", "prompts");
const SIDE_BASE = path.join(PROMPTS_DIR, "side-chat", "00-base.md");
const SIDE_STYLE = path.join(PROMPTS_DIR, "side-chat", "90-style.md");
const SIDE_SHARED_FRAGMENTS = ["shared/10-voice.md", "shared/15-accuracy.md", "shared/40-formatting.md"];

function readSource(file: string): string {
	try {
		return fs.readFileSync(file, "utf-8");
	} catch {
		return "";
	}
}

/** The side model's system prompt, composed fresh per call. */
export function composeSideChatInstructions(switches: Record<string, boolean> = {}): string {
	const segments = [readSource(SIDE_BASE)];
	for (const key of SIDE_SHARED_FRAGMENTS) {
		const override = switches[key] === true ? readPromptOverride(key) : null;
		segments.push(override ?? readSource(path.join(PROMPTS_DIR, ...key.split("/"))));
	}
	segments.push(readSource(SIDE_STYLE));
	return segments
		.map((s) => s.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

export interface SideAnswerEngine {
	binaryPath: string;
	model: Model<Api>;
	level: ThinkingLevel;
	/** Optional test hook to bypass spawning `agy acp`. */
	runCustom?: (opts: {
		promptText: string;
		instructions: string;
		signal?: AbortSignal;
		onText?: (text: string) => void;
	}) => Promise<SideAnswerResult>;
}

export interface SideAnswerResult {
	/** The answer text (partial when stopped or failed). */
	text: string;
	/** Present when the provider reported usage. */
	usage?: Usage;
	/** Persisted ACP session id for this side thread. */
	acpSessionId?: string;
	/** How the call ended. */
	outcome: "done" | "aborted" | "error";
	/** Failure text when outcome === "error". */
	errorMessage?: string;
}

/**
 * Stream one side answer via `agy acp` (`learnharness-side-chat`, read-only).
 * `onText` receives the FULL text so far on every text delta.
 */
export async function streamSideAnswer(opts: {
	engine: SideAnswerEngine;
	instructions: string;
	promptText: string;
	chatId: string;
	threadId: string;
	existingSessionId?: string;
	signal?: AbortSignal;
	onText?: (text: string) => void;
}): Promise<SideAnswerResult> {
	if (opts.engine.runCustom) {
		return opts.engine.runCustom({
			promptText: opts.promptText,
			instructions: opts.instructions,
			signal: opts.signal,
			onText: opts.onText,
		});
	}

	let text = "";
	let latestUsage: Usage | undefined;
	let sessionId = opts.existingSessionId;

	try {
		const acquired = await acquireAcpSession({
			poolKey: `side:${opts.chatId}:${opts.threadId}`,
			binaryPath: opts.engine.binaryPath,
			roleId: "learnharness-side-chat",
			description: "LearnHarness read-only side-question companion",
			instructions: opts.instructions,
			tools: [],
			builtinTools: [],
			existingSessionId: opts.existingSessionId,
		});

		const { entry, release } = acquired;
		sessionId = entry.sessionId;
		try {
			const result = await entry.client.runPromptTurn({
				sessionId: entry.sessionId,
				prompt: [{ type: "text", text: opts.promptText }],
				modelId: opts.engine.model.id,
				effort: opts.engine.level,
				mcpBridge: entry.mcpBridge,
				signal: opts.signal,
				onUsage: (usage) => {
					latestUsage = usage;
				},
				onEvent: (event) => {
					if (event.type === "message_update" || event.type === "message_end") {
						const msg = event.message;
						if (msg.role === "assistant" && Array.isArray(msg.content)) {
							const next = msg.content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join("");
							if (next && next !== text) {
								text = next;
								opts.onText?.(text);
							}
						}
					}
				},
			});

			if (result.aborted || opts.signal?.aborted) {
				return { text, usage: latestUsage, acpSessionId: sessionId, outcome: "aborted" };
			}
			return { text, usage: latestUsage, acpSessionId: sessionId, outcome: "done" };
		} finally {
			release();
		}
	} catch (err) {
		if (opts.signal?.aborted) {
			return { text, usage: latestUsage, acpSessionId: sessionId, outcome: "aborted" };
		}
		if (err instanceof AcpSessionMissingError) {
			return {
				text,
				acpSessionId: sessionId,
				outcome: "error",
				errorMessage: "This side conversation's Antigravity CLI session is no longer available on this host. Start a new side question.",
			};
		}
		return {
			text,
			usage: latestUsage,
			acpSessionId: sessionId,
			outcome: "error",
			errorMessage: err instanceof Error ? err.message : String(err),
		};
	}
}
