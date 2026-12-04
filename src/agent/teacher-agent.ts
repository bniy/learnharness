import type { AgentTool, Model, Usage } from "../core/agent-types.ts";
import { invalidInputResult, questionResult } from "./tool-execute.ts";
import { effectivePromptSegments } from "./prompt-segments.ts";
import {
	askUserQuestionTool,
	createProberTools,
	createTeacherTools,
	type ProberToolContext,
	type TeacherToolContext,
} from "./tools.ts";
import { practiceTools, createPracticeGate, type PracticeGate, type PracticeToolContext } from "./tools/practice.ts";
import { pluginProblemTools, type NativePluginProblemContribution } from "./plugin-problem-tools.ts";
import { healToolRecord, withArgumentHeal } from "./tools/heal.ts";
import { sendToUserApplies, sendToUserTool } from "./tools/send-to-user.ts";
import { createReadTool, readTool } from "./tools/read.ts";
import { quizInputObject, quizInputProblems } from "../core/question-core.ts";
import { QUESTION_TOOLS, TOGGLEABLE_TOOLS, type EnabledTools } from "../core/pending.ts";
import type { PluginToolContext } from "../core/plugins.ts";
import { PluginQuestionLedger, type NativePluginQuestionContribution } from "./plugin-question-tools.ts";

/** Which agent's prompt directory to compose. */
export type AgentKind = "prober" | "teacher" | "practice";

/** Reserve conversation builtins even when role/mechanics/settings gates hide them. */
export const CONVERSATION_TOOL_NAMES = Object.freeze([
	...QUESTION_TOOLS, ...TOGGLEABLE_TOOLS, "probe_done", "read", "ls", "find", "grep",
	"plan_init", "list_sessions", "list_propositions", "problem", "conclude", sendToUserTool.name,
] as const);

/** Compose the system prompt for a role (honoring enabled prompt segment overrides). */
export function composeInstructions(kind: AgentKind, switches?: Record<string, boolean>): string {
	const segments = effectivePromptSegments(kind, switches ?? {});
	return segments
		.map((s) => (s.enabled ? s.overrideText! : s.sourceText))
		.map((t) => t.trim())
		.filter(Boolean)
		.join("\n\n---\n\n");
}

const composedInstructions: Record<AgentKind, string> = {
	prober: composeInstructions("prober"),
	teacher: composeInstructions("teacher"),
	practice: composeInstructions("practice"),
};

export type StepUsageCollector = (usage: Usage) => void;

export interface RoleCompositionOptions {
	model: Model<any>;
	chatId?: string;
	tools?: Record<string, AgentTool<any>>;
	pluginContributions?: (context: PluginToolContext, reservedToolNames: readonly string[]) => {
		instructions: readonly string[];
		tools: readonly AgentTool<any>[];
		questionTypes?: readonly NativePluginQuestionContribution[];
		problemTypes?: readonly NativePluginProblemContribution[];
	};
	toolToggles?: EnabledTools;
	promptSwitches?: Record<string, boolean>;
}

export interface ComposedRoleRuntime {
	kind: AgentKind;
	systemPrompt: string;
	tools: AgentTool<any>[];
	questionLedger?: PluginQuestionLedger;
}

const AGY_STATELESS_QUESTION_NOTICE =
	"## Waiting for the learner\n\n" +
	"When you call a question tool (`quiz`, `ask_user_question`, `explain`, or a plugin question tool) or `problem` and it succeeds, " +
	"STOP IMMEDIATELY after the tool returns — do not call any more tools or write follow-up text after it. " +
	"The learner's answer will arrive in the next message.";

function buildComposedRole(
	kind: AgentKind,
	opts: RoleCompositionOptions,
	rawTools: AgentTool<any>[],
	nodeExists?: (nodeId: string) => boolean,
	practice?: { gate: PracticeGate; graphNodes: PracticeToolContext["graphNodes"] },
): ComposedRoleRuntime {
	const composedPrompt = opts.promptSwitches
		? composeInstructions(kind, opts.promptSwitches)
		: composedInstructions[kind]!;
	const builtinPrompt = `${composedPrompt}\n\n---\n\n${AGY_STATELESS_QUESTION_NOTICE}`;

	const builtinTools = [
		...rawTools.map((tool) =>
			tool.name === "read" && tool.execute === readTool.execute
				? { ...tool, execute: createReadTool(opts.model).execute as AgentTool<any>["execute"] }
				: tool,
		),
		...(sendToUserApplies(kind, opts.model, opts.tools !== undefined)
			? [withArgumentHeal(sendToUserTool)]
			: []),
	];

	const contributions =
		opts.tools === undefined && opts.chatId && opts.pluginContributions
			? opts.pluginContributions(
					{ chatId: opts.chatId, agent: kind },
					[...CONVERSATION_TOOL_NAMES, ...builtinTools.map((t) => t.name)],
				)
			: undefined;

	const questionLedger =
		contributions?.questionTypes?.length && opts.chatId
			? new PluginQuestionLedger(contributions.questionTypes, opts.chatId, nodeExists)
			: undefined;

	const problemTools =
		kind === "practice" && practice && opts.chatId
			? pluginProblemTools(contributions?.problemTypes ?? [], opts.chatId, practice.gate, practice.graphNodes)
			: [];

	const systemPrompt = contributions?.instructions.length
		? [builtinPrompt, ...contributions.instructions].join("\n\n---\n\n")
		: builtinPrompt;

	const tools = contributions
		? [...builtinTools, ...contributions.tools, ...(questionLedger?.tools ?? []), ...problemTools]
		: builtinTools;

	return { kind, systemPrompt, tools, questionLedger };
}

export function composeProberRole(ctx: ProberToolContext, opts: RoleCompositionOptions): ComposedRoleRuntime {
	const tools = opts.tools ? Object.values(opts.tools) : Object.values(createProberTools(ctx, opts.toolToggles));
	return buildComposedRole("prober", opts, tools);
}

export function composeTeacherRole(ctx: TeacherToolContext | undefined, opts: RoleCompositionOptions): ComposedRoleRuntime {
	const tools = opts.tools ?? (ctx ? createTeacherTools(ctx, opts.toolToggles) : bareQuestionTools());
	return buildComposedRole(
		"teacher",
		opts,
		Object.values(tools),
		ctx ? (nodeId) => ctx.chatStore.getChat(ctx.chatId)?.tree?.nodes.some((n) => n.id === nodeId) ?? false : undefined,
	);
}

export function composePracticeRole(ctx: PracticeToolContext, opts: RoleCompositionOptions): ComposedRoleRuntime {
	if (opts.tools !== undefined) {
		return buildComposedRole("practice", opts, Object.values(opts.tools));
	}
	const gate = createPracticeGate(ctx);
	return buildComposedRole("practice", opts, Object.values(practiceTools(ctx, gate)), undefined, {
		gate,
		graphNodes: ctx.graphNodes,
	});
}

export function bareQuestionTools(): Record<string, AgentTool<any>> {
	const quiz: AgentTool<typeof quizInputObject> = {
		name: "quiz",
		label: "quiz",
		description: "Ask the learner a graded question.",
		parameters: quizInputObject,
		executionMode: "sequential",
		execute: async (_toolCallId, input) => {
			const problems = quizInputProblems(input);
			if (problems.length > 0) return invalidInputResult("quiz", problems);
			return questionResult();
		},
	};
	return healToolRecord({
		quiz,
		ask_user_question: askUserQuestionTool,
	});
}

