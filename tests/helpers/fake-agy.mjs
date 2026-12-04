#!/usr/bin/env node
/**
 * Fake Antigravity CLI (`agy`) executable for deterministic offline tests.
 *
 * Behavior can be controlled via environment variables:
 *   FAKE_AGY_VERSION           default "1.5.14"
 *   FAKE_AGY_AUTH              "authenticated" (default) | "unauthenticated"
 *   FAKE_AGY_AUTH_FILE         optional file path storing "authenticated" | "unauthenticated"
 *   FAKE_AGY_LOG_FILE          optional JSONL file recording every RPC/CLI invocation (for clientInfo / transcript-replay assertions)
 *   FAKE_AGY_SESSIONS_FILE     optional JSON file persisting created ACP session IDs across spawns
 *   FAKE_AGY_CALL_TOOL         optional JSON: { "name": "...", "arguments": {...} } to invoke on the MCP server during session/prompt or headless -p
 *   FAKE_AGY_REPLY_TEXT        optional assistant reply text (default "Hello from fake agy.")
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const VERSION = process.env.FAKE_AGY_VERSION ?? "1.5.14";
const LOG_FILE = process.env.FAKE_AGY_LOG_FILE;
const AUTH_FILE = process.env.FAKE_AGY_AUTH_FILE;
const SESSIONS_FILE = process.env.FAKE_AGY_SESSIONS_FILE;

function logEvent(entry) {
	if (!LOG_FILE) return;
	fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
	fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + "\n", "utf8");
}

function isAuthenticated() {
	if (AUTH_FILE && fs.existsSync(AUTH_FILE)) {
		return fs.readFileSync(AUTH_FILE, "utf8").trim() === "authenticated";
	}
	return (process.env.FAKE_AGY_AUTH ?? "authenticated") === "authenticated";
}

function setAuthenticated(val) {
	if (AUTH_FILE) {
		fs.mkdirSync(path.dirname(AUTH_FILE), { recursive: true });
		fs.writeFileSync(AUTH_FILE, val ? "authenticated" : "unauthenticated", "utf8");
	}
}

function loadSessions() {
	if (!SESSIONS_FILE || !fs.existsSync(SESSIONS_FILE)) return new Set();
	try {
		return new Set(JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8")));
	} catch {
		return new Set();
	}
}

function saveSession(id) {
	if (!SESSIONS_FILE) return;
	const set = loadSessions();
	set.add(id);
	fs.mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true });
	fs.writeFileSync(SESSIONS_FILE, JSON.stringify([...set]), "utf8");
}

const MODELS = [
	{
		id: "gemini-2.5-pro",
		name: "Gemini 2.5 Pro",
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	},
	{
		id: "gemini-2.5-flash",
		name: "Gemini 2.5 Flash",
		reasoning: true,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	},
];

async function callMcpTool(mcpSpec, toolName, toolArgs) {
	const baseHeaders = {
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
		...(mcpSpec.headers ?? {}),
	};
	const initRes = await fetch(mcpSpec.url, {
		method: "POST",
		headers: baseHeaders,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "fake-agy", version: VERSION },
			},
		}),
	});
	const sessionId = initRes.headers.get("mcp-session-id");
	await initRes.text();
	const callRes = await fetch(mcpSpec.url, {
		method: "POST",
		headers: {
			...baseHeaders,
			...(sessionId ? { "mcp-session-id": sessionId } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: toolName, arguments: toolArgs },
		}),
	});
	return await callRes.text();
}

function readWorkspaceMcpSpec(cwd) {
	const cfgPath = path.join(cwd, ".agents", "mcp_config.json");
	if (!fs.existsSync(cfgPath)) return null;
	try {
		const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
		const servers = raw.mcpServers ?? {};
		const first = Object.values(servers)[0];
		if (!first || typeof first !== "object") return null;
		return {
			url: first.serverUrl ?? first.url,
			headers: first.headers ?? {},
		};
	} catch {
		return null;
	}
}

const args = process.argv.slice(2);
logEvent({ kind: "cli", args, cwd: process.cwd() });

if (args.includes("--version") || args.includes("-v")) {
	process.stdout.write(`agy ${VERSION}\n`);
	process.exit(0);
}

if (args[0] === "models") {
	if (!isAuthenticated()) {
		process.stderr.write("Not authenticated\n");
		process.exit(1);
	}
	process.stdout.write(JSON.stringify({ models: MODELS }) + "\n");
	process.exit(0);
}

if (args[0] === "logout" || (args[0] === "auth" && args[1] === "logout")) {
	setAuthenticated(false);
	process.stdout.write("Signed out\n");
	process.exit(0);
}

if (args[0] === "acp" && args.includes("--login")) {
	process.stdout.write("Open https://accounts.google.com/o/oauth2/auth?fake=1\nEnter authorization code:\n");
	const rl = readline.createInterface({ input: process.stdin });
	rl.once("line", (line) => {
		const code = line.trim();
		logEvent({ kind: "terminal-login-code", code });
		if (code && code !== "bad-code") {
			setAuthenticated(true);
			process.stdout.write("Login successful.\n");
			process.exit(0);
		} else {
			process.stderr.write("Invalid authorization code.\n");
			process.exit(1);
		}
	});
	// Keep alive until stdin line arrives
} else if (args[0] === "acp") {
	const sessions = loadSessions();
	let sessionCounter = 0;
	let sessionMcpSpec = null;

	const send = (msg) => {
		process.stdout.write(JSON.stringify(msg) + "\n");
	};

	const rl = readline.createInterface({ input: process.stdin });
	rl.on("line", async (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let msg;
		try {
			msg = JSON.parse(trimmed);
		} catch {
			return;
		}
		logEvent({ kind: "acp-rpc", method: msg.method, params: msg.params });

		if (msg.method === "initialize") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: 1,
					agentInfo: { name: "fake-agy", title: "Fake Antigravity", version: VERSION },
					authMethods: [
						{ id: "oauth-personal", name: "Sign in with Google" },
						{ id: "oauth-business", name: "Sign in with Gemini Enterprise" },
						{ id: "terminal-login", name: "Sign in with authorization code" },
					],
				},
			});
			return;
		}

		if (msg.method === "authenticate") {
			setAuthenticated(true);
			send({ jsonrpc: "2.0", id: msg.id, result: { authenticated: true } });
			return;
		}

		if (msg.method === "session/new") {
			if (!isAuthenticated()) {
				send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
				return;
			}
			const mcpServers = msg.params?.mcpServers ?? [];
			if (Array.isArray(mcpServers) && mcpServers[0]) {
				const s = mcpServers[0];
				const headers = {};
				for (const h of s.headers ?? []) {
					headers[h.name] = h.value;
				}
				sessionMcpSpec = { url: s.url, headers };
			} else {
				sessionMcpSpec = readWorkspaceMcpSpec(msg.params?.cwd ?? process.cwd());
			}
			const sid = `fake-acp-session-${Date.now()}-${++sessionCounter}`;
			sessions.add(sid);
			saveSession(sid);
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: sid,
					configOptions: [
						{
							id: "model",
							category: "model",
							currentValue: MODELS[0].id,
							options: MODELS.map((m) => ({ value: m.id, name: m.name })),
						},
						{
							id: "reasoning_effort",
							category: "thought_level",
							currentValue: "medium",
							options: [
								{ value: "low", name: "Low" },
								{ value: "medium", name: "Medium" },
								{ value: "high", name: "High" },
							],
						},
					],
				},
			});
			return;
		}

		if (msg.method === "session/resume") {
			if (!isAuthenticated()) {
				send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
				return;
			}
			const sid = msg.params?.sessionId;
			const persisted = loadSessions();
			if (!sid || (!sessions.has(sid) && !persisted.has(sid))) {
				send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: `Session not found: ${sid}` } });
				return;
			}
			const mcpServers = msg.params?.mcpServers ?? [];
			if (Array.isArray(mcpServers) && mcpServers[0]) {
				const s = mcpServers[0];
				const headers = {};
				for (const h of s.headers ?? []) headers[h.name] = h.value;
				sessionMcpSpec = { url: s.url, headers };
			}
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: sid,
					configOptions: [
						{
							id: "model",
							category: "model",
							currentValue: MODELS[0].id,
							options: MODELS.map((m) => ({ value: m.id, name: m.name })),
						},
					],
				},
			});
			return;
		}

		if (msg.method === "session/set_config_option") {
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
			return;
		}

		if (msg.method === "session/cancel") {
			if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
			return;
		}

		if (msg.method === "session/prompt") {
			const sid = msg.params?.sessionId;
			const callToolRaw = process.env.FAKE_AGY_CALL_TOOL;
			if (callToolRaw && sessionMcpSpec) {
				try {
					const spec = JSON.parse(callToolRaw);
					await callMcpTool(sessionMcpSpec, spec.name, spec.arguments ?? {});
				} catch (err) {
					logEvent({ kind: "mcp-error", error: String(err) });
				}
			}
			const reply = process.env.FAKE_AGY_REPLY_TEXT ?? "Hello from fake agy.";
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: sid,
					update: {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: reply },
					},
				},
			});
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					stopReason: "end_turn",
					usage: { inputTokens: 120, outputTokens: 25 },
				},
			});
			return;
		}

		if (msg.id !== undefined) {
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
		}
	});
} else if (args.includes("-p")) {
	if (!isAuthenticated()) {
		process.stderr.write("Not authenticated\n");
		process.exit(1);
	}
	const mcpSpec = readWorkspaceMcpSpec(process.cwd());
	const callToolRaw = process.env.FAKE_AGY_CALL_TOOL;
	if (callToolRaw && mcpSpec) {
		try {
			const spec = JSON.parse(callToolRaw);
			await callMcpTool(mcpSpec, spec.name, spec.arguments ?? {});
		} catch (err) {
			logEvent({ kind: "headless-mcp-error", error: String(err) });
		}
	}
	const reply = process.env.FAKE_AGY_REPLY_TEXT ?? "Headless worker complete.";
	process.stdout.write(JSON.stringify({ type: "message", role: "assistant", content: reply }) + "\n");
	process.stdout.write(JSON.stringify({ type: "result", response: reply, usage: { inputTokens: 80, outputTokens: 15 } }) + "\n");
	process.exit(0);
} else {
	process.stderr.write(`Unknown fake-agy args: ${args.join(" ")}\n`);
	process.exit(1);
}
