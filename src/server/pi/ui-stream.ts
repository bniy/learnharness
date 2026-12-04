import type { AgentEvent, AgentMessage } from "../../core/agent-types.ts";
import { ToolCallIdUniquifier } from "./call-ids.ts";
import type { PluginQuestionLedger } from "../../agent/plugin-question-tools.ts";

/**
 * THE NATIVE WIRE: one agent turn, streamed to every view as AgentEvents.
 * Tool-call IDs uniquify at this boundary when needed. The SSE body is:
 *
 *   data: {"type":"agent_start"}\n\n
 *   data: {"type":"message_update","message":{…}}\n\n
 *   …
 *   data: {"type":"agent_end","messages":[…]}\n\n
 *   data: [DONE]\n\n
 */

export type TurnWireEvent =
	| AgentEvent
	| { type: "message_update"; message: AgentMessage }
	| { type: "error"; errorText: string };

export interface PiTurnSpec {
	/** Async turn executor (backed by `agy acp`). Emits AgentEvents via `emit`
	 *  and returns the new messages produced during this turn. */
	run: (ctx: {
		emit: (event: AgentEvent) => void;
		signal: AbortSignal;
	}) => Promise<{ newMessages: AgentMessage[]; aborted?: boolean }>;
	/** Existing transcript messages already in the chat record before this turn. */
	baseMessages?: readonly AgentMessage[];
	/** Optional plugin question ledger for wire decoration and settlement. */
	questionLedger?: PluginQuestionLedger;
	/** Error-masking policy for loop-level failures. */
	onError?: (error: unknown) => string;
	/** Report settlement failure while the views are still open. */
	onSettleError?: (error: unknown) => string;
	/** Release liveness even if the normal finish seam throws. */
	onSettleFailure?: (error: unknown, reportedErrorText?: string) => void;
	/** Canonical end-of-turn seam: persist + usage + extraction + endTurn.
	 *  Receives baseMessages + newMessages. */
	onFinish: (messages: AgentMessage[], isAborted: boolean) => void;
	/** Tool-call ids already used in this chat's record. */
	usedToolCallIds?: ReadonlySet<string>;
	/** Coalescing window for update fan-out. Defaults to 100ms. */
	updateFlushMs?: number;
}

export interface PiTurnSubscriber {
	push(event: TurnWireEvent): void;
	done(): void;
}

export interface PiTurnHandle {
	subscribe(): ReadableStream<Uint8Array>;
	abort(): void;
}

