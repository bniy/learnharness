/** Combined side-question service: durable, server-owned lifecycle backed by `agy acp`. */
import { emit } from "../core/events.ts";
import type { ChatRecord, SideChatMessage, SideChatThread } from "../core/contracts.ts";
import type { ChatStore } from "../core/ports.ts";
import { failedOutputCallIds, newMessageId, userFacingTextOf } from "../core/native-messages.ts";
import {
	newSideQuestion,
	newSideThread,
	sideSegmentId,
	sideChatLessonDocument,
	sideChatModelTurns,
	sideThreadAwaitsAnswer,
	type SideAskInput,
} from "../core/side-chat.ts";
import { collectCitations } from "../core/citations.ts";
import { resolveSideQuestionSpec } from "../core/settings-resolution.ts";
import { modelsNotConfigured, providerKeyMissing as providerKeyMissingEnvelope } from "../core/settings.ts";
import { AGY_API, AGY_PROVIDER, isAgyReady } from "../core/contracts/agy.ts";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "../core/agent-types.ts";
import { composeSideChatInstructions, streamSideAnswer, type SideAnswerEngine } from "../agent/side-chat.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { getAgyCatalogModels, getAgyStatus } from "./agy.ts";

export type SideStreamEvent =
	| { type: "thread"; thread: SideChatThread }
	| { type: "text"; text: string }
	| { type: "done"; thread: SideChatThread }
	| { type: "error"; error: string };

export interface SideChatDeps {
	chatStore: ChatStore;
	engineFor: (record: ChatRecord) => Promise<SideAnswerEngine | Response>;
	instructions: () => string;
	beforeAsk?: (chatId: string) => Promise<void>;
}

interface SideRun {
	controller: AbortController;
	text: string;
	answerId: string;
	model: string;
	updatedAt: string;
	operationId?: string;
	listeners: Set<(event: SideStreamEvent) => void>;
	settled: Promise<void>;
}

export interface SideChatService {
	list(chatId: string): { threads: SideChatThread[]; answering: Record<string, string> } | null;
	ask(chatId: string, input: SideAskInput): Promise<Response>;
	watch(chatId: string, threadId: string): Response;
	snapshot(chatId: string): SideChatThread[];
	setOpen(chatId: string, threadId: string, open: boolean): SideChatThread | "unknown-chat" | "unknown-thread";
	stop(chatId: string, threadId: string): boolean;
	stopAll(chatId: string): void;
	settled(chatId: string, threadId: string): Promise<void>;
}

const runKey = (chatId: string, threadId: string) => `${chatId}\u0000${threadId}`;
const encoder = new TextEncoder();

