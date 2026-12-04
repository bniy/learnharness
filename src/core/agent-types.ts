/**
 * LearnHarness-owned agent, message, and tool contracts.
 *
 * Pure, browser-safe TypeScript definitions with zero external LLM SDK
 * dependencies. Replaces all @earendil-works/pi-ai and
 * @earendil-works/pi-agent-core type imports so the frontend, core projections,
 * stores, and plugins remain compatible while the backend executes exclusively
 * through the unmodified Google Antigravity CLI (`agy`).
 */
import type { Static } from "typebox";

// ─── JSON Primitives ──────────────────────────────────────────────────────────

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
export type JsonObject = {
	[key: string]: JsonValue;
};

// ─── Thinking / Effort Levels & Model Metadata ───────────────────────────────

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ModelThinkingLevel = ThinkingLevel;
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;
export type CacheRetention = "none" | "short" | "long";

export type Api = string;
export type ProviderId = string;

export interface ModelCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface Model<TApi extends Api = Api> {
	id: string;
	name: string;
	api: TApi;
	provider: ProviderId;
	baseUrl?: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: ModelCost;
	thinkingLevelMap?: ThinkingLevelMap;
	contextWindow: number | null;
	maxTokens: number | null;
	inputLimits?: {
		images?: {
			resize?: {
				maxWidth?: number;
				maxHeight?: number;
				maxBytes?: number;
				jpegQuality?: number;
			};
		};
	};
}

export function getSupportedThinkingLevels(model: Pick<Model, "reasoning" | "thinkingLevelMap">): ThinkingLevel[] {
	if (!model.reasoning) return ["off"];
	if (!model.thinkingLevelMap) return ["low", "medium", "high"];
	const levels: ThinkingLevel[] = [];
	const order: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	for (const level of order) {
		const mapped = model.thinkingLevelMap[level];
		if (mapped !== undefined && mapped !== null) {
			levels.push(level);
		}
	}
	return levels.length > 0 ? levels : ["low", "medium", "high"];
}

export function clampThinkingLevel(
	requested: ThinkingLevel | undefined,
	supported: readonly ThinkingLevel[],
): ThinkingLevel {
	if (supported.length === 0) return "off";
	if (!requested) return supported.includes("medium") ? "medium" : supported[0]!;
	if (supported.includes(requested)) return requested;
	const scale: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	const targetIdx = scale.indexOf(requested);
	let best = supported[0]!;
	let bestDist = Infinity;
	for (const candidate of supported) {
		const dist = Math.abs(scale.indexOf(candidate) - targetIdx);
		if (dist < bestDist) {
			bestDist = dist;
			best = candidate;
		}
	}
	return best;
}

// ─── Content Blocks & Usage ──────────────────────────────────────────────────

export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string;
	redacted?: boolean;
}

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: JsonObject;
	thoughtSignature?: string;
	namespace?: string;
	argumentsError?: string;
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	imageOutput?: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
		totalFromProvider?: boolean;
	};
}

export interface ToolCallHooks {
	beforeToolCall?: (ctx: {
		assistantMessage: AssistantMessage;
		toolCall: ToolCall;
		args?: unknown;
	}) => Promise<{ block: true; reason: string } | undefined> | { block: true; reason: string } | undefined;
	afterToolCall?: (ctx: {
		assistantMessage: AssistantMessage;
		toolCall: ToolCall;
		result: AgentToolResult<any>;
		isError: boolean;
	}) => Promise<void> | void;
}

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

// ─── Messages ────────────────────────────────────────────────────────────────

export interface SystemMessage {
	role: "system";
	content: string | TextContent[];
	sections?: Record<string, string | null>;
	toolsAdded?: Tool[];
	toolsRemoved?: { name: string }[];
	timestamp: number;
}

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	timestamp: number;
}

export interface AssistantMessage {
	role: "assistant";
	content: (TextContent | ThinkingContent | ToolCall)[];
	api: Api;
	provider: ProviderId;
	model: string;
	responseModel?: string;
	responseId?: string;
	providerThinkingLevel?: string;
	thinkingLevel?: ModelThinkingLevel;
	usage: Usage;
	stopReason: StopReason;
	errorMessage?: string;
	rawStopReason?: string;
	endTurn?: boolean;
	timestamp: number;
	durationMs?: number;
}

export interface ToolResultMessage<TDetails = any> {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[];
	details?: TDetails;
	usage?: Usage;
	isError: boolean;
	timestamp: number;
	durationMs?: number;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

/** Extensible interface for custom app messages (e.g. LhMarkerMessage). */
export interface CustomAgentMessages {}

export type AgentMessage =
	| Message
	| ([keyof CustomAgentMessages] extends [never] ? never : CustomAgentMessages[keyof CustomAgentMessages]);

// ─── Tools ───────────────────────────────────────────────────────────────────

export interface Tool<TParameters extends object = object> {
	name: string;
	description: string;
	parameters: TParameters;
}

export type ToolExecutionMode = "sequential" | "parallel";

export interface AgentToolResult<T = any> {
	content: (TextContent | ImageContent)[];
	details: T;
	structuredContent?: JsonValue;
	usage?: Usage;
	isError?: boolean;
	terminate?: boolean;
}

export type AgentToolUpdateCallback<T = any> = (partialResult: AgentToolResult<T>) => void;

type IsAny<T> = 0 extends 1 & T ? true : false;
export type AgentToolParams<TParameters> = IsAny<TParameters> extends true
	? any
	: TParameters extends import("typebox").TSchema
		? Static<TParameters>
		: unknown;

export interface AgentTool<TParameters extends object = object, TDetails = any> extends Tool<TParameters> {
	label: string;
	prepareArguments?: (args: unknown) => AgentToolParams<TParameters>;
	outputSchema?: object;
	execute: (
		toolCallId: string,
		params: AgentToolParams<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails>,
	) => Promise<AgentToolResult<TDetails>>;
	replay?: "never" | "safe";
	executionMode?: ToolExecutionMode;
}

// ─── Stream Events & Options ─────────────────────────────────────────────────

export type ToolChoice = "auto" | "none";

export interface ThinkingBudgets {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

export interface SimpleStreamOptions {
	signal?: AbortSignal;
	temperature?: number;
	maxTokens?: number;
	cacheRetention?: CacheRetention;
	reasoning?: ThinkingLevel;
	thinkingBudgets?: ThinkingBudgets;
	toolChoice?: ToolChoice;
	timeoutMs?: number;
	maxRetries?: number;
	maxRetryDelayMs?: number;
	metadata?: Record<string, unknown>;
}

export interface Context {
	systemPrompt?: string;
	messages: Message[];
	tools?: Tool[];
}

export type AssistantMessageEvent =
	| { type: "start"; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| { type: "done"; reason: StopReason; message: AssistantMessage }
	| { type: "error"; reason: "error" | "aborted"; error: AssistantMessage };

export type AgentEvent =
	| { type: "agent_start" }
	| { type: "agent_end"; messages: AgentMessage[] }
	| { type: "turn_start" }
	| { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
	| { type: "message_start"; message: AgentMessage }
	| { type: "message_update"; message: AgentMessage; assistantMessageEvent?: AssistantMessageEvent }
	| { type: "message_end"; message: AgentMessage }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
	| { type: "tool_execution_update"; toolCallId: string; toolName: string; args: any; partialResult: any }
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; result: any; isError: boolean; durationMs?: number };
