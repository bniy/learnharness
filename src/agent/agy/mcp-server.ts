/**
 * Local token-authenticated Streamable HTTP MCP server for Antigravity (`agy`).
 *
 * Exposes LearnHarness's declared pedagogical, read-only file, graph, job, and
 * plugin tools to an `agy acp` or `agy -p` subprocess over 127.0.0.1.
 *
 * Unlike the retired Claude Code bridge, this server NEVER suspends/holds open
 * learner-question tool calls across turns:
 * - Server-executed tools (`read`, `ls`, `find`, `grep`, `plan_init`,
 *   `show_image`, `list_sessions`, `list_propositions`, `conclude`, job dispatch,
 *   worker `submit_*`) run immediately and return their `CallToolResult`.
 * - Learner-answered tools (`quiz`, `probe`, `recall`, `explain`,
 *   `ask_user_question`, `problem`, and registered plugin question/problem tools)
 *   run argument healing + semantic validation immediately. Invalid calls return
 *   `isError: true` so `agy` retries within its own native loop. Valid poses
 *   record the pending question/problem occurrence and immediately return a
 *   clean ack instructing `agy` to stop its turn and wait for the learner's next
 *   `session/prompt`.
 */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { Value } from "typebox/value";
import type { TSchema } from "typebox";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	ErrorCode,
	ListToolsRequestSchema,
	McpError,
	type CallToolResult,
	type Tool as McpTool,
} from "@modelcontextprotocol/sdk/types.js";
import type {
	AgentTool,
	AgentToolResult,
	ImageContent,
	JsonObject,
	TextContent,
	ToolResultMessage,
} from "../../core/agent-types.ts";
import type { AgyMcpServerSpec } from "./workspace.ts";

export const AGY_MCP_SERVER_NAME = "learnharness";
const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;

export interface ExecutedMcpCall {
	callId: string;
	toolName: string;
	rawArguments: JsonObject;
	preparedArguments: JsonObject;
	result: AgentToolResult<any>;
	toolResultMessage: ToolResultMessage;
	isError: boolean;
	terminate: boolean;
	durationMs: number;
}

export interface AgyMcpServerCallbacks {
	onToolStart?: (info: { callId: string; toolName: string; args: JsonObject }) => void;
	onToolUpdate?: (info: { callId: string; toolName: string; args: JsonObject; partialResult: AgentToolResult<any> }) => void;
	onToolEnd?: (executed: ExecutedMcpCall) => void;
}

export interface AgyMcpBridge {
	readonly spec: AgyMcpServerSpec;
	readonly port: number;
	readonly url: string;
	readonly authorization: string;
	setTools(tools: readonly AgentTool<any>[]): void;
	setCallbacks(callbacks: AgyMcpServerCallbacks | undefined): void;
	drainTurnCalls(): ExecutedMcpCall[];
	close(): Promise<void>;
}

function toMcpContent(block: TextContent | ImageContent): CallToolResult["content"][number] {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text };
		case "image":
			return { type: "image", data: block.data, mimeType: block.mimeType };
	}
}

function toCallToolResult(result: AgentToolResult<any>): CallToolResult {
	return {
		content: result.content.map(toMcpContent),
		isError: Boolean(result.isError),
	};
}

function toMcpTool(tool: AgentTool<any>): McpTool {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters as McpTool["inputSchema"],
	};
}

function stripMcpPrefix(name: string): string {
	const prefixes = [
		`mcp__${AGY_MCP_SERVER_NAME}__`,
		`${AGY_MCP_SERVER_NAME}_`,
		`${AGY_MCP_SERVER_NAME}:`,
	];
	for (const prefix of prefixes) {
		if (name.startsWith(prefix)) return name.slice(prefix.length);
	}
	return name;
}

function validateAgainstTypebox(toolName: string, schema: unknown, value: unknown): string[] {
	if (!schema || typeof schema !== "object") return [];
	try {
		const tschema = schema as TSchema;
		if (Value.Check(tschema, value)) return [];
		const errors: string[] = [];
		for (const err of Value.Errors(tschema, value)) {
			const rawPath = "instancePath" in err && typeof err.instancePath === "string" ? err.instancePath : "";
			const field = rawPath ? rawPath.replace(/^\//, "").replaceAll("/", ".") : "input";
			errors.push(`${field}: ${err.message}`);
		}
		return errors.length > 0 ? errors : [`Arguments did not match schema for "${toolName}"`];
	} catch {
		// Non-TypeBox plain JSON Schema (e.g. external plugin schema) — let tool's own validator run.
		return [];
	}
}

function isAuthorized(header: string | undefined, expected: Buffer): boolean {
	if (header === undefined) return false;
	const actual = Buffer.from(header);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function listenLoopback(server: http.Server): Promise<AddressInfo> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, LOOPBACK_HOST, () => resolve(server.address() as AddressInfo));
	});
}

function closeHttpServer(server: http.Server): Promise<void> {
	server.closeAllConnections();
	return new Promise((resolve) => {
		server.close(() => resolve());
	});
}

