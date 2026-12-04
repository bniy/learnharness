import type { AgentMessage, Api, Model, ThinkingLevel, Usage } from "../core/agent-types.ts";
import { AGY_API, AGY_PROVIDER, isAgyReady } from "../core/contracts/agy.ts";
import {
	composePracticeRole,
	composeProberRole,
	composeTeacherRole,
	type AgentKind,
	type ComposedRoleRuntime,
	type RoleCompositionOptions,
} from "../agent/teacher-agent.ts";
import {
	AcpSessionMissingError,
	acquireAcpSession,
	evictAcpEntry,
	type AcpPromptBlock,
	type AgyCustomRoleId,
} from "../agent/agy/index.ts";
import { createJobRunner } from "../agent/subagents/runner.ts";
import { createExtractionPipeline } from "../agent/subagents/extraction.ts";
import type { ModelRole } from "../../config.ts";
import {
	deliverJobResult,
	noteSteersDurable,
	reconcileUserSteers,
	registerLiveAgent,
	setJobRespawn,
	setTurnRunner,
	settleSteers,
	unregisterLiveAgent,
	type LiveTurnHandle,
} from "./jobs.ts";
import { runPiTurn } from "./pi/ui-stream.ts";
import { setFileAccessPolicy } from "../agent/tools/file-access.ts";
import { fileAccessPolicy } from "./file-access.ts";
import { collectToolCallIds } from "./pi/call-ids.ts";
import { providerEventNote } from "../agent/provider-events.ts";
import { effectiveSettings, stores } from "./stores.ts";
import { getAgyCatalogModels, getAgyStatus } from "./agy.ts";
import { getPluginAgentContributions, getPluginHost } from "./plugins.ts";
import { preparePluginQuestionSubmission, reconcilePluginQuestionCompatibility, type QuestionTypeResolver } from "./plugin-questions.ts";
import { prepareSubmissionImages, prepareSubmissionImageChannels, prepareProblemSubmissionImageChannels } from "./submission-images.ts";
import { preparePluginProblemSubmission, requirePluginProblemTarget, type ProblemTypeResolver } from "./plugin-problems.ts";
import {
	extractionEnabled,
	graphToolsEnabled,
	resolveConversationSpec,
	resolveRoleSpec,
} from "../core/settings-resolution.ts";
import {
	modelsNotConfigured,
	providerKeyMissing as providerKeyMissingEnvelope,
} from "../core/settings.ts";
import { beginTurn, endTurn, isTurnRunning } from "./turn-liveness.ts";
import { claimPreparingTurn, type TurnPreparation } from "./turn-preparation.ts";
import { applyParkedDismissal } from "./dismissal-park.ts";
import { sideConversationEntries } from "../core/side-chat.ts";
import { sideChats, type SideChatService } from "./side-chat.ts";
import { registerTurn, rememberTurnFailure, settledTurnResponse, unregisterTurn } from "./turn-runs.ts";
import { persistTurn, triggerExtraction, TurnPersistenceError } from "./turn-service.ts";
import {
	asAgentMessages,
	hasProbeDone,
	hasUnresolvedQuestion,
	pendingPluginQuestionOf,
	toLlmMessages,
	type LhMessage,
} from "../core/native-messages.ts";
import { samePluginQuestionOccurrence } from "../core/plugin-questions.ts";
import { emit } from "../core/events.ts";
import {
	ChatInputError,
	assertPluginQuestionInputAllowed,
	assertNativeSubmissionTarget,
	inputAppends,
	parseChatInput,
	questionRecoveryAppends,
	retryDrops,
	type TurnInput,
} from "../core/input-events.ts";
import { steerDelivered, type CallUsage, type ChatRecord } from "../core/contracts.ts";
import { clampThinkingLevel, getSupportedThinkingLevels } from "../core/agent-types.ts";

export interface AgyRoleEngineSpec {
	binaryPath: string;
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
}

const LEGACY_SESSION_READ_ONLY =
	"This session was created with an earlier backend and is read-only. Start a new session to continue with Antigravity CLI.";

