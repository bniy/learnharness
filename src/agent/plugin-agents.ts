import { randomUUID } from "node:crypto";
import type { AgentMessage, AgentTool, AssistantMessage, JsonValue, ToolResultMessage, Usage } from "../core/agent-types.ts";
import { Value } from "typebox/value";
import type {
	PluginAgentDefinition,
	PluginAgentInputOptions,
	PluginAgentRecord,
	PluginAgentService,
	PluginAgentSnapshot,
	PluginCallPurpose,
	PluginModelSpec,
} from "../core/plugin-agents.ts";
import type { PluginAgentRecordStore } from "../core/ports.ts";
import { acquireAcpSession, type AcpPromptBlock } from "./agy/index.ts";
import type { SubagentEngine } from "./subagents/agy-run.ts";

export type { PluginAgentRecordStore } from "../core/ports.ts";

export interface PluginAgentServiceDeps {
	store: PluginAgentRecordStore;
	engineFor(model: PluginModelSpec, purpose: PluginCallPurpose): Promise<SubagentEngine> | SubagentEngine;
	onUsage?: (model: PluginModelSpec, usage: Usage) => void;
	signal?: AbortSignal;
	onChange?: () => void;
}

const clone = <T>(value: T): T => structuredClone(value);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
function identifier(id: string, label: string): void {
	if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error(`Invalid ${label}`);
}
function callIdentifier(id: string): void {
	if (typeof id !== "string" || !id.length || id.length > 512 || /[\x00-\x1f]/.test(id)) {
		throw new Error("Invalid tool call id");
	}
}

interface Run {
	controller: AbortController;
	cancelled: boolean;
}

interface Session {
	record: PluginAgentRecord & { acpSessionId?: string };
	listeners: Set<(snapshot: PluginAgentSnapshot) => void>;
	run?: Run;
	partial?: AssistantMessage;
	timer?: ReturnType<typeof setTimeout>;
	poisoned?: Error;
	notifyQueued?: boolean;
}

function promptFromLatestInput(messages: readonly AgentMessage[]): AcpPromptBlock[] {
	const blocks: AcpPromptBlock[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i]!;
		if (m.role === "assistant") break;
		if (m.role === "user") {
			if (typeof m.content === "string" && m.content.trim()) {
				blocks.unshift({ type: "text", text: m.content });
			} else if (Array.isArray(m.content)) {
				const parts: AcpPromptBlock[] = [];
				for (const c of m.content) {
					if (c.type === "text" && c.text.trim()) parts.push({ type: "text", text: c.text });
					else if (c.type === "image") parts.push({ type: "image", data: c.data, mimeType: c.mimeType });
				}
				blocks.unshift(...parts);
			}
		} else if (m.role === "toolResult") {
			const textParts = m.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			blocks.unshift({
				type: "text",
				text: `[External input for ${m.toolName} (${m.toolCallId})]\n${textParts}`,
			});
		}
	}
	return blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }];
}

