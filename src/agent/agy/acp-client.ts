/**
 * Antigravity Agent Client Protocol (`agy acp`) stdio JSON-RPC v1 client.
 *
 * Google ToS Section 6 compliance:
 * - Spawns the unmodified official `agy acp` binary over stdio JSON-RPC.
 * - Identifies honestly in `initialize` as `clientInfo: { name: "learnharness", title: "LearnHarness", version }`
 *   (never spoofs Zed, JetBrains, or other allowlisted IDEs).
 * - Delegates authentication 100% to `agy` (`authenticate` JSON-RPC / `agy acp --login`),
 *   never reading, extracting, storing, or rotating Google OAuth tokens.
 * - Preserves `agy`'s own agent loop and compaction via `session/new`, `session/resume`,
 *   `session/prompt`, and `session/cancel`.
 * - Auto-approves only LearnHarness's own loopback MCP tools while denying
 *   unauthorized built-in writes/shell executions.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import packageMetadata from "../../../package.json" with { type: "json" };
import {
	emptyUsage,
	type AgentEvent,
	type AgentMessage,
	type AssistantMessage,
	type ImageContent,
	type JsonObject,
	type StopReason,
	type TextContent,
	type ThinkingContent,
	type ThinkingLevel,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
} from "../../core/agent-types.ts";
import {
	AGY_ACP_CLIENT_INFO,
	AGY_API,
	AGY_PROVIDER,
	type AgyAuthMethod,
	type AgyAuthMethodId,
} from "../../core/contracts/agy.ts";
import { AGY_MCP_SERVER_NAME, type AgyMcpBridge, type ExecutedMcpCall } from "./mcp-server.ts";
import type { AgyMcpServerSpec } from "./workspace.ts";

export const ACP_AUTH_REQUIRED_CODE = -32000;
export const ACP_SESSION_NOT_FOUND_CODE = -32002;

export class AcpRpcError extends Error {
	readonly code: number;
	readonly data?: unknown;
	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = "AcpRpcError";
		this.code = code;
		this.data = data;
	}
}

export interface AcpModelOption {
	id: string;
	name: string;
	reasoning: boolean;
	supportedEfforts: ThinkingLevel[];
	contextWindow: number | null;
	maxTokens: number | null;
}

export interface AcpInitializeResult {
	protocolVersion: number;
	agentInfo?: { name?: string; title?: string; version?: string };
	authMethods: AgyAuthMethod[];
	capabilities?: Record<string, unknown>;
}

export interface AcpSessionInfo {
	sessionId: string;
	models: AcpModelOption[];
	currentModelId?: string;
	currentEffort?: ThinkingLevel;
}

export type AcpPromptBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export type SpawnAcpProcess = (
	binaryPath: string,
	args: string[],
	options: { cwd: string; env: NodeJS.ProcessEnv },
) => ChildProcessWithoutNullStreams;

const DEFAULT_EFFORT_MAP: Record<string, ThinkingLevel> = {
	off: "off",
	none: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	extra: "xhigh",
	xhigh: "xhigh",
	max: "max",
};

const TO_ACP_EFFORT: Record<ThinkingLevel, string> = {
	off: "low",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "extra",
	max: "max",
};

function parseEffortLabel(raw: string): ThinkingLevel | null {
	const normalized = raw.trim().toLowerCase();
	return DEFAULT_EFFORT_MAP[normalized] ?? null;
}

function parseAuthMethods(raw: unknown): AgyAuthMethod[] {
	if (!Array.isArray(raw)) return [];
	const allowed = new Set<string>(["oauth-personal", "oauth-business", "terminal-login"]);
	const methods: AgyAuthMethod[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		const id = typeof rec.id === "string" ? rec.id : typeof rec.type === "string" ? rec.type : "";
		if (!allowed.has(id)) continue;
		methods.push({
			id: id as AgyAuthMethodId,
			name: typeof rec.name === "string" ? rec.name : id,
			...(typeof rec.description === "string" ? { description: rec.description } : {}),
		});
	}
	return methods;
}

export function parseSessionOptions(raw: unknown): {
	models: AcpModelOption[];
	currentModelId?: string;
	currentEffort?: ThinkingLevel;
} {
	const models: AcpModelOption[] = [];
	let currentModelId: string | undefined;
	let currentEffort: ThinkingLevel | undefined;

	if (!raw || typeof raw !== "object") return { models };
	const obj = raw as Record<string, unknown>;

	// Support both ACP `models` / `availableModels` and `configOptions` shapes.
	const modelsField = obj.models as Record<string, unknown> | unknown[] | undefined;
	const availableList = Array.isArray(modelsField)
		? modelsField
		: modelsField && typeof modelsField === "object" && Array.isArray((modelsField as Record<string, unknown>).availableModels)
			? ((modelsField as Record<string, unknown>).availableModels as unknown[])
			: Array.isArray(obj.availableModels)
				? (obj.availableModels as unknown[])
				: [];

	if (modelsField && typeof modelsField === "object" && !Array.isArray(modelsField)) {
		const cur = (modelsField as Record<string, unknown>).currentModelId;
		if (typeof cur === "string") currentModelId = cur;
	}

	let globalEfforts: ThinkingLevel[] = ["low", "medium", "high", "xhigh", "max"];
	if (Array.isArray(obj.configOptions)) {
		for (const opt of obj.configOptions as Record<string, unknown>[]) {
			if (!opt || typeof opt !== "object") continue;
			const category = String(opt.category ?? opt.id ?? opt.name ?? "").toLowerCase();
			if (category.includes("model") && Array.isArray(opt.options) && availableList.length === 0) {
				if (typeof opt.currentValue === "string") currentModelId = opt.currentValue;
				for (const item of opt.options as Record<string, unknown>[]) {
					if (!item || typeof item !== "object") continue;
					const id = String(item.value ?? item.id ?? "").trim();
					if (!id) continue;
					models.push({
						id,
						name: typeof item.name === "string" ? item.name : typeof item.label === "string" ? item.label : id,
						reasoning: true,
						supportedEfforts: globalEfforts,
						contextWindow: typeof item.contextWindow === "number" ? item.contextWindow : null,
						maxTokens: typeof item.maxTokens === "number" ? item.maxTokens : null,
					});
				}
			} else if (category.includes("thought") || category.includes("thinking") || category.includes("effort")) {
				if (typeof opt.currentValue === "string") {
					currentEffort = parseEffortLabel(opt.currentValue) ?? undefined;
				}
				if (Array.isArray(opt.options)) {
					const parsed: ThinkingLevel[] = [];
					for (const item of opt.options as Record<string, unknown>[]) {
						const val = typeof item === "string" ? item : String(item?.value ?? item?.id ?? item?.name ?? "");
						const mapped = parseEffortLabel(val);
						if (mapped && !parsed.includes(mapped)) parsed.push(mapped);
					}
					if (parsed.length > 0) globalEfforts = parsed;
				}
			}
		}
	}

	for (const item of availableList) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const id = String(rec.modelId ?? rec.id ?? "").trim();
		if (!id || models.some((m) => m.id === id)) continue;
		const name = typeof rec.name === "string" ? rec.name : id;
		let efforts = globalEfforts;
		if (Array.isArray(rec.supportedThinkingLevels) || Array.isArray(rec.efforts)) {
			const rawEfforts = (rec.supportedThinkingLevels ?? rec.efforts) as unknown[];
			const parsed = rawEfforts
				.map((e) => (typeof e === "string" ? parseEffortLabel(e) : null))
				.filter((e): e is ThinkingLevel => e !== null);
			if (parsed.length > 0) efforts = parsed;
		}
		models.push({
			id,
			name,
			reasoning: rec.reasoning !== false,
			supportedEfforts: efforts,
			contextWindow: typeof rec.contextWindow === "number" ? rec.contextWindow : null,
			maxTokens: typeof rec.maxTokens === "number" ? rec.maxTokens : null,
		});
	}

	if (globalEfforts.length > 0) {
		for (const m of models) {
			if (m.supportedEfforts.length === 0) m.supportedEfforts = globalEfforts;
		}
	}

	return { models, currentModelId, currentEffort };
}

function normalizeMcpToolName(raw: string): string {
	const prefixes = [
		`mcp__${AGY_MCP_SERVER_NAME}__`,
		`${AGY_MCP_SERVER_NAME}_`,
		`${AGY_MCP_SERVER_NAME}:`,
		`${AGY_MCP_SERVER_NAME}/`,
	];
	for (const p of prefixes) {
		if (raw.startsWith(p)) return raw.slice(p.length);
	}
	return raw;
}

function mapStopReason(raw: unknown): StopReason {
	switch (raw) {
		case "end_turn":
		case "stop":
			return "stop";
		case "max_tokens":
		case "length":
			return "length";
		case "cancelled":
		case "aborted":
			return "aborted";
		case "refusal":
		case "error":
			return "error";
		default:
			return "stop";
	}
}

function extractUsageFromResult(raw: unknown): { usage?: Partial<Usage>; contextWindow?: number } {
	if (!raw || typeof raw !== "object") return {};
	const obj = raw as Record<string, unknown>;
	const u = (obj.usage ?? (obj._meta && (obj._meta as Record<string, unknown>).usage)) as Record<string, unknown> | undefined;
	if (!u || typeof u !== "object") return {};
	const num = (v: unknown): number | undefined =>
		typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
	const input = num(u.inputTokens ?? u.input_tokens ?? u.input ?? u.promptTokens);
	const output = num(u.outputTokens ?? u.output_tokens ?? u.output ?? u.candidatesTokens);
	const cacheRead = num(u.cacheReadTokens ?? u.cache_read_input_tokens ?? u.cacheRead ?? u.cachedContentTokens);
	const cacheWrite = num(u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? u.cacheWrite);
	const reasoning = num(u.reasoningTokens ?? u.thoughtsTokenCount ?? u.reasoning);
	const totalTokens = num(u.totalTokens ?? u.total_tokens) ?? ((input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0));
	const contextWindow = num(obj.contextWindow ?? u.contextWindow);
	return {
		usage: {
			input: input ?? 0,
			output: output ?? 0,
			cacheRead: cacheRead ?? 0,
			cacheWrite: cacheWrite ?? 0,
			...(reasoning !== undefined ? { reasoning } : {}),
			totalTokens,
		},
		...(contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {}),
	};
}

interface PendingRpc {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
}

export interface AgyAcpClientOptions {
	binaryPath: string;
	cwd: string;
	agentName?: string;
	extraArgs?: readonly string[];
	env?: NodeJS.ProcessEnv;
	spawnProcess?: SpawnAcpProcess;
	/** Built-in tools allowed if `agy` asks permission (defaults to none — only LearnHarness MCP tools are approved). */
	allowedBuiltinTools?: ReadonlySet<string>;
}

