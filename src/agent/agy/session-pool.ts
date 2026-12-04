/**
 * Persistent warm ACP session pool for interactive LearnHarness chats and side threads.
 *
 * Keeps an active `agy acp` subprocess + loopback MCP bridge warm for up to
 * 10 minutes of idle time so consecutive turns in the same lesson require zero
 * subprocess startup overhead. After idle expiry or server restart, the next
 * turn spawns a fresh `agy acp` subprocess and calls `session/resume` with the
 * persisted `acpSessionId` on `ChatRecord` / `SideChatThread`.
 *
 * Never replays transcripts: if `session/resume` fails with `ACP_SESSION_NOT_FOUND_CODE`
 * (`-32002`), the caller marks the session read-only per user design & ToS guardrails.
 */
import type { AgentTool } from "../../core/agent-types.ts";
import { ACP_SESSION_NOT_FOUND_CODE, AcpRpcError, AgyAcpClient, type SpawnAcpProcess } from "./acp-client.ts";
import { createAgyMcpBridge, type AgyMcpBridge } from "./mcp-server.ts";
import { createAgyWorkspace, type AgyCustomRoleId, type AgyWorkspaceHandle } from "./workspace.ts";

const IDLE_TIMEOUT_MS = 10 * 60_000;
const POOL_KEY = Symbol.for("lh.agy-acp-session-pool.v1");

export class AcpSessionMissingError extends Error {
	readonly sessionId: string;
	constructor(sessionId: string, causeMessage?: string) {
		super(causeMessage ?? `Antigravity CLI session "${sessionId}" is no longer available on this host.`);
		this.name = "AcpSessionMissingError";
		this.sessionId = sessionId;
	}
}

export interface ManagedAcpEntry {
	readonly key: string;
	readonly roleId: AgyCustomRoleId;
	readonly sessionId: string;
	readonly client: AgyAcpClient;
	readonly workspace: AgyWorkspaceHandle;
	readonly mcpBridge?: AgyMcpBridge;
	idleTimer?: ReturnType<typeof setTimeout>;
	inUse: boolean;
}

const poolGlobal = globalThis as typeof globalThis & { [POOL_KEY]?: Map<string, ManagedAcpEntry> };

function entries(): Map<string, ManagedAcpEntry> {
	return (poolGlobal[POOL_KEY] ??= new Map());
}

function clearIdleTimer(entry: ManagedAcpEntry): void {
	if (entry.idleTimer) {
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
	}
}

function scheduleIdleClose(entry: ManagedAcpEntry): void {
	clearIdleTimer(entry);
	entry.idleTimer = setTimeout(() => {
		if (!entry.inUse) {
			void evictAcpEntry(entry.key);
		}
	}, IDLE_TIMEOUT_MS);
	entry.idleTimer.unref?.();
}

export async function evictAcpEntry(key: string): Promise<void> {
	const map = entries();
	const entry = map.get(key);
	if (!entry) return;
	map.delete(key);
	clearIdleTimer(entry);
	await entry.client.close().catch(() => undefined);
	await entry.mcpBridge?.close().catch(() => undefined);
	await entry.workspace.cleanup().catch(() => undefined);
}

export async function closeAllAcpEntries(): Promise<void> {
	const keys = [...entries().keys()];
	await Promise.all(keys.map((k) => evictAcpEntry(k)));
}

export interface AcquireAcpSessionOptions {
	/** Pool key, e.g. `chat:<chatId>:<roleId>` or `side:<chatId>:<threadId>`. */
	poolKey: string;
	binaryPath: string;
	roleId: AgyCustomRoleId;
	description: string;
	instructions: string;
	tools?: readonly AgentTool<any>[];
	builtinTools?: readonly string[];
	/** Existing ACP `sessionId` to resume (`undefined` creates a new session via `session/new`). */
	existingSessionId?: string;
	spawnProcess?: SpawnAcpProcess;
}

export async function acquireAcpSession(options: AcquireAcpSessionOptions): Promise<{
	entry: ManagedAcpEntry;
	release: () => void;
}> {
	const map = entries();
	const existing = map.get(options.poolKey);

	if (
		existing &&
		!existing.client.isClosed &&
		existing.roleId === options.roleId &&
		(!options.existingSessionId || existing.sessionId === options.existingSessionId)
	) {
		clearIdleTimer(existing);
		existing.inUse = true;
		existing.workspace.updateInstructions(options.instructions);
		if (existing.mcpBridge && options.tools) {
			existing.mcpBridge.setTools(options.tools);
		}
		return {
			entry: existing,
			release: () => {
				existing.inUse = false;
				if (!existing.client.isClosed) scheduleIdleClose(existing);
				else void evictAcpEntry(existing.key);
			},
		};
	}

	if (existing) {
		await evictAcpEntry(options.poolKey);
	}

	const hasTools = Boolean(options.tools && options.tools.length > 0);
	const mcpBridge = hasTools ? await createAgyMcpBridge(options.tools!) : undefined;
	const workspace = createAgyWorkspace({
		roleId: options.roleId,
		description: options.description,
		instructions: options.instructions,
		builtinTools: options.builtinTools ?? [],
		mcpServers: mcpBridge ? [mcpBridge.spec] : undefined,
	});

	const client = new AgyAcpClient({
		binaryPath: options.binaryPath,
		cwd: workspace.directory,
		agentName: workspace.agentName,
		spawnProcess: options.spawnProcess,
		allowedBuiltinTools: new Set(options.builtinTools ?? []),
	});

	try {
		await client.initialize();
		let sessionId: string;
		const mcpSpecs = mcpBridge ? [mcpBridge.spec] : [];
		if (options.existingSessionId) {
			try {
				const resumed = await client.resumeSession({
					sessionId: options.existingSessionId,
					cwd: workspace.directory,
					mcpServers: mcpSpecs,
				});
				sessionId = resumed.sessionId;
			} catch (err) {
				if (err instanceof AcpRpcError && (err.code === ACP_SESSION_NOT_FOUND_CODE || /not found|trajectory/i.test(err.message))) {
					throw new AcpSessionMissingError(options.existingSessionId, err.message);
				}
				throw err;
			}
		} else {
			const created = await client.createSession({
				cwd: workspace.directory,
				mcpServers: mcpSpecs,
			});
			sessionId = created.sessionId;
		}

		const entry: ManagedAcpEntry = {
			key: options.poolKey,
			roleId: options.roleId,
			sessionId,
			client,
			workspace,
			mcpBridge,
			inUse: true,
		};
		map.set(options.poolKey, entry);

		return {
			entry,
			release: () => {
				entry.inUse = false;
				if (!entry.client.isClosed) scheduleIdleClose(entry);
				else void evictAcpEntry(entry.key);
			},
		};
	} catch (err) {
		await client.close().catch(() => undefined);
		await mcpBridge?.close().catch(() => undefined);
		await workspace.cleanup().catch(() => undefined);
		throw err;
	}
}
