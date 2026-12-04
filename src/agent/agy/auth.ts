/**
 * Single-account authentication & dynamic model catalog discovery for `agy`.
 *
 * Google ToS Section 6 compliance:
 * - Authentication is performed exclusively through `agy`'s own official
 *   ACP `authenticate` RPC (`oauth-personal`, `oauth-business`) or interactive
 *   `agy acp --login` terminal code flow.
 * - LearnHarness NEVER reads, stores, copies, proxies, or rotates OAuth tokens.
 * - Only one Google account session exists on the host `agy` keyring; no
 *   multi-account vault or rotation is offered.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as os from "node:os";
import type { Model, ThinkingLevel, ThinkingLevelMap } from "../../core/agent-types.ts";
import {
	AGY_API,
	AGY_PROVIDER,
	type AgyAuthMethod,
	type AgyAuthMethodId,
	type AgyAuthState,
	type AgyTerminalLoginPrompt,
} from "../../core/contracts/agy.ts";
import {
	ACP_AUTH_REQUIRED_CODE,
	AcpRpcError,
	AgyAcpClient,
	type AcpModelOption,
	type SpawnAcpProcess,
} from "./acp-client.ts";

const DEFAULT_AUTH_METHODS: AgyAuthMethod[] = [
	{ id: "oauth-personal", name: "Sign in with Google", description: "Personal Google Account (Free, Pro, or Ultra)" },
	{ id: "oauth-business", name: "Sign in with Gemini Enterprise", description: "Google Cloud / Enterprise account" },
	{ id: "terminal-login", name: "Sign in with authorization code", description: "Paste a browser sign-in code (for SSH / remote servers)" },
];

function buildThinkingLevelMap(efforts: readonly ThinkingLevel[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
	for (const level of efforts) {
		map[level] = level;
	}
	if (!efforts.some((e) => map[e])) {
		map.low = "low";
		map.medium = "medium";
		map.high = "high";
	}
	return map;
}

export function acpOptionToModel(opt: AcpModelOption): Model {
	return {
		id: opt.id,
		name: opt.name,
		api: AGY_API,
		provider: AGY_PROVIDER,
		reasoning: opt.reasoning,
		input: ["text", "image"],
		// Placeholder zeros required by internal Model shape; server/UI treat Antigravity CLI as unpriced.
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		thinkingLevelMap: opt.reasoning ? buildThinkingLevelMap(opt.supportedEfforts) : { off: "off" },
		contextWindow: opt.contextWindow,
		maxTokens: opt.maxTokens,
	};
}

/** Parse `agy models` plain-text or JSON output when probing outside an ACP session. */
export function parseAgyModelsCliOutput(stdout: string): AcpModelOption[] {
	const trimmed = stdout.trim();
	if (!trimmed) return [];
	if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			const arr = Array.isArray(parsed)
				? parsed
				: parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).models)
					? ((parsed as Record<string, unknown>).models as unknown[])
					: [];
			return arr
				.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
				.map((item) => ({
					id: String(item.id ?? item.modelId ?? "").trim(),
					name: String(item.name ?? item.label ?? item.id ?? "").trim(),
					reasoning: item.reasoning !== false,
					supportedEfforts: ["low", "medium", "high", "xhigh", "max"] as ThinkingLevel[],
					contextWindow: typeof item.contextWindow === "number" ? item.contextWindow : null,
					maxTokens: typeof item.maxTokens === "number" ? item.maxTokens : null,
				}))
				.filter((m) => Boolean(m.id));
		} catch {
			// Fall through to line parser
		}
	}

	const models: AcpModelOption[] = [];
	for (const rawLine of trimmed.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || /^[-=]+$/.test(line) || /^(id|model|available models)/i.test(line)) continue;
		const cleaned = line.replace(/^[●*•-]\s*/, "").trim();
		const parts = cleaned.split(/\s{2,}|\t+/);
		const id = parts[0]?.trim() ?? "";
		if (!id || id.includes(" ")) continue;
		const name = parts[1]?.trim() || id;
		if (!models.some((m) => m.id === id)) {
			models.push({
				id,
				name,
				reasoning: true,
				supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
				contextWindow: null,
				maxTokens: null,
			});
		}
	}
	return models;
}

export interface AgyProbeSnapshot {
	authState: AgyAuthState;
	authMethods: AgyAuthMethod[];
	models: Model[];
	authError?: string | null;
}

/**
 * Probe authentication status and available models via an ephemeral `agy acp` handshake.
 */
export async function probeAgyAuthAndCatalog(options: {
	binaryPath: string;
	cwd?: string;
	spawnProcess?: SpawnAcpProcess;
}): Promise<AgyProbeSnapshot> {
	const cwd = options.cwd ?? os.tmpdir();
	const client = new AgyAcpClient({
		binaryPath: options.binaryPath,
		cwd,
		spawnProcess: options.spawnProcess,
	});
	try {
		const init = await client.initialize();
		const authMethods = init.authMethods.length > 0 ? init.authMethods : DEFAULT_AUTH_METHODS;
		try {
			const session = await client.createSession({ cwd });
			let models = session.models.map(acpOptionToModel);
			if (models.length === 0) {
				const cliModels = await readAgyModelsSubcommand(options.binaryPath, options.spawnProcess);
				models = cliModels.map(acpOptionToModel);
			}
			return {
				authState: "authenticated",
				authMethods,
				models,
				authError: null,
			};
		} catch (err) {
			if (err instanceof AcpRpcError && (err.code === ACP_AUTH_REQUIRED_CODE || /auth/i.test(err.message))) {
				return {
					authState: "unauthenticated",
					authMethods,
					models: [],
					authError: null,
				};
			}
			return {
				authState: "error",
				authMethods,
				models: [],
				authError: err instanceof Error ? err.message : String(err),
			};
		}
	} catch (err) {
		return {
			authState: "error",
			authMethods: DEFAULT_AUTH_METHODS,
			models: [],
			authError: err instanceof Error ? err.message : String(err),
		};
	} finally {
		await client.close();
	}
}