/** Managed plugin agent sessions backed by `agy acp --agent learnharness-plugin-<id>`. */
export function createPluginAgentService(deps: PluginAgentServiceDeps): PluginAgentService {
	const definitions = new Map<string, PluginAgentDefinition>();
	const sessions = new Map<string, Session>();
	let disposed = false;
	const open = () => {
		if (disposed || deps.signal?.aborted) throw new Error("Plugin agent service unavailable: disposed or disabled");
	};
	const snapshot = (s: Session): PluginAgentSnapshot => clone({ ...s.record, ...(s.partial ? { partial: s.partial } : {}) });
	const notify = (s: Session) => {
		if (s.timer) clearTimeout(s.timer);
		s.timer = undefined;
		if (disposed || s.notifyQueued) return;
		s.notifyQueued = true;
		queueMicrotask(() => {
			s.notifyQueued = false;
			if (disposed) return;
			for (const listener of [...s.listeners]) {
				try {
					listener(snapshot(s));
				} catch {
					/* views cannot fail a managed run */
				}
			}
			try {
				deps.onChange?.();
			} catch {
				/* notification is not persistence */
			}
		});
	};
	const commit = (s: Session, next: PluginAgentRecord & { acpSessionId?: string }) => {
		if (disposed) throw new Error("Plugin agent service disposed");
		if (s.poisoned) throw s.poisoned;
		const record = clone({ ...next, updatedAt: new Date().toISOString() });
		try {
			deps.store.save(record);
		} catch (error) {
			s.poisoned = new Error(`Plugin agent persistence failed: ${errorText(error)}`);
			s.run?.controller.abort();
			s.record = { ...s.record, status: "error", error: s.poisoned.message };
			notify(s);
			throw s.poisoned;
		}
		s.record = record;
		notify(s);
	};

	for (const loaded of deps.store.list()) {
		identifier(loaded.id, "session id");
		identifier(loaded.definitionId, "definition id");
		if (sessions.has(loaded.id)) throw new Error(`Duplicate plugin agent session: ${loaded.id}`);
		const s: Session = { record: clone(loaded), listeners: new Set() };
		sessions.set(loaded.id, s);
		if (loaded.status === "running") {
			commit(s, { ...loaded, status: "interrupted", error: "Run interrupted by restart; tools were not replayed" });
		}
	}

	const session = (id: string): Session => {
		identifier(id, "session id");
		const s = sessions.get(id);
		if (!s) throw new Error(`Plugin agent session not found: ${id}`);
		return s;
	};
	const definition = (s: Session) => {
		const d = definitions.get(s.record.definitionId);
		if (!d) throw new Error(`Plugin agent definition unavailable: ${s.record.definitionId}`);
		return d;
	};
	const cancel = (s: Session) => {
		const run = s.run;
		if (!run || run.cancelled) return;
		run.cancelled = true;
		run.controller.abort();
		s.partial = undefined;
		commit(s, { ...s.record, status: s.record.pending.length ? "waiting" : "interrupted", error: "Run cancelled" });
	};

	const launch = (s: Session, d: PluginAgentDefinition, purpose: PluginCallPurpose) => {
		const run: Run = { controller: new AbortController(), cancelled: false };
		s.run = run;
		const active = () => {
			if (disposed || run.cancelled || run.controller.signal.aborted || s.poisoned || definitions.get(d.id) !== d) {
				throw new Error("Plugin agent run cancelled or unavailable");
			}
		};
		void (async () => {
			try {
				const engine = await deps.engineFor(clone(d.model), purpose);
				active();
				const inputs = new Map<string, { toolName: string; input: unknown }>();
				const tools: AgentTool<any>[] = (d.tools ?? []).map((tool) => ({
					name: tool.name,
					label: tool.name,
					description: tool.description,
					parameters: tool.parameters,
					prepareArguments: tool.prepareArguments,
					execute: async (id, args, signal, onUpdate) => {
						active();
						if (tool.kind === "input") {
							inputs.set(id, { toolName: tool.name, input: clone(args) });
							return {
								content: [{ type: "text", text: "Input requested — stop now and wait for the external answer." }],
								details: null,
								terminate: true,
							};
						}
						return tool.execute!(id, args, signal, onUpdate);
					},
				}));

				const acquired = await acquireAcpSession({
					poolKey: `plugin:${d.id}:${s.record.id}`,
					binaryPath: engine.binaryPath,
					roleId: `learnharness-plugin-${d.id}`,
					description: `LearnHarness plugin agent ${d.id}`,
					instructions: d.instructions,
					tools,
					builtinTools: [],
					existingSessionId: s.record.acpSessionId,
				});

				const { entry, release } = acquired;
				try {
					if (entry.sessionId !== s.record.acpSessionId) {
						commit(s, { ...s.record, acpSessionId: entry.sessionId });
					}
					const prompt = promptFromLatestInput(s.record.messages);
					const turnResult = await entry.client.runPromptTurn({
						sessionId: entry.sessionId,
						prompt,
						modelId: engine.model.id,
						effort: engine.thinkingLevel,
						mcpBridge: entry.mcpBridge,
						signal: run.controller.signal,
						onUsage: (usage) => {
							try {
								deps.onUsage?.(clone(d.model), clone(usage));
							} catch {
								console.error("[plugin-agents] Plugin accounting failure", { definitionId: d.id, sessionId: s.record.id });
							}
						},
						onEvent: (event) => {
							if (disposed || run.cancelled || s.poisoned) return;
							if (event.type === "message_update" && event.message.role === "assistant") {
								s.partial = event.message;
								if (!s.timer) {
									s.timer = setTimeout(() => {
										if (!disposed && !run.cancelled) notify(s);
									}, 100);
									s.timer.unref?.();
								}
							}
						},
					});

					active();
					s.partial = undefined;
					const newMessages = turnResult.messages.filter(
						(m) => !(m.role === "toolResult" && inputs.has((m as ToolResultMessage).toolCallId)),
					);
					const newPending = [...inputs.entries()].map(([toolCallId, info]) => ({
						toolCallId,
						toolName: info.toolName,
						input: info.input,
					}));
					const nextPending = [...s.record.pending, ...newPending];
					commit(s, {
						...s.record,
						messages: [...s.record.messages, ...newMessages],
						pending: nextPending,
						status:
							turnResult.aborted
								? "interrupted"
								: nextPending.length > 0
									? "waiting"
									: "idle",
					});
				} finally {
					release();
				}
			} catch (error) {
				if (!disposed && !run.cancelled && !s.poisoned) {
					try {
						commit(s, { ...s.record, status: "error", error: errorText(error) });
					} catch {
						/* commit failed closed */
					}
				}
			} finally {
				if (s.run === run) s.run = undefined;
				if (!disposed) {
					s.partial = undefined;
					notify(s);
				}
			}
		})();
	};

	const accept = (s: Session, options: PluginAgentInputOptions) => {
		open();
		identifier(options?.requestId, "request id");
		if (options.purpose !== undefined && options.purpose !== "user" && options.purpose !== "background") {
			throw new Error("Invalid call purpose");
		}
		if (s.poisoned) throw s.poisoned;
		definition(s);
		if (s.record.acceptedInputs.includes(options.requestId)) return false;
		if (s.run) throw new Error("Plugin agent session is busy");
		return true;
	};
	const accepted = (s: Session, options: PluginAgentInputOptions, patch: Partial<PluginAgentRecord>) => {
		commit(s, { ...s.record, ...patch, error: undefined, acceptedInputs: [...s.record.acceptedInputs, options.requestId] });
	};

	const service: PluginAgentService = {
		register(input) {
			open();
			identifier(input.id, "definition id");
			if (definitions.has(input.id)) throw new Error(`Plugin agent definition already registered: ${input.id}`);
			if (typeof input.instructions !== "string" || !input.model) throw new Error("Invalid plugin agent definition");
			if (input.maxTurns !== undefined && (!Number.isSafeInteger(input.maxTurns) || input.maxTurns < 1)) {
				throw new Error("Invalid maxTurns");
			}
			const names = new Set<string>();
			for (const tool of input.tools ?? []) {
				identifier(tool.name, "tool name");
				if (names.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
				names.add(tool.name);
				if (tool.kind !== undefined && tool.kind !== "server" && tool.kind !== "input") throw new Error("Invalid tool kind");
				const toolName = tool.name;
				if (tool.kind === "input") {
					if (tool.execute !== undefined) throw new Error(`Input tools are declarative; execute is not allowed: ${toolName}`);
					if (tool.endRun !== undefined) throw new Error(`Input tools always pause; endRun is not allowed: ${toolName}`);
				} else if (typeof tool.execute !== "function") {
					throw new Error(`Missing execute for server tool: ${toolName}`);
				}
			}
			const d = {
				...input,
				model: clone(input.model),
				tools: input.tools?.map((t) => ({
					...t,
					parameters: clone(t.parameters),
					resultSchema: t.resultSchema ? clone(t.resultSchema) : undefined,
				})),
			};
			definitions.set(d.id, d);
			return () => {
				if (definitions.get(d.id) !== d) return;
				definitions.delete(d.id);
				for (const s of sessions.values()) if (s.record.definitionId === d.id) cancel(s);
			};
		},
		create(definitionId) {
			open();
			identifier(definitionId, "definition id");
			if (!definitions.has(definitionId)) throw new Error(`Plugin agent definition unavailable: ${definitionId}`);
			const now = new Date().toISOString();
			const s: Session = {
				listeners: new Set(),
				record: {
					version: 1,
					id: randomUUID(),
					definitionId,
					createdAt: now,
					updatedAt: now,
					messages: [],
					pending: [],
					status: "idle",
					acceptedInputs: [],
				},
			};
			commit(s, s.record);
			sessions.set(s.record.id, s);
			return snapshot(s);
		},
		list() {
			open();
			return [...sessions.values()].map(snapshot);
		},
		get(id) {
			open();
			return snapshot(session(id));
		},
		async send(id, text, options) {
			const s = session(id);
			if (!accept(s, options)) return snapshot(s);
			if (typeof text !== "string" || !text.trim()) throw new Error("Explicit nonempty prompt required");
			if (s.record.pending.length) throw new Error("External inputs are pending; answer all pending calls before sending");
			accepted(s, options, {
				status: "running",
				messages: [...s.record.messages, { role: "user", content: text, timestamp: Date.now() }],
			});
			launch(s, definition(s), options.purpose ?? "user");
			return snapshot(s);
		},
		async answer(id, toolCallId, value, options) {
			const s = session(id);
			callIdentifier(toolCallId);
			if (!accept(s, options)) return snapshot(s);
			const pending = s.record.pending.find((p) => p.toolCallId === toolCallId);
			if (!pending) throw new Error(`Pending input not found: ${toolCallId}`);
			const d = definition(s);
			const tool = d.tools?.find((t) => t.name === pending.toolName && t.kind === "input");
			if (!tool) throw new Error(`Input tool unavailable: ${pending.toolName}`);
			if (tool.resultSchema && !Value.Check(tool.resultSchema, value)) throw new Error(`Invalid answer for ${pending.toolName}`);
			const serialized = JSON.stringify(value);
			if (serialized === undefined) throw new Error("Answer must be JSON serializable");
			const json: JsonValue = JSON.parse(serialized);
			const result = tool.formatResult ? tool.formatResult(clone(json)) : { content: [{ type: "text" as const, text: serialized }], details: json };
			if (result.isError || !Array.isArray(result.content)) throw new Error("Answer formatter must return a successful tool result");
			const remaining = s.record.pending.filter((p) => p !== pending);
			const messages = [...s.record.messages];
			let start = messages.length - 1;
			while (start >= 0 && messages[start]!.role !== "assistant") start--;
			const assistant = messages[start];
			const order = assistant?.role === "assistant" ? assistant.content.filter((c) => c.type === "toolCall").map((c) => c.id) : [];
			const insertion = messages.findIndex(
				(m, i) => i > start && m.role === "toolResult" && order.indexOf(m.toolCallId) > order.indexOf(toolCallId),
			);
			messages.splice(insertion < 0 ? messages.length : insertion, 0, {
				role: "toolResult",
				toolCallId,
				toolName: tool.name,
				content: result.content,
				details: result.details === undefined ? undefined : JSON.parse(JSON.stringify(result.details)),
				usage: result.usage,
				isError: false,
				timestamp: Date.now(),
			});
			accepted(s, options, { messages, pending: remaining, status: remaining.length ? "waiting" : "running" });
			if (!remaining.length) launch(s, d, options.purpose ?? "user");
			return snapshot(s);
		},
		async run(id, options) {
			const s = session(id);
			if (!accept(s, options)) return snapshot(s);
			if (s.record.pending.length) throw new Error("External inputs are pending; answer all pending calls before resuming");
			if (!s.record.messages.length || s.record.messages.at(-1)?.role === "assistant") {
				throw new Error("No runnable persisted input; use .send(id, explicitPrompt, {requestId, purpose:'background'}) to start a task");
			}
			accepted(s, options, { status: "running" });
			launch(s, definition(s), options.purpose ?? "background");
			return snapshot(s);
		},
		abort(id) {
			open();
			cancel(session(id));
		},
		subscribe(id, listener) {
			open();
			const s = session(id);
			s.listeners.add(listener);
			try {
				listener(snapshot(s));
			} catch (error) {
				s.listeners.delete(listener);
				throw error;
			}
			return () => {
				s.listeners.delete(listener);
			};
		},
		async dispose() {
			if (disposed) return;
			let failure: unknown;
			for (const s of sessions.values()) {
				try {
					cancel(s);
				} catch (error) {
					failure ??= error;
				}
				if (s.timer) clearTimeout(s.timer);
				s.listeners.clear();
			}
			disposed = true;
			definitions.clear();
			deps.signal?.removeEventListener("abort", disabled);
			if (failure) throw failure;
		},
	};
	const disabled = () => {
		void service.dispose().catch(() => {});
	};
	deps.signal?.addEventListener("abort", disabled, { once: true });
	if (deps.signal?.aborted) disabled();
	return service;
}