export function createSideChatService(deps: SideChatDeps): SideChatService {
	const runs = new Map<string, SideRun>();
	const announce = (chatId: string) => emit("side-chats-changed", { chatId });

	function list(chatId: string) {
		const record = deps.chatStore.getChat(chatId);
		if (!record) return null;
		const answering: Record<string, string> = {};
		for (const thread of record.sideChats ?? []) {
			const run = runs.get(runKey(chatId, thread.id));
			if (run) answering[thread.id] = run.text;
		}
		return { threads: record.sideChats ?? [], answering };
	}

	function responseFor(chatId: string, thread: SideChatThread, run?: SideRun): Response {
		let detach = () => {};
		const body = new ReadableStream<Uint8Array>({
			start(stream) {
				let closed = false;
				const write = (event: SideStreamEvent) => {
					if (!closed) {
						try {
							stream.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
						} catch {
							closed = true;
						}
					}
				};
				const close = () => {
					if (closed) return;
					closed = true;
					try {
						stream.close();
					} catch {
						/* detached view */
					}
				};
				const listener = (event: SideStreamEvent) => {
					write(event);
					if (event.type === "done" || event.type === "error") {
						run?.listeners.delete(listener);
						close();
					}
				};
				write({ type: "thread", thread });
				if (!run) {
					write({ type: "done", thread });
					close();
					return;
				}
				write({ type: "text", text: run.text });
				run.listeners.add(listener);
				detach = () => {
					closed = true;
					run.listeners.delete(listener);
				};
				void run.settled.then(() => {
					if (closed) return;
					const latest = deps.chatStore.getChat(chatId)?.sideChats?.find((entry) => entry.id === thread.id);
					write(latest ? { type: "done", thread: latest } : { type: "error", error: "The session is gone." });
					run.listeners.delete(listener);
					close();
				});
			},
			cancel() {
				detach();
			},
		});
		return new Response(body, {
			headers: {
				"Content-Type": "application/x-ndjson; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
			},
		});
	}

	function watch(chatId: string, threadId: string): Response {
		const record = deps.chatStore.getChat(chatId);
		if (!record) return Response.json({ error: "Unknown chat" }, { status: 404 });
		const thread = record.sideChats?.find((entry) => entry.id === threadId);
		return thread
			? responseFor(chatId, thread, runs.get(runKey(chatId, threadId)))
			: Response.json({ error: "Unknown side conversation" }, { status: 404 });
	}

	async function ask(chatId: string, input: SideAskInput): Promise<Response> {
		await deps.beforeAsk?.(chatId);
		const initial = deps.chatStore.getChat(chatId);
		if (!initial) return Response.json({ error: "Unknown chat" }, { status: 404 });
		const engine = await deps.engineFor(initial);
		if (engine instanceof Response) return engine;

		const record = deps.chatStore.getChat(chatId);
		if (!record) return Response.json({ error: "Unknown chat" }, { status: 404 });
		const threads = record.sideChats ?? [];
		let target = input.threadId ? threads.find((thread) => thread.id === input.threadId) : undefined;
		if (input.threadId && !target) return Response.json({ error: "Unknown side conversation" }, { status: 404 });
		if (!target && input.anchor) {
			const segment = sideSegmentId(record.messages, input.anchor.messageId);
			if (!segment) return Response.json({ error: "The source is not a teaching segment in this session" }, { status: 400 });
			target =
				threads.find((thread) => thread.anchor.messageId === segment) ??
				newSideThread({
					...input.anchor,
					messageId: segment,
					partId: `${segment}-t0`,
					blockIndex: 0,
					blockText:
						userFacingTextOf(
							record.messages.find((message) => message.id === segment && message.role === "assistant")?.content ?? [],
							failedOutputCallIds(record.messages),
						)
							.join("\n\n")
							.slice(0, 4_000) || "This teaching segment and its associated question.",
				});
		}
		if (!target) return Response.json({ error: "A teaching segment or threadId is required" }, { status: 400 });

		if (input.quoteCitations) {
			if (input.quoteCitations.length !== input.quotes.length) {
				return Response.json({ error: "Quote sources do not match the passages" }, { status: 400 });
			}
			for (const [index, link] of input.quoteCitations.entries()) {
				const citations = collectCitations(link);
				const citation = citations[0]?.citation;
				const source = citation && record.messages.find((message) => message.id === citation.messageId && message.role === "assistant");
				if (
					citations.length !== 1 ||
					citations[0]!.source !== link ||
					!citation ||
					citation.chatId !== chatId ||
					citation.text.trim() !== input.quotes[index] ||
					!source ||
					sideSegmentId(record.messages, source.id) !== target.anchor.messageId
				) {
					return Response.json({ error: "The quoted source is not in this teaching segment" }, { status: 400 });
				}
			}
		}

		const key = runKey(chatId, target.id);
		const active = runs.get(key);
		if (
			input.requestId &&
			(active?.operationId === input.requestId ||
				target.messages.some((message) => message.id === input.requestId || message.requestId === input.requestId))
		) {
			return responseFor(chatId, target, active);
		}
		if (active) return Response.json({ error: "This side conversation is still being answered" }, { status: 409 });

		let thread = target;
		let modelThread = target;
		if (input.retry) {
			const last = target.messages.at(-1);
			if (last?.role === "assistant" && last.error !== undefined) {
				modelThread = {
					...target,
					messages: target.messages.slice(0, target.messages.findLastIndex((message) => message.role === "user") + 1),
				};
			} else if (!sideThreadAwaitsAnswer(target)) {
				return Response.json({ error: "Nothing to retry" }, { status: 409 });
			}
		} else {
			const question = newSideQuestion(input.text, input.quotes);
			if (input.quoteCitations?.length) question.quoteCitations = [...input.quoteCitations];
			if (input.requestId) question.id = input.requestId;
			thread = { ...target, open: true, messages: [...target.messages, question] };
			modelThread = thread;
		}

		// First turn in a new side thread sends the lesson context + first question;
		// follow-up turns resume the existing ACP session and send only the latest question.
		const lesson = sideChatLessonDocument(record.messages);
		const turns = sideChatModelTurns(modelThread, lesson);
		let promptText = thread.acpSessionId
			? turns[turns.length - 1]!.text
			: turns.map((t) => t.text).join("\n\n");
		if (input.working?.trim()) {
			promptText += `\n\nLearner's current working (not submitted):\n${input.working.trim()}`;
		}

		const instructions = deps.instructions();
		const stored = deps.chatStore.updateSideChats(chatId, (current) =>
			current.some((entry) => entry.id === thread.id)
				? current.map((entry) => (entry.id === thread.id ? thread : entry))
				: [...current, thread],
		);
		if (!stored) return Response.json({ error: "Unknown chat" }, { status: 404 });

		const run: SideRun = {
			controller: new AbortController(),
			text: "",
			answerId: newMessageId(),
			updatedAt: new Date().toISOString(),
			model: `${engine.model.provider}:${engine.model.id}`,
			operationId: input.requestId,
			listeners: new Set(),
			settled: Promise.resolve(),
		};
		runs.set(key, run);

		const broadcast = (event: SideStreamEvent) => {
			for (const listener of [...run.listeners]) {
				try {
					listener(event);
				} catch {
					/* detached view */
				}
			}
		};
		announce(chatId);

		run.settled = (async () => {
			let settledThread: SideChatThread | undefined;
			try {
				const result = await streamSideAnswer({
					engine,
					instructions,
					promptText,
					chatId,
					threadId: thread.id,
					existingSessionId: thread.acpSessionId,
					signal: run.controller.signal,
					onText: (text) => {
						run.text = text;
						run.updatedAt = new Date().toISOString();
						broadcast({ type: "text", text });
					},
				});
				const at = new Date().toISOString();
				const answer: SideChatMessage = {
					id: run.answerId,
					role: "assistant",
					text: result.text,
					at,
					model: run.model,
					requestId: input.requestId,
					...(result.outcome === "aborted" ? { stopped: true } : {}),
					...(result.outcome === "error" ? { error: result.errorMessage ?? "The model call failed." } : {}),
				};
				deps.chatStore.updateSideChats(chatId, (current) =>
					current.map((entry) => {
						if (entry.id !== thread.id) return entry;
						settledThread = {
							...entry,
							...(result.acpSessionId ? { acpSessionId: result.acpSessionId } : {}),
							messages: [...entry.messages, answer],
						};
						return settledThread;
					}),
				);
				if (result.usage) {
					try {
						deps.chatStore.appendTurnUsage(chatId, {
							id: run.answerId,
							messageId: answer.id,
							at,
							model: run.model,
							steps: [
								{
									inputTokens: result.usage.input,
									outputTokens: result.usage.output,
									cacheReadTokens: result.usage.cacheRead,
									cacheWriteTokens: result.usage.cacheWrite,
									cacheWrite1hTokens: result.usage.cacheWrite1h ?? 0,
									reasoningTokens: result.usage.reasoning ?? 0,
								},
							],
						});
					} catch {
						/* deleted session */
					}
				}
			} catch (error) {
				console.error(`[chat ${chatId}] side answer failed to save:`, error);
				broadcast({ type: "error", error: "The side answer could not be saved." });
			} finally {
				runs.delete(key);
				announce(chatId);
				emit("record-changed", { chatId });
				if (settledThread) broadcast({ type: "done", thread: settledThread });
				run.listeners.clear();
			}
		})();

		return responseFor(chatId, thread, run);
	}

	function snapshot(chatId: string): SideChatThread[] {
		return (deps.chatStore.getChat(chatId)?.sideChats ?? []).map((thread) => {
			const run = runs.get(runKey(chatId, thread.id));
			const messages = run
				? [
						...thread.messages,
						{
							id: run.answerId,
							role: "assistant" as const,
							text: run.text,
							at: run.updatedAt,
							model: run.model,
							pending: true,
						},
					]
				: [...thread.messages];
			return { ...thread, messages };
		});
	}

	function setOpen(chatId: string, threadId: string, open: boolean) {
		let found: SideChatThread | undefined;
		const stored = deps.chatStore.updateSideChats(chatId, (current) =>
			current.map((thread) => {
				if (thread.id !== threadId) return thread;
				found = { ...thread, open };
				return found;
			}),
		);
		if (!stored) return "unknown-chat" as const;
		if (!found) return "unknown-thread" as const;
		announce(chatId);
		return found;
	}

	function stop(chatId: string, threadId: string): boolean {
		const run = runs.get(runKey(chatId, threadId));
		if (!run) return false;
		run.controller.abort();
		return true;
	}

	function stopAll(chatId: string): void {
		for (const [key, run] of runs) if (key.startsWith(`${chatId}\u0000`)) run.controller.abort();
	}

	return {
		list,
		ask,
		watch,
		snapshot,
		setOpen,
		stop,
		stopAll,
		settled: (chatId, threadId) => runs.get(runKey(chatId, threadId))?.settled ?? Promise.resolve(),
	};
}