export function runPiTurn(spec: PiTurnSpec): PiTurnHandle {
	const {
		run,
		baseMessages = [],
		questionLedger,
		onError,
		onFinish,
		onSettleError,
		onSettleFailure,
		usedToolCallIds,
		updateFlushMs = 100,
	} = spec;
	const uniquifier = usedToolCallIds ? new ToolCallIdUniquifier(usedToolCallIds) : undefined;
	const controller = new AbortController();

	let settled = false;
	let sawAbort = false;
	let reportedErrorText: string | undefined;
	let emittedAgentEnd = false;

	const log: TurnWireEvent[] = [];
	const updateSlots = new Map<string, number>();
	const pending = new Map<string, TurnWireEvent>();
	const subscribers = new Set<PiTurnSubscriber>();

	const coalesceKey = (event: TurnWireEvent): string | null => {
		if (event.type === "message_update") return "message";
		if (event.type === "tool_execution_update") return `tool:${event.toolCallId}`;
		return null;
	};

	const send = (event: TurnWireEvent) => {
		if (settled) return;
		const key = coalesceKey(event);
		if (key !== null) {
			const idx = updateSlots.get(key);
			if (idx !== undefined) log[idx] = event;
			else {
				updateSlots.set(key, log.length);
				log.push(event);
			}
			pending.set(key, event);
			armFlush();
			return;
		}
		if (event.type === "message_end") updateSlots.delete("message");
		if (event.type === "tool_execution_end") updateSlots.delete(`tool:${event.toolCallId}`);
		flushPending();
		log.push(event);
		for (const sub of subscribers) sub.push(event);
	};

	let flushTimer: ReturnType<typeof setTimeout> | undefined;
	const flushPending = () => {
		if (flushTimer !== undefined) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		if (pending.size === 0) return;
		const batch = [...pending.values()];
		pending.clear();
		for (const sub of subscribers) for (const event of batch) sub.push(event);
	};
	const armFlush = () => {
		if (flushTimer !== undefined) return;
		flushTimer = setTimeout(() => {
			flushTimer = undefined;
			flushPending();
		}, updateFlushMs);
		(flushTimer as { unref?: () => void }).unref?.();
	};
	const closeAll = () => {
		if (settled) return;
		flushPending();
		settled = true;
		for (const sub of subscribers) sub.done();
		subscribers.clear();
	};

	const settleWith = (newMessages: readonly AgentMessage[]) => {
		try {
			const combined = [...baseMessages, ...newMessages].filter(
				(m) => (m as { role?: string }).role !== "system",
			);
			const mapped = (uniquifier?.remapSettled(combined) as AgentMessage[]) ?? combined;
			const finalMessages = questionLedger?.settled(combined, mapped) ?? mapped;
			onFinish(finalMessages, sawAbort);
		} catch (err) {
			console.error("[turn] settlement failed:", err);
			try { onSettleFailure?.(err, reportedErrorText); }
			catch (cleanupError) { console.error("[turn] settlement cleanup failed:", cleanupError); }
			if (reportedErrorText === undefined) {
				reportedErrorText = onSettleError?.(err) ?? "An error occurred.";
				send({ type: "error", errorText: reportedErrorText });
			}
		}
	};

	const handle = (event: AgentEvent) => {
		if (settled) return;
		if (event.type === "agent_end") emittedAgentEnd = true;
		const mapped = uniquifier ? uniquifier.event(event) : event;
		const uniqued = questionLedger ? questionLedger.wire(event, mapped) : mapped;
		if (uniqued) {
			const wire: TurnWireEvent =
				uniqued.type === "message_update"
					? { type: "message_update", message: uniqued.message }
					: uniqued;
			send(wire);
		}
		if (event.type === "message_end") {
			const m = event.message as { role?: string; stopReason?: string } | undefined;
			if (m?.role === "assistant" && m.stopReason === "aborted") sawAbort = true;
		}
	};

	void (async () => {
		let collected: AgentMessage[] = [];
		try {
			const result = await run({ emit: handle, signal: controller.signal });
			collected = result.newMessages;
			if (result.aborted) sawAbort = true;
			if (!emittedAgentEnd && !settled) {
				handle({ type: "agent_end", messages: [...baseMessages, ...collected] });
			}
			if (!settled) {
				settleWith(collected);
				closeAll();
			}
		} catch (err) {
			if (settled) {
				console.error("[turn] error after settlement:", err);
				return;
			}
			if (controller.signal.aborted) {
				sawAbort = true;
				if (!emittedAgentEnd) handle({ type: "agent_end", messages: [...baseMessages, ...collected] });
				settleWith(collected);
				closeAll();
				return;
			}
			console.error("[turn] agent loop failed:", err);
			reportedErrorText = onError?.(err) ?? "An error occurred.";
			send({ type: "error", errorText: reportedErrorText });
			settleWith(collected);
			closeAll();
		}
	})();

	return {
		subscribe() {
			let sub: PiTurnSubscriber | undefined;
			const stream = new ReadableStream<Uint8Array>({
				start(streamController) {
					const encoder = new TextEncoder();
					let closed = false;
					sub = {
						push(event) {
							if (closed) return;
							try {
								streamController.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
							} catch {
								closed = true;
							}
						},
						done() {
							if (closed) return;
							closed = true;
							try {
								streamController.enqueue(encoder.encode("data: [DONE]\n\n"));
								streamController.close();
							} catch {
								/* already cancelled */
							}
						},
					};
					subscribers.add(sub);
					for (const event of log) sub.push(event);
					if (settled) sub.done();
				},
				cancel() {
					if (sub) subscribers.delete(sub);
				},
			});
			return stream;
		},
		abort() {
			if (settled) return;
			sawAbort = true;
			controller.abort();
		},
	};
}

/** The subscriber-shaped SSE response — the POST /api/chat response and
 * GET /api/chats/[id]/stream are BOTH this: same headers, same wire
 * dialect, one protocol for the client to consume. */
export function piTurnResponse(handle: PiTurnHandle): Response {
	return new Response(handle.subscribe(), {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			"X-Accel-Buffering": "no",
		},
	});
}