async function readAgyModelsSubcommand(
	binaryPath: string,
	spawnProcess?: SpawnAcpProcess,
): Promise<AcpModelOption[]> {
	return new Promise<AcpModelOption[]>((resolve) => {
		const spawnFn = spawnProcess ?? ((bin, args, opts) =>
			spawn(bin, args, { ...opts, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
		let stdout = "";
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawnFn(binaryPath, ["models"], { cwd: os.tmpdir(), env: process.env });
		} catch {
			resolve([]);
			return;
		}
		const timer = setTimeout(() => {
			try { child.kill("SIGKILL"); } catch { /* ignore */ }
			resolve([]);
		}, 5_000);
		child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
		child.on("error", () => {
			clearTimeout(timer);
			resolve([]);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve(code === 0 ? parseAgyModelsCliOutput(stdout) : []);
		});
	});
}

export interface ActiveTerminalLogin {
	prompt: AgyTerminalLoginPrompt;
	submitCode(code: string): Promise<void>;
	cancel(): void;
}

/**
 * Start a browser-based ACP login (`oauth-personal` or `oauth-business`).
 */
export async function runAcpAuthenticate(options: {
	binaryPath: string;
	method: Exclude<AgyAuthMethodId, "terminal-login">;
	signal?: AbortSignal;
	spawnProcess?: SpawnAcpProcess;
}): Promise<void> {
	const client = new AgyAcpClient({
		binaryPath: options.binaryPath,
		cwd: os.tmpdir(),
		spawnProcess: options.spawnProcess,
	});
	const onAbort = () => { void client.close(); };
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		await client.initialize();
		await client.authenticate(options.method);
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
		await client.close();
	}
}

/**
 * Start `agy acp --login` for remote/SSH environments where a local browser
 * cannot open directly: captures the printed authorization URL and lets the
 * user submit the resulting one-time authorization code to `agy`'s stdin.
 */
export function startTerminalLogin(options: {
	binaryPath: string;
	spawnProcess?: SpawnAcpProcess;
}): Promise<ActiveTerminalLogin> {
	const spawnFn = options.spawnProcess ?? ((bin, args, opts) =>
		spawn(bin, args, { ...opts, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));

	return new Promise<ActiveTerminalLogin>((resolve, reject) => {
		const child = spawnFn(options.binaryPath, ["acp", "--login"], {
			cwd: os.tmpdir(),
			env: process.env,
		});

		let combinedOutput = "";
		let resolvedPrompt = false;
		let exitPromiseResolve: (() => void) | null = null;
		let exitPromiseReject: ((err: Error) => void) | null = null;

		const exitPromise = new Promise<void>((res, rej) => {
			exitPromiseResolve = res;
			exitPromiseReject = rej;
		});

		const checkUrl = () => {
			if (resolvedPrompt) return;
			const urlMatch = /(https:\/\/[^\s"'<>]+)/.exec(combinedOutput);
			if (urlMatch) {
				resolvedPrompt = true;
				clearTimeout(startupTimer);
				resolve({
					prompt: {
						authUrl: urlMatch[1]!,
						message: "Open this URL in your browser, complete Google sign-in, and paste the authorization code below.",
					},
					submitCode: async (code: string) => {
						const trimmed = code.trim();
						if (!trimmed) throw new Error("Authorization code cannot be empty.");
						child.stdin.write(`${trimmed}\n`);
						await exitPromise;
					},
					cancel: () => {
						try { child.kill("SIGTERM"); } catch { /* ignore */ }
					},
				});
			}
		};

		const onChunk = (chunk: Buffer) => {
			combinedOutput += chunk.toString("utf8");
			checkUrl();
		};
		child.stdout.on("data", onChunk);
		child.stderr.on("data", onChunk);

		const startupTimer = setTimeout(() => {
			if (!resolvedPrompt) {
				try { child.kill("SIGTERM"); } catch { /* ignore */ }
				reject(new Error("Timed out waiting for authorization URL from `agy acp --login`."));
			}
		}, 15_000);

		child.on("error", (err) => {
			clearTimeout(startupTimer);
			if (!resolvedPrompt) reject(err);
			else exitPromiseReject?.(err);
		});

		child.on("close", (code) => {
			clearTimeout(startupTimer);
			if (!resolvedPrompt) {
				reject(new Error((combinedOutput || `agy acp --login exited with code ${code}`).trim()));
			} else if (code === 0) {
				exitPromiseResolve?.();
			} else {
				exitPromiseReject?.(new Error((combinedOutput || `Sign-in failed (exit code ${code})`).trim()));
			}
		});
	});
}

/**
 * Sign out of the active `agy` profile via `agy -p "/logout"`.
 */
export async function logoutAgy(options: {
	binaryPath: string;
	spawnProcess?: SpawnAcpProcess;
}): Promise<void> {
	const spawnFn = options.spawnProcess ?? ((bin, args, opts) =>
		spawn(bin, args, { ...opts, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
	await new Promise<void>((resolve, reject) => {
		const child = spawnFn(options.binaryPath, ["-p", "/logout"], {
			cwd: os.tmpdir(),
			env: process.env,
		});
		let stderr = "";
		child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error((stderr || `Logout failed with exit code ${code}`).trim()));
		});
	});
}