function settlementErrorText(error: unknown): string {
	return error instanceof TurnPersistenceError ? error.message : "An error occurred.";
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

export function resolveAgyEngine(role: ModelRole): AgyRoleEngineSpec | undefined {
	const spec = resolveRoleSpec(role, stores.settingsStore.readSettings());
	if (!spec) return undefined;
	const status = getAgyStatus();
	if (!isAgyReady(status) || !status.binaryPath) return undefined;
	const model = modelForId(spec.id);
	return {
		binaryPath: status.binaryPath,
		model,
		thinkingLevel: clampThinkingLevel(spec.thinkingLevel, getSupportedThinkingLevels(model)),
	};
}

function agyUnavailableEnvelope(tier: "strong" | "cheap" | "vision") {
	const status = getAgyStatus();
	if (isAgyReady(status) && status.binaryPath) return null;
	return providerKeyMissingEnvelope(AGY_PROVIDER, [tier]);
}

const jobRunner = createJobRunner({
	chatStore: stores.chatStore,
	jobStore: stores.jobStore,
	deliver: deliverJobResult,
	engineFor: (role) => resolveAgyEngine(role),
	providerKeyMissing: (_provider, tier) => agyUnavailableEnvelope(tier),
});

export const extraction = createExtractionPipeline({
	...stores,
	engineFor: (role) => resolveAgyEngine(role),
	providerKeyMissing: (_provider, tier) => agyUnavailableEnvelope(tier),
});

setTurnRunner(async (chatId, input) => {
	const res = await handleChatInput(chatId, input);
	await res.arrayBuffer().catch(() => undefined);
	return res.status;
});

setJobRespawn((jobId) => void jobRunner.runJob(jobId));
setFileAccessPolicy(fileAccessPolicy);

function roleIdFor(kind: AgentKind): AgyCustomRoleId {
	if (kind === "prober") return "learnharness-prober";
	if (kind === "practice") return "learnharness-practice";
	return "learnharness-teacher";
}

function roleDescriptionFor(kind: AgentKind): string {
	if (kind === "prober") return "LearnHarness diagnostic prober";
	if (kind === "practice") return "LearnHarness active practice coach";
	return "LearnHarness adaptive teacher";
}

/** Convert newly appended LearnHarness messages into ACP prompt blocks. */
function messagesToAcpPrompt(messages: readonly LhMessage[]): AcpPromptBlock[] {
	const llm = toLlmMessages(asAgentMessages(messages));
	const blocks: AcpPromptBlock[] = [];
	for (const msg of llm) {
		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				if (msg.content.trim()) blocks.push({ type: "text", text: msg.content });
			} else if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (part.type === "text" && part.text.trim()) {
						blocks.push({ type: "text", text: part.text });
					} else if (part.type === "image") {
						blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
					}
				}
			}
		} else if (msg.role === "toolResult") {
			const textParts = msg.content
				.filter((p): p is { type: "text"; text: string } => p.type === "text")
				.map((p) => p.text)
				.join("\n");
			const header = `[Learner answer for ${msg.toolName} (${msg.toolCallId})]`;
			blocks.push({ type: "text", text: textParts ? `${header}\n${textParts}` : header });
			for (const p of msg.content) {
				if (p.type === "image") {
					blocks.push({ type: "image", data: p.data, mimeType: p.mimeType });
				}
			}
		}
	}
	return blocks;
}

/** Extract the probe_done assessment and initial topic to seed a fresh Teacher ACP session. */
function buildTeacherHandoffSeed(record: ChatRecord): AcpPromptBlock[] {
	const sections: string[] = [];
	const firstUser = record.messages.find((m) => m.role === "user");
	if (firstUser && "content" in firstUser) {
		const text =
			typeof firstUser.content === "string"
				? firstUser.content
				: Array.isArray(firstUser.content)
					? firstUser.content
							.filter((c): c is { type: "text"; text: string } => c.type === "text")
							.map((c) => c.text)
							.join("\n")
					: "";
		if (text.trim()) sections.push(`## Learner's original request\n${text.trim()}`);
	}

	const graphContext = record.messages.find(
		(m) => m.role === "custom" && m.customType === "graph-context",
	);
	if (graphContext && "content" in graphContext && typeof graphContext.content === "string" && graphContext.content.trim()) {
		sections.push(`## Selected knowledge-map context\n${graphContext.content.trim()}`);
	}

	for (let i = record.messages.length - 1; i >= 0; i--) {
		const m = record.messages[i];
		if (!m || m.role !== "assistant" || !Array.isArray(m.content)) continue;
		const call = m.content.find((b) => b.type === "toolCall" && b.name === "probe_done");
		if (call && call.type === "toolCall") {
			sections.push(`## Diagnostic probe summary (from probe_done)\n${JSON.stringify(call.arguments, null, 2)}`);
			break;
		}
	}

	const seed = sections.join("\n\n");
	return seed ? [{ type: "text", text: seed }] : [];
}