function modelForId(modelId: string): Model<Api> {
	const found = getAgyCatalogModels().find((m) => m.id === modelId);
	if (found) return found;
	return {
		id: modelId,
		name: modelId,
		api: AGY_API,
		provider: AGY_PROVIDER,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	};
}

async function productionEngineFor(record: ChatRecord): Promise<SideAnswerEngine | Response> {
	const spec = resolveSideQuestionSpec(record.settings, stores.settingsStore.readSettings());
	if (!spec) return Response.json(modelsNotConfigured(["strong"]), { status: 503 });
	const status = getAgyStatus();
	if (!isAgyReady(status) || !status.binaryPath) {
		return Response.json(providerKeyMissingEnvelope(AGY_PROVIDER, ["strong"]), { status: 503 });
	}
	const model = modelForId(spec.id);
	return {
		binaryPath: status.binaryPath,
		model,
		level: clampThinkingLevel(spec.thinkingLevel, getSupportedThinkingLevels(model)),
	};
}

interface SideChatGlobal {
	__lhSideChatService?: SideChatService;
}

export const sideChats: SideChatService = ((globalThis as typeof globalThis & SideChatGlobal).__lhSideChatService ??=
	createSideChatService({
		chatStore: stores.chatStore,
		engineFor: productionEngineFor,
		instructions: () => composeSideChatInstructions(effectiveSettings().agent.prompts),
	}));
