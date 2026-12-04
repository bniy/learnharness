/**
 * Shared headless `agy -p` sub-agent runner for background workers and
 * knowledge-graph extraction/auditing.
 */
import type {
	AgentMessage,
	AgentTool,
	Api,
	AssistantMessage,
	ImageContent,
	Model,
	ThinkingLevel,
	ToolResultMessage,
	Usage,
} from "../../core/agent-types.ts";
import type { ModelRole } from "../../../config.ts";
import { runAgyHeadless, type AgyCustomRoleId, type AgyEngineSpec } from "../agy/index.ts";

export interface SubagentEngine {
	binaryPath: string;
	model: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	spawnProcess?: AgyEngineSpec["spawnProcess"];
}

export interface SubagentRunOptions {
	role: ModelRole;
	engine: SubagentEngine | undefined;
	systemPrompt: string;
	prompt: string;
	images?: readonly ImageContent[];
	builtinTools?: readonly string[];
	maxTurns?: number;
	abortSignal?: AbortSignal;
	chatId?: string;
	onUsage?: (usage: Usage) => void;
	onToolStart?: (toolName: string, args: unknown) => void;
	onAssistantMessage?: (message: AssistantMessage, step: number) => void;
	shouldStop?: (message: AssistantMessage, toolResults: ToolResultMessage[]) => boolean;
}

export interface SubagentRunResult {
	text: string;
	messages: AgentMessage[];
	usage: Usage;
}

function roleIdFor(role: ModelRole): AgyCustomRoleId {
	switch (role) {
		case "researcher":
			return "learnharness-researcher";
		case "demoBuilder":
			return "learnharness-demo-builder";
		case "visualMaker":
			return "learnharness-visual-maker";
		case "pdfReader":
			return "learnharness-pdf-reader";
		case "extractor":
			return "learnharness-extractor";
		case "auditor":
			return "learnharness-auditor";
		case "sideQuestion":
			return "learnharness-side-chat";
		case "prober":
			return "learnharness-prober";
		default:
			return "learnharness-teacher";
	}
}

export async function runSubagent(
	tools: readonly AgentTool<any>[],
	opts: SubagentRunOptions,
): Promise<SubagentRunResult> {
	if (!opts.engine) {
		throw new Error(`No Antigravity CLI engine configured for role "${opts.role}".`);
	}
	const result = await runAgyHeadless({
		roleId: roleIdFor(opts.role),
		description: `LearnHarness ${opts.role} background worker`,
		systemPrompt: opts.systemPrompt,
		prompt: opts.prompt,
		images: opts.images,
		engine: {
			binaryPath: opts.engine.binaryPath,
			provider: opts.engine.model.provider,
			modelId: opts.engine.model.id,
			thinkingLevel: opts.engine.thinkingLevel,
			spawnProcess: opts.engine.spawnProcess,
		},
		tools,
		builtinTools: opts.builtinTools ?? [],
		maxTurns: opts.maxTurns,
		signal: opts.abortSignal,
		onStep: (info) => {
			if (info.usage.totalTokens > 0 || info.usage.input > 0 || info.usage.output > 0) {
				opts.onUsage?.(info.usage);
			}
			for (const name of info.toolNames) {
				opts.onToolStart?.(name, {});
			}
			opts.onAssistantMessage?.(info.assistantMessage, info.step);
		},
		shouldStopOnTool: opts.shouldStop
			? (executed) => {
					const stubAssistant: AssistantMessage = {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: executed.callId,
								name: executed.toolName,
								arguments: executed.preparedArguments,
							},
						],
						api: opts.engine!.model.api,
						provider: opts.engine!.model.provider,
						model: opts.engine!.model.id,
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
					return opts.shouldStop!(stubAssistant, [executed.toolResultMessage as ToolResultMessage]);
				}
			: undefined,
	});

	return {
		text: result.text,
		messages: result.messages,
		usage: result.usage,
	};
}