export class AgyAcpClient {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<number, PendingRpc>();
	private readonly allowedBuiltins: ReadonlySet<string>;
	private nextRpcId = 1;
	private closed = false;
	private stderrTail = "";
	private updateHandler?: (params: Record<string, unknown>) => void;

	constructor(options: AgyAcpClientOptions) {
		const spawnFn = options.spawnProcess ?? ((bin, args, opts) =>
			spawn(bin, args, { ...opts, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
		const args = [
			"acp",
			"--disable-telemetry",
			...(options.agentName ? ["--agent", options.agentName] : []),
			...(options.extraArgs ?? []),
		];
		this.allowedBuiltins = options.allowedBuiltinTools ?? new Set();
		this.child = spawnFn(options.binaryPath, args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
		});

		const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
		rl.on("line", (line) => this.handleLine(line));

		this.child.stderr.on("data", (chunk: Buffer) => {
			this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-8_192);
		});

		this.child.on("error", (err) => {
			this.failAll(err);
		});
		this.child.on("close", (code, signal) => {
			this.closed = true;
			const detail = this.stderrTail.trim();
			this.failAll(
				new Error(
					`Antigravity ACP server exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})${detail ? `: ${detail}` : ""}`,
				),
			);
		});
	}

	get isClosed(): boolean {
		return this.closed;
	}

	private failAll(error: Error): void {
		for (const waiter of this.pending.values()) {
			waiter.reject(error);
		}
		this.pending.clear();
	}

	private sendJson(payload: Record<string, unknown>): void {
		if (this.closed) throw new Error("Antigravity ACP connection is closed.");
		this.child.stdin.write(`${JSON.stringify(payload)}\n`);
	}

	request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
		if (this.closed) return Promise.reject(new Error("Antigravity ACP connection is closed."));
		const id = this.nextRpcId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, {
				resolve: (v) => resolve(v as T),
				reject,
			});
			try {
				this.sendJson({
					jsonrpc: "2.0",
					id,
					method,
					...(params !== undefined ? { params } : {}),
				});
			} catch (err) {
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	notify(method: string, params?: Record<string, unknown>): void {
		if (this.closed) return;
		try {
			this.sendJson({
				jsonrpc: "2.0",
				method,
				...(params !== undefined ? { params } : {}),
			});
		} catch {
			/* ignore write race on closing pipe */
		}
	}

	private handleLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) return;
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			return;
		}

		// Response to a client request
		if ("id" in msg && !("method" in msg)) {
			const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
			const waiter = this.pending.get(id);
			if (!waiter) return;
			this.pending.delete(id);
			if (msg.error && typeof msg.error === "object") {
				const errObj = msg.error as Record<string, unknown>;
				const code = typeof errObj.code === "number" ? errObj.code : -32603;
				const message = typeof errObj.message === "string" ? errObj.message : "ACP RPC error";
				waiter.reject(new AcpRpcError(code, message, errObj.data));
			} else {
				waiter.resolve(msg.result);
			}
			return;
		}

		// Server-to-client request (e.g. `session/request_permission`)
		if ("id" in msg && typeof msg.method === "string") {
			void this.handleServerRequest(msg.id, msg.method, (msg.params ?? {}) as Record<string, unknown>);
			return;
		}

		// Notification (e.g. `session/update`)
		if (typeof msg.method === "string") {
			if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
				this.updateHandler?.(msg.params as Record<string, unknown>);
			}
		}
	}

	private async handleServerRequest(id: unknown, method: string, params: Record<string, unknown>): Promise<void> {
		if (method === "session/request_permission") {
			const decision = this.choosePermissionOption(params);
			this.sendJson({
				jsonrpc: "2.0",
				id,
				result: decision,
			});
			return;
		}

		// Refuse unsupported client capabilities (fs/terminal) cleanly so `agy` never mutates host files unexpectedly.
		this.sendJson({
			jsonrpc: "2.0",
			id,
			error: {
				code: -32601,
				message: `Unsupported client method: ${method}`,
			},
		});
	}

	private choosePermissionOption(params: Record<string, unknown>): Record<string, unknown> {
		const options = Array.isArray(params.options) ? (params.options as Record<string, unknown>[]) : [];
		const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
		const rawTitle = String(toolCall.title ?? toolCall.name ?? "");
		const isLearnHarnessMcp =
			rawTitle.includes(AGY_MCP_SERVER_NAME) ||
			String(toolCall.serverName ?? "") === AGY_MCP_SERVER_NAME;
		const isAllowedBuiltin = this.allowedBuiltins.has(rawTitle);
		const allow = isLearnHarnessMcp || isAllowedBuiltin;

		const findOption = (predicate: (opt: Record<string, unknown>) => boolean) =>
			options.find((opt) => opt && typeof opt === "object" && predicate(opt));

		if (allow) {
			const allowOpt =
				findOption((o) => String(o.kind ?? "").startsWith("allow")) ??
				findOption((o) => /allow/i.test(String(o.optionId ?? o.id ?? o.name ?? ""))) ??
				options[0];
			if (allowOpt) {
				const optionId = String(allowOpt.optionId ?? allowOpt.id ?? "allow");
				return { outcome: { outcome: "selected", optionId } };
			}
			return { outcome: { outcome: "selected", optionId: "allow_once" } };
		}

		const rejectOpt =
			findOption((o) => String(o.kind ?? "").startsWith("reject") || String(o.kind ?? "").startsWith("deny")) ??
			findOption((o) => /reject|deny/i.test(String(o.optionId ?? o.id ?? o.name ?? "")));
		if (rejectOpt) {
			const optionId = String(rejectOpt.optionId ?? rejectOpt.id ?? "reject");
			return { outcome: { outcome: "selected", optionId } };
		}
		return { outcome: { outcome: "cancelled" } };
	}

	async initialize(): Promise<AcpInitializeResult> {
		const res = await this.request<Record<string, unknown>>("initialize", {
			protocolVersion: 1,
			clientInfo: {
				name: AGY_ACP_CLIENT_INFO.name,
				title: AGY_ACP_CLIENT_INFO.title,
				version: packageMetadata.version,
			},
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
		});
		return {
			protocolVersion: typeof res?.protocolVersion === "number" ? res.protocolVersion : 1,
			agentInfo: res?.agentInfo as AcpInitializeResult["agentInfo"],
			authMethods: parseAuthMethods(res?.authMethods),
			capabilities: res?.agentCapabilities as Record<string, unknown> | undefined,
		};
	}

	async authenticate(methodId: AgyAuthMethodId): Promise<void> {
		await this.request("authenticate", { methodId });
	}

	private formatMcpServersParam(mcpServers: readonly AgyMcpServerSpec[]): Record<string, unknown>[] {
		return mcpServers.map((s) => ({
			type: "http",
			name: s.name,
			url: s.url,
			headers: s.headers
				? Object.entries(s.headers).map(([name, value]) => ({ name, value }))
				: [],
		}));
	}

	async createSession(options: {
		cwd: string;
		mcpServers?: readonly AgyMcpServerSpec[];
	}): Promise<AcpSessionInfo> {
		const res = await this.request<Record<string, unknown>>("session/new", {
			cwd: options.cwd,
			mcpServers: this.formatMcpServersParam(options.mcpServers ?? []),
		});
		const sessionId = String(res?.sessionId ?? "");
		if (!sessionId) throw new Error("Antigravity ACP server returned no sessionId from session/new.");
		const parsed = parseSessionOptions(res);
		return { sessionId, ...parsed };
	}

	async resumeSession(options: {
		sessionId: string;
		cwd: string;
		mcpServers?: readonly AgyMcpServerSpec[];
	}): Promise<AcpSessionInfo> {
		let res: Record<string, unknown>;
		try {
			res = await this.request<Record<string, unknown>>("session/resume", {
				sessionId: options.sessionId,
				cwd: options.cwd,
				mcpServers: this.formatMcpServersParam(options.mcpServers ?? []),
			});
		} catch (err) {
			if (err instanceof AcpRpcError && err.code === -32601) {
				// Fallback to `session/load` on older ACP v1 servers if `session/resume` isn't implemented
				res = await this.request<Record<string, unknown>>("session/load", {
					sessionId: options.sessionId,
					cwd: options.cwd,
					mcpServers: this.formatMcpServersParam(options.mcpServers ?? []),
				});
			} else {
				throw err;
			}
		}
		const parsed = parseSessionOptions(res);
		return { sessionId: options.sessionId, ...parsed };
	}

	async configureModelAndEffort(options: {
		sessionId: string;
		modelId?: string;
		effort?: ThinkingLevel;
	}): Promise<void> {
		if (options.modelId) {
			await this.request("session/set_model", {
				sessionId: options.sessionId,
				modelId: options.modelId,
			}).catch(() =>
				this.request("session/set_config_option", {
					sessionId: options.sessionId,
					configId: "model",
					value: options.modelId,
				}).catch(() => undefined),
			);
		}
		if (options.effort) {
			const mapped = TO_ACP_EFFORT[options.effort];
			await this.request("session/set_config_option", {
				sessionId: options.sessionId,
				configId: "thinking_level",
				value: mapped,
			}).catch(() =>
				this.request("session/set_config_option", {
					sessionId: options.sessionId,
					configId: "thought_level",
					value: mapped,
				}).catch(() => undefined),
			);
		}
	}

	cancelSession(sessionId: string): void {
		this.notify("session/cancel", { sessionId });
	}

	/**
	 * Run a single `session/prompt` turn over ACP, streaming native `AgentEvent`s
	 * so LearnHarness's UI views, tool docks, and record persistence work seamlessly.
	 */
	async runPromptTurn(options: {
		sessionId: string;
		prompt: readonly AcpPromptBlock[];
		modelId: string;
		effort?: ThinkingLevel;
		mcpBridge?: AgyMcpBridge;
		signal?: AbortSignal;
		onEvent: (event: AgentEvent) => void;
		onUsage?: (usage: Usage) => void;
	}): Promise<{
		messages: AgentMessage[];
		executedCalls: ExecutedMcpCall[];
		aborted: boolean;
	}> {
		const { sessionId, prompt, modelId, effort, mcpBridge, signal, onEvent, onUsage } = options;
		const emittedMessages: AgentMessage[] = [];
		const allExecutedCalls: ExecutedMcpCall[] = [];
		const pendingResultsForStep: ToolResultMessage[] = [];

		let currentAssistant: (AssistantMessage & { cliContextWindow?: number }) | null = null;
		let sawAbort = Boolean(signal?.aborted);
		const startTs = Date.now();

		const ensureAssistantStarted = (): AssistantMessage & { cliContextWindow?: number } => {
			if (currentAssistant) return currentAssistant;
			currentAssistant = {
				role: "assistant",
				content: [],
				api: AGY_API,
				provider: AGY_PROVIDER,
				model: modelId,
				...(effort ? { thinkingLevel: effort } : {}),
				usage: emptyUsage(),
				stopReason: "pending",
				timestamp: Date.now(),
			};
			onEvent({ type: "turn_start" });
			onEvent({ type: "message_start", message: structuredClone(currentAssistant) });
			return currentAssistant;
		};

		const closeCurrentStep = (stopReason: StopReason) => {
			if (!currentAssistant) return;
			currentAssistant.stopReason = stopReason;
			currentAssistant.durationMs = Math.max(0, Date.now() - currentAssistant.timestamp);
			const snapshot = structuredClone(currentAssistant);
			onEvent({ type: "message_end", message: snapshot });
			const stepResults = pendingResultsForStep.splice(0, pendingResultsForStep.length);
			for (const tr of stepResults) {
				onEvent({ type: "message_start", message: tr });
				onEvent({ type: "message_end", message: tr });
			}
			onEvent({ type: "turn_end", message: snapshot, toolResults: stepResults });
			emittedMessages.push(snapshot, ...stepResults);
			currentAssistant = null;
		};

		let lastSawToolEnd = false;

		mcpBridge?.setCallbacks({
			onToolStart: ({ callId, toolName, args }) => {
				const msg = ensureAssistantStarted();
				const existing = msg.content.find((b): b is ToolCall => b.type === "toolCall" && b.id === callId);
				if (!existing) {
					msg.content.push({
						type: "toolCall",
						id: callId,
						name: toolName,
						arguments: args,
					});
					onEvent({ type: "message_update", message: structuredClone(msg) });
				}
				onEvent({ type: "tool_execution_start", toolCallId: callId, toolName, args });
			},
			onToolUpdate: ({ callId, toolName, args, partialResult }) => {
				onEvent({ type: "tool_execution_update", toolCallId: callId, toolName, args, partialResult });
			},
			onToolEnd: (executed) => {
				allExecutedCalls.push(executed);
				if (currentAssistant) {
					const tc = currentAssistant.content.find(
						(b): b is ToolCall => b.type === "toolCall" && b.id === executed.callId,
					);
					if (tc) {
						tc.arguments = executed.preparedArguments;
					}
				}
				onEvent({
					type: "tool_execution_end",
					toolCallId: executed.callId,
					toolName: executed.toolName,
					result: executed.result,
					isError: executed.isError,
					durationMs: executed.durationMs,
				});
				pendingResultsForStep.push(executed.toolResultMessage);
				lastSawToolEnd = true;
				if (executed.terminate) {
					// If `agy` attempts to keep generating after a terminating pose, cancel the ACP turn cleanly.
					// Give MCP response a tick to flush back over loopback first.
					setTimeout(() => {
						if (!this.closed) this.cancelSession(sessionId);
					}, 25);
				}
			},
		});

		this.updateHandler = (params) => {
			if (String(params.sessionId ?? "") !== sessionId) return;
			const update = (params.update ?? params) as Record<string, unknown>;
			const kind = String(update.sessionUpdate ?? update.type ?? "");

			if (kind === "agent_message_chunk" || kind === "text_delta") {
				if (lastSawToolEnd && currentAssistant) {
					closeCurrentStep("toolUse");
					lastSawToolEnd = false;
				}
				const chunkText = extractChunkText(update);
				if (!chunkText) return;
				const msg = ensureAssistantStarted();
				const last = msg.content.at(-1);
				if (last && last.type === "text") {
					last.text += chunkText;
				} else {
					msg.content.push({ type: "text", text: chunkText } satisfies TextContent);
				}
				onEvent({ type: "message_update", message: structuredClone(msg) });
				return;
			}

			if (kind === "agent_thought_chunk" || kind === "thinking_delta") {
				if (lastSawToolEnd && currentAssistant) {
					closeCurrentStep("toolUse");
					lastSawToolEnd = false;
				}
				const thought = extractChunkText(update);
				if (!thought) return;
				const msg = ensureAssistantStarted();
				const last = msg.content.at(-1);
				if (last && last.type === "thinking") {
					last.thinking += thought;
				} else {
					msg.content.push({ type: "thinking", thinking: thought } satisfies ThinkingContent);
				}
				onEvent({ type: "message_update", message: structuredClone(msg) });
				return;
			}

			if (kind === "usage_update" && currentAssistant) {
				const { usage, contextWindow } = extractUsageFromResult(update);
				if (usage) Object.assign(currentAssistant.usage, usage);
				if (contextWindow) currentAssistant.cliContextWindow = contextWindow;
			}
		};

		const onAbort = () => {
			sawAbort = true;
			this.cancelSession(sessionId);
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		onEvent({ type: "agent_start" });

		try {
			await this.configureModelAndEffort({ sessionId, modelId, effort });
			const acpPrompt = prompt.map((block) => {
				if (block.type === "text") return { type: "text", text: block.text };
				return {
					type: "image",
					data: block.data,
					mimeType: block.mimeType,
				};
			});

			const res = await this.request<Record<string, unknown>>("session/prompt", {
				sessionId,
				prompt: acpPrompt,
			});

			const hadTerminate = allExecutedCalls.some((c) => c.terminate);
			const rawReason = res?.stopReason;
			let finalStop: StopReason = sawAbort
				? "aborted"
				: hadTerminate
					? "toolUse"
					: mapStopReason(rawReason);

			const { usage, contextWindow } = extractUsageFromResult(res);
			if (currentAssistant || usage || pendingResultsForStep.length > 0) {
				const msg = ensureAssistantStarted();
				if (usage) {
					Object.assign(msg.usage, usage);
				}
				if (contextWindow) {
					msg.cliContextWindow = contextWindow;
				}
				if (hadTerminate && finalStop === "aborted" && !sawAbort) {
					finalStop = "toolUse";
				}
				if (msg.usage.totalTokens > 0 || msg.usage.input > 0 || msg.usage.output > 0) {
					onUsage?.(structuredClone(msg.usage));
				}
				closeCurrentStep(finalStop);
			} else if (!sawAbort && emittedMessages.length === 0) {
				// Empty response edge case: still emit a clean assistant turn
				const msg = ensureAssistantStarted();
				msg.durationMs = Math.max(0, Date.now() - startTs);
				closeCurrentStep(finalStop);
			}

			onEvent({ type: "agent_end", messages: emittedMessages });
			return {
				messages: emittedMessages,
				executedCalls: allExecutedCalls,
				aborted: sawAbort,
			};
		} catch (err) {
			const hadTerminate = allExecutedCalls.some((c) => c.terminate);
			if (hadTerminate && !sawAbort) {
				// Cancellation triggered intentionally right after a question pose
				if (currentAssistant) {
					closeCurrentStep("toolUse");
				}
				onEvent({ type: "agent_end", messages: emittedMessages });
				return {
					messages: emittedMessages,
					executedCalls: allExecutedCalls,
					aborted: false,
				};
			}

			const errorText = sawAbort
				? "Request was aborted"
				: err instanceof Error
					? err.message
					: String(err);
			const msg = ensureAssistantStarted();
			msg.errorMessage = errorText;
			closeCurrentStep(sawAbort ? "aborted" : "error");
			onEvent({ type: "agent_end", messages: emittedMessages });
			return {
				messages: emittedMessages,
				executedCalls: allExecutedCalls,
				aborted: sawAbort,
			};
		} finally {
			signal?.removeEventListener("abort", onAbort);
			this.updateHandler = undefined;
			mcpBridge?.setCallbacks(undefined);
			mcpBridge?.drainTurnCalls();
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		try {
			this.child.stdin.end();
		} catch { /* ignore */ }
		this.child.kill("SIGTERM");
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
				resolve();
			}, 1_500);
			this.child.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}

function extractChunkText(update: Record<string, unknown>): string {
	if (typeof update.text === "string") return update.text;
	if (typeof update.delta === "string") return update.delta;
	const content = update.content as Record<string, unknown> | undefined;
	if (content && typeof content === "object" && typeof content.text === "string") {
		return content.text;
	}
	return "";
}

export { normalizeMcpToolName };
export type { ImageContent, JsonObject };
