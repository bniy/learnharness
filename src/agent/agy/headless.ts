/**
 * Headless Antigravity CLI (`agy -p`) runner for background workers,
 * knowledge-graph extraction/auditing, and plugin `ctx.workers`.
 *
 * Google ToS Section 6 compliance:
 * - Invokes the unmodified official `agy` binary in documented headless mode
 *   (`agy -p --agent <role> --output-format stream-json --disable-slash-commands`).
 * - Each run executes `agy`'s own complete agent/tool loop against a generated
 *   custom-agent workspace (`.agents/agents/<role>.md` + `.agents/mcp_config.json`).
 * - Shares LearnHarness's process-global `workerRequestConcurrency` FIFO gate.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import {
	emptyUsage,
	type AgentMessage,
	type AgentTool,
	type AssistantMessage,
	type ImageContent,
	type ThinkingLevel,
	type ToolResultMessage,
	type Usage,
} from "../../core/agent-types.ts";
import { AGY_API, AGY_PROVIDER } from "../../core/contracts/agy.ts";
import { withWorkerPermit } from "../worker-request-admission.ts";
import { createAgyMcpBridge, type ExecutedMcpCall } from "./mcp-server.ts";
import { createAgyWorkspace, type AgyCustomRoleId } from "./workspace.ts";

const TO_HEADLESS_EFFORT: Record<ThinkingLevel, string> = {
	off: "low",
	minimal: "low",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: "max",
};

export interface AgyEngineSpec {
	binaryPath: string;
	provider: string;
	modelId: string;
	thinkingLevel?: ThinkingLevel;
	spawnProcess?: (
		binaryPath: string,
		args: string[],
		options: { cwd: string; env: NodeJS.ProcessEnv },
	) => ChildProcessWithoutNullStreams;
}

export interface HeadlessRunOptions {
	roleId: AgyCustomRoleId;
	description: string;
	systemPrompt: string;
	prompt: string;
	images?: readonly ImageContent[];
	engine: AgyEngineSpec;
	tools?: readonly AgentTool<any>[];
	builtinTools?: readonly string[];
	jsonSchema?: Record<string, unknown>;
	maxTurns?: number;
	signal?: AbortSignal;
	/** Called when an assistant step or MCP tool completes so JobStore activity stays live. */
	onStep?: (info: {
		step: number;
		usage: Usage;
		model: string;
		stopReason: string;
		toolNames: string[];
		assistantMessage: AssistantMessage;
	}) => void;
	/** Stop the `agy -p` subprocess early once the worker's terminal submit tool succeeds. */
	shouldStopOnTool?: (call: ExecutedMcpCall) => boolean;
}

export interface HeadlessRunResult {
	text: string;
	structuredOutput?: unknown;
	messages: AgentMessage[];
	executedCalls: ExecutedMcpCall[];
	usage: Usage;
	turns: number;
	aborted: boolean;
}

function parseStreamJsonUsage(obj: Record<string, unknown>): Partial<Usage> | null {
	const u = (obj.usage ?? (obj.result && typeof obj.result === "object" ? (obj.result as Record<string, unknown>).usage : undefined)) as Record<string, unknown> | undefined;
	if (!u || typeof u !== "object") return null;
	const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
	const input = num(u.inputTokens ?? u.input_tokens ?? u.input ?? u.promptTokens);
	const output = num(u.outputTokens ?? u.output_tokens ?? u.output ?? u.candidatesTokens);
	const cacheRead = num(u.cacheReadTokens ?? u.cache_read_input_tokens ?? u.cacheRead);
	const cacheWrite = num(u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? u.cacheWrite);
	const reasoningRaw = u.reasoningTokens ?? u.thoughtsTokenCount ?? u.reasoning;
	const reasoning = typeof reasoningRaw === "number" && Number.isFinite(reasoningRaw) && reasoningRaw >= 0 ? reasoningRaw : undefined;
	const totalTokens = num(u.totalTokens ?? u.total_tokens) || (input + output + cacheRead + cacheWrite);
	if (totalTokens === 0 && input === 0 && output === 0) return null;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		...(reasoning !== undefined ? { reasoning } : {}),
		totalTokens,
	};
}