export async function createAgyMcpBridge(
	initialTools: readonly AgentTool<any>[],
	initialCallbacks?: AgyMcpServerCallbacks,
): Promise<AgyMcpBridge> {
	const authorization = `Bearer ${randomBytes(TOKEN_BYTES).toString("hex")}`;
	let currentTools: readonly AgentTool<any>[] = [...initialTools];
	let callbacks: AgyMcpServerCallbacks | undefined = initialCallbacks;
	let turnCalls: ExecutedMcpCall[] = [];
	let terminateTriggeredInTurn = false;

	const sessions = new Map<string, { server: Server; transport: StreamableHTTPServerTransport }>();

	function buildServerInstance(): Server {
		const server = new Server(
			{ name: AGY_MCP_SERVER_NAME, version: "1.0.0" },
			{ capabilities: { tools: {} } },
		);

		server.setRequestHandler(ListToolsRequestSchema, () => ({
			tools: currentTools.map(toMcpTool),
		}));

		server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
			const requestedName = stripMcpPrefix(request.params.name);
			const tool = currentTools.find((t) => t.name === requestedName);
			if (!tool) {
				throw new McpError(ErrorCode.InvalidParams, `Unknown LearnHarness tool "${request.params.name}"`);
			}

			const metaCallId =
				(typeof request.params._meta?.["toolCallId"] === "string" && request.params._meta["toolCallId"]) ||
				(typeof request.params._meta?.["acp/toolCallId"] === "string" && request.params._meta["acp/toolCallId"]) ||
				`call_${randomUUID()}`;
			const rawArguments = (request.params.arguments ?? {}) as JsonObject;
			const startMs = performance.now();

			if (terminateTriggeredInTurn) {
				const blockedResult: AgentToolResult<any> = {
					content: [{
						type: "text",
						text: "A learner question or problem has already been posed in this turn. Stop calling tools and end your response now so the learner can answer.",
					}],
					details: null,
					isError: true,
				};
				return toCallToolResult(blockedResult);
			}

			let prepared: unknown = rawArguments;
			if (tool.prepareArguments) {
				try {
					prepared = tool.prepareArguments(rawArguments);
				} catch {
					prepared = rawArguments;
				}
			}
			const preparedObj = (prepared && typeof prepared === "object" && !Array.isArray(prepared)
				? prepared
				: rawArguments) as JsonObject;

			callbacks?.onToolStart?.({
				callId: metaCallId,
				toolName: tool.name,
				args: preparedObj,
			});

			let result: AgentToolResult<any>;
			const schemaErrors = validateAgainstTypebox(tool.name, tool.parameters, prepared);
			if (schemaErrors.length > 0) {
				result = {
					content: [{
						type: "text",
						text: `Invalid tool input for tool "${tool.name}":\n${schemaErrors.map((e) => `- ${e}`).join("\n")}`,
					}],
					details: { tool: tool.name, problems: schemaErrors },
					isError: true,
				};
			} else {
				try {
					result = await tool.execute(
						metaCallId,
						prepared,
						extra.signal,
						(partialResult) => {
							callbacks?.onToolUpdate?.({
								callId: metaCallId,
								toolName: tool.name,
								args: preparedObj,
								partialResult,
							});
						},
					);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					result = {
						content: [{ type: "text", text: message }],
						details: { error: message },
						isError: true,
					};
				}
			}

			const durationMs = Math.max(0, Math.round(performance.now() - startMs));
			const isError = Boolean(result.isError);
			const terminate = !isError && Boolean(result.terminate);
			if (terminate) {
				terminateTriggeredInTurn = true;
			}

			const toolResultMessage: ToolResultMessage = {
				role: "toolResult",
				toolCallId: metaCallId,
				toolName: tool.name,
				content: result.content,
				details: result.details,
				isError,
				timestamp: Date.now(),
				durationMs,
			};

			const executed: ExecutedMcpCall = {
				callId: metaCallId,
				toolName: tool.name,
				rawArguments,
				preparedArguments: preparedObj,
				result,
				toolResultMessage,
				isError,
				terminate,
				durationMs,
			};
			turnCalls.push(executed);
			callbacks?.onToolEnd?.(executed);

			if (terminate) {
				return {
					content: [
						...result.content.map(toMcpContent),
						{
							type: "text" as const,
							text: "\n\nIMPORTANT: The question/problem is now displayed to the learner in the UI. End your turn immediately without adding further text or calling more tools.",
						},
					],
					isError: false,
				};
			}

			return toCallToolResult(result);
		});

		return server;
	}

	const expectedAuth = Buffer.from(authorization);
	const httpServer = http.createServer(async (req, res) => {
		if (!isAuthorized(req.headers.authorization, expectedAuth)) {
			res.writeHead(401).end();
			return;
		}
		try {
			const sessionIdHeader = req.headers["mcp-session-id"];
			const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
			if (sessionId && sessions.has(sessionId)) {
				await sessions.get(sessionId)!.transport.handleRequest(req, res);
				return;
			}
			const server = buildServerInstance();
			const transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id) => {
					sessions.set(id, { server, transport });
				},
			});
			transport.onclose = () => {
				if (transport.sessionId) sessions.delete(transport.sessionId);
			};
			await server.connect(transport);
			await transport.handleRequest(req, res);
		} catch (error) {
			console.error("[agy-mcp] bridge request failed:", error);
			if (!res.headersSent) res.writeHead(500);
			res.end();
		}
	});

	const { port } = await listenLoopback(httpServer);
	const url = `http://${LOOPBACK_HOST}:${port}/mcp`;

	return {
		spec: {
			name: AGY_MCP_SERVER_NAME,
			url,
			headers: { Authorization: authorization },
		},
		port,
		url,
		authorization,
		setTools(tools) {
			currentTools = [...tools];
		},
		setCallbacks(next) {
			callbacks = next;
		},
		drainTurnCalls() {
			const drained = turnCalls;
			turnCalls = [];
			terminateTriggeredInTurn = false;
			return drained;
		},
		async close() {
			for (const entry of sessions.values()) {
				await entry.server.close().catch(() => undefined);
			}
			sessions.clear();
			await closeHttpServer(httpServer);
		},
	};
}