export type CustomTurnRunner = (opts: {
	chatId: string;
	kind: AgentKind;
	composed: ComposedRoleRuntime;
	prompt: AcpPromptBlock[];
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
	emit: (event: import("../core/agent-types.ts").AgentEvent) => void;
	onUsage: (usage: Usage) => void;
	signal: AbortSignal;
}) => Promise<{ newMessages: AgentMessage[]; aborted?: boolean }>;

/** The route-facing entry: parse {chatId, input} and run one turn. */
export async function handleChatRequest(
	req: Request,
	customRunner?: CustomTurnRunner,
	sideContext: Pick<SideChatService, "snapshot"> = sideChats,
): Promise<Response> {
	let body: { chatId?: unknown; input?: unknown };
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}
	const chatId = typeof body.chatId === "string" ? body.chatId : "";
	if (!chatId) return Response.json({ error: "Unknown chat" }, { status: 404 });
	let input: TurnInput;
	try {
		input = parseChatInput(body.input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400 });
		}
		throw err;
	}
	return handleChatInput(chatId, input, customRunner, sideContext);
}

/**
 * The turn composition: one input event → native record appends → one
 * `agy acp` turn as a background object.
 */
export async function handleChatInput(
	chatId: string,
	input: TurnInput,
	customRunner?: CustomTurnRunner,
	sideContext: Pick<SideChatService, "snapshot"> = sideChats,
): Promise<Response> {
	await reconcilePluginQuestionCompatibility(stores.chatStore, chatId);
	const initialRecord = stores.chatStore.getChat(chatId);
	if (!initialRecord) {
		return Response.json({ error: "Unknown chat" }, { status: 404 });
	}
	let record = initialRecord;

	// Read-only guard: refuse legacy Pi chats or sessions whose ACP state was evicted.
	if (record.readOnlyReason) {
		return Response.json(
			{ error: record.readOnlyReason, code: "session_read_only" },
			{ status: 409 },
		);
	}
	const hasConversationHistory = record.messages.some(
		(m) => m.role === "user" || m.role === "assistant",
	);
	if (!customRunner && hasConversationHistory && !record.acpSessionId) {
		stores.chatStore.saveAcpState?.(chatId, { readOnlyReason: LEGACY_SESSION_READ_ONLY });
		emit("record-changed", { chatId });
		return Response.json(
			{ error: LEGACY_SESSION_READ_ONLY, code: "session_read_only" },
			{ status: 409 },
		);
	}

	const capturedSession = { createdAt: record.createdAt, kind: record.kind };
	const freshSubmission =
		input.type === "text" ||
		input.type === "thinking" ||
		input.type === "answer" ||
		input.type === "plugin-question-answer" ||
		input.type === "plugin-problem-submission";

	try {
		assertPluginQuestionInputAllowed(record.messages, input);
		if (input.type !== "steers") assertNativeSubmissionTarget(record.messages, input);
		if (input.type === "plugin-problem-submission") requirePluginProblemTarget(record, input);
		if (input.type === "plugin-question-answer") {
			const pending = pendingPluginQuestionOf(record.messages);
			if (!pending || pending.questionId !== input.questionId || !samePluginQuestionOccurrence(pending.occurrence, input.occurrence)) {
				throw new ChatInputError("This question is no longer pending. Sync the saved session before trying again.");
			}
		}
	} catch (err) {
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}

	if ((input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") && isTurnRunning(chatId)) {
		return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
	}

	let questionResolver: QuestionTypeResolver | undefined;
	let problemResolver: ProblemTypeResolver | undefined;
	if (input.type === "plugin-problem-submission") {
		try {
			const host = await getPluginHost();
			problemResolver = (pluginId, typeId, version) => host.resolveProblemType(pluginId, typeId, version);
		} catch {
			return Response.json({ error: "Problem unavailable" }, { status: 400 });
		}
	}
	if (input.type === "plugin-question-answer") {
		try {
			const host = await getPluginHost();
			questionResolver = (pluginId, typeId, version) => host.resolveQuestionType(pluginId, typeId, version);
		} catch {
			return Response.json({ error: "Question unavailable" }, { status: 400 });
		}
	}

	if (input.type === "retry") {
		try {
			retryDrops(record.messages);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}
	if (input.type === "retry-question") {
		try {
			questionRecoveryAppends(record.messages, input);
		} catch (err) {
			if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
			throw err;
		}
	}

	const effective = effectiveSettings();
	const conversation = resolveConversationSpec(record.settings, effective.models.strong);
	if (!conversation) {
		const envelope = modelsNotConfigured(["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	const agyStatus = getAgyStatus();
	if (!customRunner && (!isAgyReady(agyStatus) || !agyStatus.binaryPath)) {
		const envelope = providerKeyMissingEnvelope(AGY_PROVIDER, ["strong"]);
		console.info(`[chat ${chatId}] turn refused — ${JSON.stringify(envelope)}`);
		return Response.json(envelope, { status: 503 });
	}

	const model = modelForId(conversation.id);
	const thinkingLevel = clampThinkingLevel(conversation.thinkingLevel, getSupportedThinkingLevels(model));

	try {
		switch (input.type) {
			case "text":
			case "thinking":
				input = { ...input, images: await prepareSubmissionImages(input.images, { model }) };
				break;
			case "answer":
				input = { ...input, answer: { ...input.answer, images: await prepareSubmissionImageChannels(input.answer.images, { model }) } };
				break;
			case "plugin-problem-submission":
				input = { ...input, images: await prepareProblemSubmissionImageChannels(input.images, { model }) };
				break;
			case "plugin-question-answer":
				input = { ...input, images: await prepareSubmissionImageChannels(input.images, { model }) };
				break;
		}
	} catch (err) {
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		throw err;
	}

	let pluginContributions: RoleCompositionOptions["pluginContributions"];
	if (!customRunner) {
		try {
			pluginContributions = await getPluginAgentContributions();
		} catch (error) {
			console.error("[plugins] Agent contributions unavailable:", error);
		}
	}

	const freshRecord = stores.chatStore.getChat(chatId);
	if (!freshRecord) return Response.json({ error: "Unknown chat" }, { status: 404 });
	record = freshRecord;

	const staleSubmission = () =>
		Response.json(
			{ code: "submission-stale", error: "The submission target or selected model changed. Your input has been kept." },
			{ status: 412 },
		);

	if (freshSubmission && (record.createdAt !== capturedSession.createdAt || record.kind !== capturedSession.kind)) {
		return staleSubmission();
	}

	let preparation: TurnPreparation | undefined;
	let turnClaimed = false;
	let handedOff = false;
	let inputSaved = false;
	const releaseOwnership = () => {
		if (preparation) preparation.finish();
		else {
			endTurn(chatId);
			unregisterTurn(chatId);
		}
	};

	try {
		let appends: LhMessage[];
		try {
			assertPluginQuestionInputAllowed(record.messages, input);
			if ((input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") && isTurnRunning(chatId)) {
				return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
			}
			if (input.type === "plugin-question-answer" || input.type === "plugin-problem-submission") {
				const questionSubmission =
					input.type === "plugin-question-answer"
						? preparePluginQuestionSubmission({ id: chatId, messages: record.messages }, input, questionResolver!)
						: undefined;
				const problemSubmission =
					input.type === "plugin-problem-submission"
						? preparePluginProblemSubmission(record, input, problemResolver!)
						: undefined;
				const submission = questionSubmission ?? problemSubmission!;
				const work = questionSubmission?.grade ?? problemSubmission?.process;
				if (work) {
					const claim = claimPreparingTurn(chatId);
					if (!claim) return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
					preparation = claim;
					turnClaimed = true;
					const outcome = await work(preparation.signal);
					const current = stores.chatStore.getChat(chatId);
					if (!current || !preparation.isCurrent()) return staleSubmission();
					record = current;
					preparation.signal.throwIfAborted();
					appends = submission.finish({ id: chatId, kind: record.kind, messages: record.messages }, outcome);
				} else {
					appends = submission.finish({ id: chatId, kind: record.kind, messages: record.messages });
				}
			} else {
				appends =
					input.type === "steers"
						? input.steers.filter((s) => !steerDelivered(record.messages, s.id))
						: inputAppends(record, input);
			}
		} catch (err) {
			if (err instanceof ChatInputError) {
				return Response.json({ error: err.message }, { status: 400 });
			}
			throw err;
		}

		// Parallel-question gate: defer wake until every sibling question in the batch is answered.
		if ((input.type === "answer" || input.type === "plugin-question-answer") && hasUnresolvedQuestion([...record.messages, ...appends])) {
			const merged = [...record.messages, ...appends];
			try {
				stores.chatStore.saveMessages(chatId, merged);
				inputSaved = true;
			} catch (err) {
				console.error(`[chat ${chatId}] write-ahead persist failed:`, err);
				return new Response("Your input could not be saved. Please try again.", { status: 500 });
			}
			emit("record-changed", { chatId });
			return settledTurnResponse();
		}

		if (!preparation && !beginTurn(chatId)) {
			console.info(`[chat ${chatId}] turn already in flight — request rejected`);
			return Response.json({ error: "A turn is already running for this session" }, { status: 409 });
		}
		turnClaimed = true;

		const sideSnapshots = sideContext.snapshot(chatId);
		const afterInput = [...record.messages, ...appends];
		const sideQuestions = hasUnresolvedQuestion(afterInput)
			? []
			: sideConversationEntries({ messages: record.messages, sideChats: sideSnapshots }, afterInput);
		const turnAppends =
			input.type === "answer" || input.type === "retry-question" || input.type === "plugin-question-answer"
				? [...appends, ...sideQuestions]
				: [...sideQuestions, ...appends];
		const merged = [...record.messages, ...turnAppends];

		try {
			stores.chatStore.saveMessages(chatId, merged);
			inputSaved = true;
		} catch (err) {
			console.error(`[chat ${chatId}] write-ahead persist failed:`, err);
			return new Response("Your input could not be saved. Please try again.", { status: 500 });
		}
		try {
			noteSteersDurable(chatId, merged);
		} catch (err) {
			console.error(`[chat ${chatId}] input visibility bookkeeping failed:`, err);
		}

		const turnUsageId = crypto.randomUUID();
		const steps: CallUsage[] = [];
		const collectUsage = (usage: Usage) => {
			steps.push({
				inputTokens: usage.input,
				outputTokens: usage.output,
				cacheReadTokens: usage.cacheRead,
				cacheWriteTokens: usage.cacheWrite,
				cacheWrite1hTokens: usage.cacheWrite1h ?? 0,
				reasoningTokens: usage.reasoning ?? 0,
			});
		};

		const teaching = hasProbeDone(merged);
		const kind: AgentKind = record.kind === "practice" ? "practice" : teaching ? "teacher" : "prober";
		const modelId = `${model.provider}:${model.id}`;

		const roleOpts: RoleCompositionOptions = {
			model,
			chatId,
			pluginContributions,
			toolToggles: effective.agent.tools,
			promptSwitches: effective.agent.prompts,
		};

		const composed: ComposedRoleRuntime =
			kind === "practice"
				? composePracticeRole(
						{
							chatId,
							chatStore: stores.chatStore,
							graphNodes: () => stores.graphStore.readNodes(),
							jobs: {
								chatId,
								jobStore: stores.jobStore,
								spawn: (job, jobInput) => void jobRunner.runJob(job.id, jobInput),
							},
							...(graphToolsEnabled(effective) ? { graph: { chatStore: stores.chatStore, graphStore: stores.graphStore } } : {}),
						},
						roleOpts,
					)
				: kind === "teacher"
					? composeTeacherRole(
							{
								chatId,
								chatStore: stores.chatStore,
								jobStore: stores.jobStore,
								spawn: (job, jobInput) => void jobRunner.runJob(job.id, jobInput),
							},
							roleOpts,
						)
					: composeProberRole(
							{
								chatId,
								chatStore: stores.chatStore,
								deliver: (steer) => void deliverJobResult(steer),
								jobStore: stores.jobStore,
								spawn: (job, jobInput) => void jobRunner.runJob(job.id, jobInput),
								...(graphToolsEnabled(effective) ? { graphStore: stores.graphStore } : {}),
							},
							roleOpts,
						);

		// Determine if this turn is the Prober -> Teacher handoff.
		const isProbeHandoff = kind === "teacher" && record.acpAgent === "prober";
		const isFirstTurnOfSession = !record.acpSessionId;

		// Build the ACP prompt blocks for this turn.
		const promptBlocks: AcpPromptBlock[] = [];
		if (isProbeHandoff) {
			promptBlocks.push(...buildTeacherHandoffSeed(record));
		} else if (isFirstTurnOfSession) {
			// Include initial graph-context marker if present at messages[0].
			const initialGraphCtx = record.messages.filter(
				(m) => m.role === "custom" && m.customType === "graph-context",
			);
			if (initialGraphCtx.length > 0) {
				promptBlocks.push(...messagesToAcpPrompt(initialGraphCtx));
			}
		}
		promptBlocks.push(...messagesToAcpPrompt(turnAppends));
		if (promptBlocks.length === 0) {
			promptBlocks.push({
				type: "text",
				text: input.type === "retry" ? "Please retry your previous response." : "Please continue.",
			});
		}

		const parkedSteers: LhMessage[] = [];
		const liveHandle: LiveTurnHandle = {
			model,
			steer: (msg) => {
				parkedSteers.push(msg);
			},
		};

		try {
			registerLiveAgent(
				chatId,
				liveHandle,
				input.type !== "steers" && input.type !== "continue",
				input.type === "steers" ? new Set(appends.map((m) => m.id)) : undefined,
			);
			providerEventNote(chatId, "turn", `agy acp run start (role: ${kind}, base: ${merged.length} messages)`);

			const handle = runPiTurn({
				baseMessages: asAgentMessages(merged),
				questionLedger: composed.questionLedger,
				...(process.env.LH_UPDATE_FLUSH_MS ? { updateFlushMs: Number(process.env.LH_UPDATE_FLUSH_MS) } : {}),
				usedToolCallIds: new Set(collectToolCallIds(merged)),
				run: async ({ emit: emitEvent, signal }) => {
					if (customRunner) {
						return customRunner({
							chatId,
							kind,
							composed,
							prompt: promptBlocks,
							model,
							thinkingLevel,
							emit: emitEvent,
							onUsage: collectUsage,
							signal,
						});
					}

					const roleId = roleIdFor(kind);
					if (isProbeHandoff) {
						await evictAcpEntry(`chat:${chatId}:learnharness-prober`);
					}

					const existingSessionId = isProbeHandoff ? undefined : record.acpSessionId;
					let acquired;
					try {
						acquired = await acquireAcpSession({
							poolKey: `chat:${chatId}:${roleId}`,
							binaryPath: agyStatus.binaryPath!,
							roleId,
							description: roleDescriptionFor(kind),
							instructions: composed.systemPrompt,
							tools: composed.tools,
							builtinTools: [],
							existingSessionId,
						});
					} catch (err) {
						if (err instanceof AcpSessionMissingError) {
							const reason =
								"This Antigravity CLI session is no longer available on this host and is now read-only. Start a new session to continue.";
							stores.chatStore.saveAcpState?.(chatId, { readOnlyReason: reason });
							emit("record-changed", { chatId });
							throw new Error(reason);
						}
						throw err;
					}

					const { entry, release } = acquired;
					try {
						if (entry.sessionId !== record.acpSessionId || record.acpAgent !== kind) {
							stores.chatStore.saveAcpState?.(chatId, {
								acpSessionId: entry.sessionId,
								acpAgent: kind,
							});
						}
						const turnResult = await entry.client.runPromptTurn({
							sessionId: entry.sessionId,
							prompt: promptBlocks,
							modelId: model.id,
							effort: thinkingLevel,
							mcpBridge: entry.mcpBridge,
							onEvent: emitEvent,
							onUsage: collectUsage,
							signal,
						});
						return {
							newMessages: turnResult.messages,
							aborted: turnResult.aborted,
						};
					} finally {
						release();
					}
				},
				onError: (error) => {
					console.error(`[chat ${chatId}] turn error:`, error);
					return error instanceof Error ? error.message : "An error occurred.";
				},
				onSettleError: settlementErrorText,
				onSettleFailure: (error, reportedErrorText) => {
					if (preparation && !preparation.isCurrent()) return;
					rememberTurnFailure(chatId, reportedErrorText ?? settlementErrorText(error));
					try {
						applyParkedDismissal(stores.chatStore, chatId);
					} catch (dismissalError) {
						console.error(`[chat ${chatId}] parked dismissal failed:`, dismissalError);
					} finally {
						releaseOwnership();
						unregisterLiveAgent(chatId);
					}
					const persisted = stores.chatStore.getChat(chatId)?.messages ?? [];
					reconcileUserSteers(chatId, persisted);
					settleSteers(chatId, persisted, true, liveHandle);
				},
				onFinish: (turnMessages, isAborted) => {
					if (preparation && !preparation.isCurrent()) return;
					const stamped = persistTurn(stores.chatStore, chatId, merged.length, turnMessages, isAborted);
					noteSteersDurable(chatId, stores.chatStore.getChat(chatId)?.messages ?? stamped);
					const response = stamped.find((m) => (m as { role?: string }).role === "assistant");
					if (response && steps.length > 0) {
						stores.chatStore.appendTurnUsage(chatId, {
							id: turnUsageId,
							messageId: response.id,
							at: new Date().toISOString(),
							model: modelId,
							steps,
						});
					}
					if (record.kind !== "practice" && extractionEnabled(effective.graph)) {
						triggerExtraction(stores, extraction, chatId, effective.graph.extractionChunkTokens);
					}
					applyParkedDismissal(stores.chatStore, chatId);
					releaseOwnership();
					unregisterLiveAgent(chatId);
					settleSteers(chatId, stamped, false, liveHandle);
					reconcileUserSteers(chatId, stamped);
				},
			});

			if (preparation) preparation.handoff(handle);
			else registerTurn(chatId, handle);
			handedOff = true;
			return Response.json({ ok: true });
		} catch (err) {
			console.error(`[chat ${chatId}] turn failed to start:`, err);
			if (preparation && inputSaved) {
				rememberTurnFailure(chatId, "Failed to start the turn");
				return Response.json({ ok: true });
			}
			return Response.json({ error: "Failed to start the turn" }, { status: 500 });
		}
	} catch (err) {
		if (preparation && inputSaved) {
			console.error(`[chat ${chatId}] accepted answer continuation failed:`, err);
			rememberTurnFailure(chatId, "Failed to start the turn");
			return Response.json({ ok: true });
		}
		if (err instanceof ChatInputError) return Response.json({ error: err.message }, { status: 400 });
		if (preparation?.signal.aborted) {
			return Response.json(
				{ error: preparation.signal.reason instanceof Error ? preparation.signal.reason.message : "Question unavailable" },
				{ status: 409 },
			);
		}
		if (turnClaimed) {
			console.error(`[chat ${chatId}] turn failed to start:`, err);
			return Response.json({ error: "Failed to start the turn" }, { status: 500 });
		}
		throw err;
	} finally {
		if (turnClaimed && !handedOff) {
			try {
				if (!preparation || preparation.isCurrent()) applyParkedDismissal(stores.chatStore, chatId);
			} catch (err) {
				console.error(`[chat ${chatId}] parked dismissal failed:`, err);
			} finally {
				if (!preparation || preparation.isCurrent()) unregisterLiveAgent(chatId);
				releaseOwnership();
			}
		}
	}
}
