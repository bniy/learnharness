import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Type } from "typebox";
import {
	AGY_MINIMUM_VERSION,
	isAgyReady,
	type AgentTool,
} from "../src/core/index.ts";
import {
	inspectAgyInstallation,
	compareSemver,
	resolveAgyBinary,
} from "../src/agent/agy/runtime.ts";
import {
	ACP_SESSION_NOT_FOUND_CODE,
	AcpRpcError,
	AgyAcpClient,
} from "../src/agent/agy/acp-client.ts";
import { createAgyMcpBridge } from "../src/agent/agy/mcp-server.ts";
import { createAgyWorkspace } from "../src/agent/agy/workspace.ts";
import { runAgyHeadless } from "../src/agent/agy/headless.ts";
import { probeAgyAuthAndCatalog } from "../src/agent/agy/auth.ts";
import { createPluginInference } from "../src/server/plugin-inference.ts";

const FAKE_AGY = path.resolve(import.meta.dirname, "helpers", "fake-agy.mjs");

describe("Antigravity CLI (agy) backend", () => {
	let tmpDir: string;
	let logFile: string;
	let sessionsFile: string;
	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-agy-test-"));
		logFile = path.join(tmpDir, "agy-log.jsonl");
		sessionsFile = path.join(tmpDir, "agy-sessions.json");
		for (const key of ["LH_AGY_BIN", "FAKE_AGY_VERSION", "FAKE_AGY_AUTH", "FAKE_AGY_LOG_FILE", "FAKE_AGY_SESSIONS_FILE", "FAKE_AGY_CALL_TOOL", "FAKE_AGY_REPLY_TEXT"]) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		process.env.FAKE_AGY_LOG_FILE = logFile;
		process.env.FAKE_AGY_SESSIONS_FILE = sessionsFile;
	});

	afterEach(() => {
		for (const [key, val] of Object.entries(savedEnv)) {
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("enforces minimum version >= 1.5.14 and honors binary override", async () => {
		assert.equal(compareSemver("1.5.14", AGY_MINIMUM_VERSION) >= 0, true);
		assert.equal(compareSemver("1.5.13", AGY_MINIMUM_VERSION) < 0, true);

		const resolved = resolveAgyBinary({ runtimeDir: tmpDir, binaryOverride: FAKE_AGY });
		assert.equal(resolved.source, "override");
		assert.equal(resolved.path, FAKE_AGY);

		process.env.FAKE_AGY_VERSION = "1.4.0";
		const tooOld = await inspectAgyInstallation({ runtimeDir: tmpDir, binaryOverride: FAKE_AGY });
		assert.equal(tooOld.state, "update-required");
		assert.equal(tooOld.version, "1.4.0");

		process.env.FAKE_AGY_VERSION = "1.5.14";
		const ok = await inspectAgyInstallation({ runtimeDir: tmpDir, binaryOverride: FAKE_AGY });
		assert.equal(ok.state, "meets-minimum");
		assert.equal(ok.version, "1.5.14");

		assert.equal(
			isAgyReady({
				binarySource: "override",
				binaryPath: FAKE_AGY,
				installState: "meets-minimum",
				version: "1.5.14",
				minimumVersion: AGY_MINIMUM_VERSION,
				authState: "authenticated",
				authMethods: [],
			}),
			true,
		);
	});

	it("identifies honestly in ACP initialize (clientInfo.name === 'learnharness') and supports session/new, session/prompt, session/resume, and -32002 refusal", async () => {
		const workspace = createAgyWorkspace({
			roleId: "learnharness-teacher",
			description: "Test Teacher",
			instructions: "Teach cleanly.",
		});
		try {
			const client = new AgyAcpClient({
				binaryPath: FAKE_AGY,
				cwd: workspace.directory,
				agentName: "learnharness-teacher",
			});
			try {
				const init = await client.initialize();
				assert.equal(init.protocolVersion, 1);

				const session = await client.createSession({ cwd: workspace.directory });
				assert.ok(session.sessionId.startsWith("fake-acp-session-"));
				assert.equal(session.models.length, 2);

				const events: string[] = [];
				const turn = await client.runPromptTurn({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "Explain entropy." }],
					modelId: "gemini-2.5-pro",
					effort: "medium",
					onEvent: (ev) => events.push(ev.type),
				});
				assert.equal(turn.aborted, false);
				assert.ok(turn.messages.length >= 1);
				assert.ok(events.includes("message_end"));

				// Resume existing session succeeds
				const resumed = await client.resumeSession({ sessionId: session.sessionId, cwd: workspace.directory });
				assert.equal(resumed.sessionId, session.sessionId);

				// Missing session returns -32002 (never transcript replay)
				await assert.rejects(
					() => client.resumeSession({ sessionId: "missing-session-id", cwd: workspace.directory }),
					(err: unknown) => err instanceof AcpRpcError && err.code === ACP_SESSION_NOT_FOUND_CODE,
				);
			} finally {
				await client.close();
			}

			// Verify logged ACP initialize payload sent honest clientInfo
			const logs = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const initRpc = logs.find((entry) => entry.kind === "acp-rpc" && entry.method === "initialize");
			assert.ok(initRpc, "expected ACP initialize RPC to be logged");
			assert.equal(initRpc.params.clientInfo.name, "learnharness");
			assert.equal(initRpc.params.clientInfo.title, "LearnHarness");
		} finally {
			await workspace.cleanup();
		}
	});

	it("authenticates loopback MCP bridge requests with Bearer token and executes tools", async () => {
		let receivedTopic = "";
		const echoTool: AgentTool<any> = {
			name: "echo_topic",
			label: "Echo topic",
			description: "Echoes a topic string",
			parameters: Type.Object({ topic: Type.String() }),
			execute: async (_id, params) => {
				receivedTopic = String((params as { topic: string }).topic);
				return { content: [{ type: "text", text: `echo:${receivedTopic}` }], details: { ok: true } };
			},
		};

		const bridge = await createAgyMcpBridge([echoTool]);
		try {
			// Unauthorized request without Bearer token is rejected with 401
			const unauth = await fetch(bridge.url, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			});
			assert.equal(unauth.status, 401);

			// Authorized initialize + tools/call executes the tool
			const authHeaders: Record<string, string> = {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...(bridge.spec.headers ?? {}),
			};

			const initRes = await fetch(bridge.url, {
				method: "POST",
				headers: authHeaders,
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
				}),
			});
			assert.equal(initRes.status, 200);
			const sessionId = initRes.headers.get("mcp-session-id");
			assert.ok(sessionId);
			await initRes.text();

			const res = await fetch(bridge.url, {
				method: "POST",
				headers: { ...authHeaders, "mcp-session-id": sessionId },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "echo_topic", arguments: { topic: "calculus" } },
				}),
			});
			assert.equal(res.status, 200);
			const text = await res.text();
			assert.equal(receivedTopic, "calculus");
			assert.match(text, /echo:calculus/);
		} finally {
			await bridge.close();
		}
	});

	it("generates isolated custom-agent workspaces with tools: [] and commandExecutionPolicy: off by default, and search tools only for Researcher", async () => {
		const teacherWs = createAgyWorkspace({
			roleId: "learnharness-teacher",
			description: "Teacher",
			instructions: "Teach.",
		});
		const researcherWs = createAgyWorkspace({
			roleId: "learnharness-researcher",
			description: "Researcher",
			instructions: "Research.",
			builtinTools: ["search_web", "read_url_content"],
		});
		try {
			const teacherMd = fs.readFileSync(path.join(teacherWs.directory, ".agents", "agents", "learnharness-teacher.md"), "utf8");
			assert.match(teacherMd, /tools:\s*\[\]/);
			assert.match(teacherMd, /commandExecutionPolicy:\s*off/);

			const researcherMd = fs.readFileSync(path.join(researcherWs.directory, ".agents", "agents", "learnharness-researcher.md"), "utf8");
			assert.match(researcherMd, /search_web/);
			assert.match(researcherMd, /read_url_content/);
		} finally {
			await teacherWs.cleanup();
			await researcherWs.cleanup();
		}
	});

	it("runs headless workers via agy -p --output-format stream-json and invokes loopback MCP tools", async () => {
		let submitted = "";
		const submitTool: AgentTool<any> = {
			name: "submit_result",
			label: "Submit",
			description: "Submit result",
			parameters: Type.Object({ summary: Type.String() }),
			execute: async (_id, params) => {
				submitted = String((params as { summary: string }).summary);
				return { content: [{ type: "text", text: "saved" }], details: {} };
			},
		};
		process.env.FAKE_AGY_CALL_TOOL = JSON.stringify({ name: "submit_result", arguments: { summary: "verified" } });
		process.env.FAKE_AGY_REPLY_TEXT = "Worker finished cleanly.";

		const result = await runAgyHeadless({
			roleId: "learnharness-extractor",
			description: "Extractor",
			systemPrompt: "Extract claims.",
			prompt: "Source text",
			engine: {
				binaryPath: FAKE_AGY,
				provider: "antigravity",
				modelId: "gemini-2.5-flash",
				thinkingLevel: "low",
			},
			tools: [submitTool],
		});

		assert.equal(result.aborted, false);
		assert.equal(submitted, "verified");
		assert.equal(result.text, "Worker finished cleanly.");
		assert.equal(result.executedCalls.length, 1);
		assert.equal(result.usage.input, 80);
		assert.equal(result.usage.output, 15);
	});

	it("probes auth state and model catalog via agy", async () => {
		process.env.FAKE_AGY_AUTH = "unauthenticated";
		const unauth = await probeAgyAuthAndCatalog({ binaryPath: FAKE_AGY });
		assert.equal(unauth.authState, "unauthenticated");
		assert.equal(unauth.models.length, 0);

		process.env.FAKE_AGY_AUTH = "authenticated";
		const auth = await probeAgyAuthAndCatalog({ binaryPath: FAKE_AGY });
		assert.equal(auth.authState, "authenticated");
		assert.equal(auth.models.length, 2);
	});

	it("exposes catalog() only on plugin inference service (no raw complete/stream)", () => {
		const adapter = createPluginInference({ signal: new AbortController().signal, dataDirectory: tmpDir });
		assert.equal(typeof adapter.inference.catalog, "function");
		assert.equal("complete" in adapter.inference, false);
		assert.equal("stream" in adapter.inference, false);
	});
});