export async function runAgyHeadless(options: HeadlessRunOptions): Promise<HeadlessRunResult> {
	return withWorkerPermit(async () => {
		const tools = options.tools ?? [];
		const mcpBridge = tools.length > 0 ? await createAgyMcpBridge(tools) : undefined;
		const workspace = createAgyWorkspace({
			roleId: options.roleId,
			description: options.description,
			instructions: options.systemPrompt,
			builtinTools: options.builtinTools ?? [],
			mcpServers: mcpBridge ? [mcpBridge.spec] : undefined,
		});

		try {
			// Write any prompt images into the isolated workspace so `agy` can inspect them if referenced
			const imagePaths: string[] = [];
			if (options.images && options.images.length > 0) {
				const imgDir = path.join(workspace.directory, "inputs");
				fs.mkdirSync(imgDir, { recursive: true });
				options.images.forEach((img, idx) => {
					const ext = img.mimeType === "image/jpeg" ? "jpg" : img.mimeType === "image/webp" ? "webp" : "png";
					const filePath = path.join(imgDir, `input-${idx + 1}.${ext}`);
					fs.writeFileSync(filePath, Buffer.from(img.data, "base64"));
					imagePaths.push(filePath);
				});
			}

			let fullPrompt = options.prompt;
			if (imagePaths.length > 0) {
				fullPrompt += `\n\nAttached image files in workspace:\n${imagePaths.map((p) => `- @${p}`).join("\n")}`;
			}

			let schemaPath: string | undefined;
			if (options.jsonSchema) {
				schemaPath = path.join(workspace.directory, "output-schema.json");
				fs.writeFileSync(schemaPath, JSON.stringify(options.jsonSchema, null, 2));
			}

			const args: string[] = [
				"-p",
				fullPrompt,
				"--agent",
				workspace.agentName,
				"--model",
				options.engine.modelId,
				"--output-format",
				"stream-json",
				"--disable-slash-commands",
				"--dangerously-skip-permissions",
			];
			if (options.engine.thinkingLevel) {
				args.push("--effort", TO_HEADLESS_EFFORT[options.engine.thinkingLevel]);
			}
			if (schemaPath) {
				args.push("--json-schema", schemaPath);
			}

			const spawnFn = options.engine.spawnProcess ?? ((bin, a, opts) =>
				spawn(bin, a, { ...opts, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));

			const messages: AgentMessage[] = [];
			const executedCalls: ExecutedMcpCall[] = [];
			const totalUsage = emptyUsage();
			let stepCount = 0;
			let collectedText = "";
			let structuredOutput: unknown = undefined;
			let stoppedEarlyBySubmit = false;
			let sawAbort = Boolean(options.signal?.aborted);
			let stderrTail = "";

			const child = spawnFn(options.engine.binaryPath, args, {
				cwd: workspace.directory,
				env: process.env,
			});
			child.stdin.end();

			const killChild = () => {
				try { child.kill("SIGTERM"); } catch { /* ignore */ }
				setTimeout(() => {
					try { child.kill("SIGKILL"); } catch { /* ignore */ }
				}, 1_000).unref?.();
			};

			const onAbort = () => {
				sawAbort = true;
				killChild();
			};
			options.signal?.addEventListener("abort", onAbort, { once: true });
			if (sawAbort) killChild();

			mcpBridge?.setCallbacks({
				onToolEnd: (executed) => {
					executedCalls.push(executed);
					stepCount++;
					const stepAssistant: AssistantMessage = {
						role: "assistant",
						content: [{
							type: "toolCall",
							id: executed.callId,
							name: executed.toolName,
							arguments: executed.preparedArguments,
						}],
						api: AGY_API,
						provider: AGY_PROVIDER,
						model: options.engine.modelId,
						usage: emptyUsage(),
						stopReason: "toolUse",
						timestamp: Date.now(),
					};
					messages.push(stepAssistant, executed.toolResultMessage as ToolResultMessage);
					options.onStep?.({
						step: stepCount,
						usage: emptyUsage(),
						model: `${AGY_PROVIDER}:${options.engine.modelId}`,
						stopReason: "toolUse",
						toolNames: [executed.toolName],
						assistantMessage: stepAssistant,
					});

					if (options.maxTurns && stepCount >= options.maxTurns && !(options.shouldStopOnTool?.(executed))) {
						killChild();
						return;
					}

					if (options.shouldStopOnTool?.(executed)) {
						stoppedEarlyBySubmit = true;
						setTimeout(killChild, 30);
					}
				},
			});

			const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
			rl.on("line", (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				if (!trimmed.startsWith("{")) {
					collectedText += (collectedText ? "\n" : "") + trimmed;
					return;
				}
				try {
					const obj = JSON.parse(trimmed) as Record<string, unknown>;
					const type = String(obj.type ?? "");
					if (type === "text" || type === "text_delta" || type === "content_block_delta") {
						const delta = typeof obj.text === "string"
							? obj.text
							: typeof obj.delta === "string"
								? obj.delta
								: obj.delta && typeof obj.delta === "object" && typeof (obj.delta as Record<string, unknown>).text === "string"
									? String((obj.delta as Record<string, unknown>).text)
									: "";
						if (delta) collectedText += delta;
					} else if (type === "assistant" || type === "message") {
						const msgContent = obj.content ?? (obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>).content : undefined);
						if (typeof msgContent === "string") {
							collectedText = msgContent;
						} else if (Array.isArray(msgContent)) {
							const textParts = msgContent
								.filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object" && b.type === "text" && typeof b.text === "string"))
								.map((b) => String(b.text));
							if (textParts.length > 0) collectedText = textParts.join("\n");
						}
					} else if (type === "result") {
						if (typeof obj.result === "string") {
							collectedText = obj.result;
						} else if (obj.result !== undefined) {
							structuredOutput = obj.result;
						}
						if (obj.structured_output !== undefined) {
							structuredOutput = obj.structured_output;
						}
					}
					const parsedUsage = parseStreamJsonUsage(obj);
					if (parsedUsage) {
						totalUsage.input = parsedUsage.input ?? totalUsage.input;
						totalUsage.output = parsedUsage.output ?? totalUsage.output;
						totalUsage.cacheRead = parsedUsage.cacheRead ?? totalUsage.cacheRead;
						totalUsage.cacheWrite = parsedUsage.cacheWrite ?? totalUsage.cacheWrite;
						if (parsedUsage.reasoning !== undefined) totalUsage.reasoning = parsedUsage.reasoning;
						totalUsage.totalTokens = parsedUsage.totalTokens ?? totalUsage.totalTokens;
					}
				} catch {
					collectedText += (collectedText ? "\n" : "") + trimmed;
				}
			});

			child.stderr.on("data", (c: Buffer) => {
				stderrTail = (stderrTail + c.toString("utf8")).slice(-8_192);
			});

			const exitCode = await new Promise<number | null>((resolve, reject) => {
				child.on("error", reject);
				child.on("close", (code) => resolve(code));
			});

			options.signal?.removeEventListener("abort", onAbort);

			if (sawAbort) {
				throw new DOMException("Operation aborted", "AbortError");
			}

			if (exitCode !== 0 && !stoppedEarlyBySubmit) {
				throw new Error(
					(stderrTail.trim() || collectedText.trim() || `agy -p exited with code ${exitCode}`),
				);
			}

			if (structuredOutput === undefined && options.jsonSchema && collectedText.trim()) {
				try {
					structuredOutput = JSON.parse(collectedText.trim());
				} catch {
					// Leave structuredOutput undefined so caller validation reports cleanly
				}
			}

			stepCount = Math.max(1, stepCount);
			const finalAssistant: AssistantMessage = {
				role: "assistant",
				content: collectedText ? [{ type: "text", text: collectedText }] : [],
				api: AGY_API,
				provider: AGY_PROVIDER,
				model: options.engine.modelId,
				usage: structuredClone(totalUsage),
				stopReason: "stop",
				timestamp: Date.now(),
			};
			messages.push(finalAssistant);
			if (totalUsage.totalTokens > 0 || totalUsage.input > 0 || totalUsage.output > 0) {
				options.onStep?.({
					step: stepCount,
					usage: structuredClone(totalUsage),
					model: `${AGY_PROVIDER}:${options.engine.modelId}`,
					stopReason: "stop",
					toolNames: [],
					assistantMessage: finalAssistant,
				});
			}

			return {
				text: collectedText,
				structuredOutput,
				messages,
				executedCalls,
				usage: totalUsage,
				turns: stepCount,
				aborted: false,
			};
		} finally {
			await mcpBridge?.close().catch(() => undefined);
			await workspace.cleanup();
		}
	}, options.signal);
}
