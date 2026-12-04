import type { AgentEvent, AgentMessage, AgentTool } from "../core/agent-types.ts";
import {
	createPluginQuestionParameters, validatePluginQuestionInput, freezePluginQuestionValue,
	type PluginQuestionTypeDefinition, type PluginQuestionVariant, type PluginQuestionAttempt,
	type PluginQuestionSnapshot, type PluginQuestionInput, type PluginQuestionValidationContext, type PluginQuestionAnswerValidationContext,
	type PluginQuestionGradingContext, type JsonValue,
} from "../core/plugin-questions.ts";
import { newMessageId } from "../core/native-messages.ts";
import { invalidInputResult, questionResult } from "./tool-execute.ts";

/** Heterogeneous host registry: schemas are validated dynamically before these callbacks run. */
export type NativePluginQuestionDefinition = Omit<PluginQuestionTypeDefinition, "validateQuestion" | "validateAnswer" | "gradeAnswer"> & {
	validateQuestion?: (context: PluginQuestionValidationContext<any>) => undefined | string[];
	validateAnswer?: (context: PluginQuestionAnswerValidationContext<any, any>) => undefined | string[];
	gradeAnswer?: (context: PluginQuestionGradingContext<any, any>) => JsonValue | Promise<JsonValue>;
};

/** The accepted, single-invocation contribution snapshot; never reconstruct it. */
export interface NativePluginQuestionContribution {
	pluginId: string;
	definition: NativePluginQuestionDefinition;
	variant: PluginQuestionVariant;
	signal: AbortSignal;
	requireActive(): void;
}

interface Pose {
	questionId: string;
	input: PluginQuestionInput;
	contribution: NativePluginQuestionContribution;
}

/** Per-turn ledger of executed plugin question tools (MCP execution -> message decoration). */
export class PluginQuestionLedger {
	private readonly definitions = new Map<string, NativePluginQuestionContribution>();
	private readonly posesByCallId = new Map<string, Pose>();
	private readonly acknowledgments = new WeakSet<object>();
	private readonly ackCallIds = new Set<string>();
	readonly tools: AgentTool<any>[];

	constructor(
		contributions: readonly NativePluginQuestionContribution[],
		private readonly chatId: string,
		private readonly nodeExists?: (nodeId: string) => boolean,
	) {
		this.tools = contributions.map((contribution) => {
			const { definition, variant } = contribution;
			const spec = definition[variant]!;
			this.definitions.set(spec.toolName, contribution);
			return {
				name: spec.toolName,
				label: definition.label,
				description: spec.description,
				parameters: createPluginQuestionParameters(definition, variant),
				executionMode: "sequential" as const,
				execute: async (toolCallId: string, input: unknown, signal?: AbortSignal) => {
					contribution.requireActive();
					if (signal?.aborted || contribution.signal.aborted) throw new Error("Operation aborted");
					const accepted = validatePluginQuestionInput(definition, { chatId: this.chatId, variant, input });
					if (!accepted.ok) return invalidInputResult(spec.toolName, accepted.problems);
					if (variant === "teach" && (!accepted.value.nodeId || !this.nodeExists?.(accepted.value.nodeId))) {
						return invalidInputResult(spec.toolName, ["nodeId must identify a live node in this session's plan map."]);
					}
					contribution.requireActive();
					this.posesByCallId.set(toolCallId, {
						questionId: crypto.randomUUID(),
						input: accepted.value,
						contribution,
					});
					this.ackCallIds.add(toolCallId);
					const ack = { ...questionResult(), details: {} };
					this.acknowledgments.add(ack.details);
					return ack;
				},
			};
		});
	}

	isAcknowledgment(value: unknown): boolean {
		if (!value || typeof value !== "object") return false;
		const result = value as { isError?: boolean; details?: unknown; role?: string; toolCallId?: string };
		if (result.role === "toolResult" && typeof result.toolCallId === "string" && !result.isError) {
			if (this.ackCallIds.has(result.toolCallId)) return true;
		}
		return !result.isError && !!result.details && typeof result.details === "object" && this.acknowledgments.has(result.details);
	}

	private decorate(mapped: AgentMessage, canonical: boolean): AgentMessage {
		if (mapped.role !== "assistant") return mapped;
		const annotations: Record<string, PluginQuestionAttempt | PluginQuestionSnapshot> = {};
		const id = canonical ? (mapped as AgentMessage & { id?: string }).id ?? newMessageId() : undefined;
		mapped.content.forEach((call, index) => {
			if (call.type !== "toolCall") return;
			const contribution = this.definitions.get(call.name);
			if (!contribution) return;
			const { definition, pluginId, variant } = contribution;
			const attempt: PluginQuestionAttempt = {
				...(definition.gradeAnswer
					? { protocolVersion: 2 as const, requiresGrading: true as const }
					: { protocolVersion: 1 as const }),
				pluginId,
				typeId: definition.id,
				label: definition.label,
				variant,
			};
			const pose = canonical ? this.posesByCallId.get(call.id) : undefined;
			annotations[String(index)] = freezePluginQuestionValue(
				pose
					? {
							...attempt,
							questionId: pose.questionId,
							occurrence: { messageId: id!, contentIndex: index, toolCallId: call.id, toolName: call.name },
							contractVersion: definition.contractVersion,
							input: pose.input,
							questionSchema: definition.questionSchema,
							answerSchema: definition.answerSchema,
							showThinking: definition.showThinking,
							requiresAnswerRefinement: !!definition.validateAnswer,
						}
					: attempt,
			);
		});
		if (!Object.keys(annotations).length) return mapped;
		return { ...mapped, ...(id ? { id } : {}), lhQuestions: Object.freeze(annotations) } as AgentMessage;
	}

	wire(original: AgentEvent, mapped: AgentEvent): AgentEvent | undefined {
		if (original.type === "tool_execution_end" && (this.isAcknowledgment(original.result) || this.ackCallIds.has(original.toolCallId))) {
			return undefined;
		}
		if (original.type === "message_start" || original.type === "message_update" || original.type === "message_end") {
			if (this.isAcknowledgment(original.message)) return undefined;
			const e = mapped as typeof original;
			return { ...e, message: this.decorate(e.message, false) } as AgentEvent;
		}
		if (original.type === "turn_end" && mapped.type === "turn_end") {
			return {
				...mapped,
				message: this.decorate(mapped.message, false),
				toolResults: mapped.toolResults.filter((_, index) => !this.isAcknowledgment(original.toolResults[index])),
			};
		}
		if (original.type === "agent_end" && mapped.type === "agent_end") {
			return {
				...mapped,
				messages: mapped.messages.flatMap((message, index) =>
					this.isAcknowledgment(original.messages[index]) ? [] : [this.decorate(message, false)],
				),
			};
		}
		return mapped;
	}

	settled(original: readonly AgentMessage[], mapped: readonly AgentMessage[]): AgentMessage[] {
		return mapped.flatMap((message, index) =>
			this.isAcknowledgment(original[index]) ? [] : [this.decorate(message, true)],
		);
	}
}
