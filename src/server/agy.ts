/**
 * Server-side Antigravity CLI (`agy`) lifecycle manager.
 *
 * `globalThis`-anchored so every separately compiled Next.js route module
 * shares one installation/auth/catalog state.
 *
 * Responsibilities:
 * - Track managed `agy` CLI installation (`AGY_RUNTIME_DIR`) + optional user override.
 * - Orchestrate single-account ACP login (`oauth-personal`, `oauth-business`,
 *   `terminal-login` code submission) and logout.
 * - Cache the dynamic model catalog discovered from `agy acp` / `agy models`.
 * - Emit `"agy-changed"` on the server event bus when status changes.
 */
import { AGY_RUNTIME_DIR } from "../../config.ts";
import { emit } from "../core/events.ts";
import type { Model } from "../core/agent-types.ts";
import {
	AGY_MINIMUM_VERSION,
	type AgyAuthMethod,
	type AgyAuthMethodId,
	type AgyAuthState,
	type AgyControlAction,
	type AgyInstallState,
	type AgyStatus,
	type AgyTerminalLoginPrompt,
} from "../core/contracts/agy.ts";
import {
	inspectAgyInstallation,
	installManagedAgy,
	logoutAgy,
	probeAgyAuthAndCatalog,
	runAcpAuthenticate,
	startTerminalLogin,
	updateAgyBinary,
	type ActiveTerminalLogin,
	type SpawnAcpProcess,
} from "../agent/agy/index.ts";
import { settingsStore } from "../store/settings.ts";

interface AgyServerState {
	status: AgyStatus;
	models: Model[];
	probedAt: number;
	installing: boolean;
	authController: AbortController | null;
	terminalLogin: ActiveTerminalLogin | null;
	spawnProcess?: SpawnAcpProcess;
}

const STATE_KEY = Symbol.for("lh.agy-server-state.v1");
const stateGlobal = globalThis as typeof globalThis & { [STATE_KEY]?: AgyServerState };

function initialStatus(): AgyStatus {
	return {
		binarySource: "none",
		binaryPath: null,
		binaryOverride: settingsStore.readSettings()?.agy?.binaryOverride ?? null,
		installState: "not-installed",
		version: null,
		minimumVersion: AGY_MINIMUM_VERSION,
		installError: null,
		authState: "unknown",
		authMethods: [],
		terminalPrompt: null,
		authError: null,
	};
}

function state(): AgyServerState {
	return (stateGlobal[STATE_KEY] ??= {
		status: initialStatus(),
		models: [],
		probedAt: 0,
		installing: false,
		authController: null,
		terminalLogin: null,
	});
}

function notify(): void {
	emit("agy-changed", {});
}

/** Test seam: inject a synthetic `agy` spawner or reset state between tests. */
export function setAgyTestHooks(hooks: {
	spawnProcess?: SpawnAcpProcess;
	reset?: boolean;
}): void {
	if (hooks.reset) {
		stateGlobal[STATE_KEY] = {
			status: initialStatus(),
			models: [],
			probedAt: 0,
			installing: false,
			authController: null,
			terminalLogin: null,
			spawnProcess: hooks.spawnProcess,
		};
		return;
	}
	state().spawnProcess = hooks.spawnProcess;
}

export function getAgyStatusSnapshot(): AgyStatus {
	return structuredClone(state().status);
}

export const getAgyStatus = getAgyStatusSnapshot;

export function getCachedAgyModels(): Model[] {
	return [...state().models];
}

export const getAgyCatalogModels = getCachedAgyModels;

export function initializeAgy(): Promise<AgyStatus> {
	return refreshAgyStatus({ force: true });
}

export function isAgyReady(): boolean {
	const s = state().status;
	return Boolean(s.binaryPath && s.installState === "meets-minimum" && s.authState === "authenticated");
}

export function getAgyBinaryPath(): string | null {
	const s = state().status;
	if (s.binaryPath && s.installState === "meets-minimum") return s.binaryPath;
	return null;
}

/**
 * Refresh binary discovery, version check, authentication status, and dynamic model catalog.
 */
export async function refreshAgyStatus(options?: { force?: boolean }): Promise<AgyStatus> {
	const s = state();
	const now = Date.now();
	if (!options?.force && s.probedAt > 0 && now - s.probedAt < 5_000 && !s.installing) {
		return getAgyStatusSnapshot();
	}

	const binaryOverride = settingsStore.readSettings()?.agy?.binaryOverride ?? null;
	s.status.binaryOverride = binaryOverride;

	if (s.installing) {
		s.status.installState = "installing";
		return getAgyStatusSnapshot();
	}

	const install = await inspectAgyInstallation({
		runtimeDir: AGY_RUNTIME_DIR,
		binaryOverride,
	});

	s.status.binarySource = install.source;
	s.status.binaryPath = install.binaryPath;
	s.status.installState = install.state as AgyInstallState;
	s.status.version = install.version;
	s.status.minimumVersion = install.minimumVersion;
	s.status.installError = install.error ?? null;

	if (install.state !== "meets-minimum" || !install.binaryPath) {
		s.models = [];
		if (!s.terminalLogin && !s.authController) {
			s.status.authState = "unauthenticated";
			s.status.authMethods = [];
			s.status.authError = null;
		}
		s.probedAt = Date.now();
		notify();
		return getAgyStatusSnapshot();
	}

	if (s.terminalLogin || s.authController) {
		// Don't interrupt an active sign-in flow with a competing probe.
		s.probedAt = Date.now();
		return getAgyStatusSnapshot();
	}

	const probe = await probeAgyAuthAndCatalog({
		binaryPath: install.binaryPath,
		spawnProcess: s.spawnProcess,
	});
	s.status.authState = probe.authState as AgyAuthState;
	s.status.authMethods = probe.authMethods as AgyAuthMethod[];
	s.status.authError = probe.authError ?? null;
	s.status.terminalPrompt = null;
	s.models = probe.models;
	s.probedAt = Date.now();
	notify();
	return getAgyStatusSnapshot();
}

export async function handleAgyControlAction(action: AgyControlAction): Promise<AgyStatus> {
	const s = state();

	switch (action.action) {
		case "check":
			return refreshAgyStatus({ force: true });

		case "set-binary-override": {
			const trimmed = typeof action.path === "string" && action.path.trim() ? action.path.trim() : null;
			const current = settingsStore.readSettings() ?? { version: 1 };
			settingsStore.writeSettings({
				...current,
				agy: { ...(current.agy ?? {}), binaryOverride: trimmed },
			});
			s.status.binaryOverride = trimmed;
			return refreshAgyStatus({ force: true });
		}

		case "install": {
			if (s.installing) return getAgyStatusSnapshot();
			s.installing = true;
			s.status.installState = "installing";
			s.status.installError = null;
			notify();
			try {
				await installManagedAgy(AGY_RUNTIME_DIR);
			} catch (err) {
				s.status.installState = "error";
				s.status.installError = err instanceof Error ? err.message : String(err);
				s.installing = false;
				notify();
				return getAgyStatusSnapshot();
			}
			s.installing = false;
			return refreshAgyStatus({ force: true });
		}

		case "update": {
			if (s.installing) return getAgyStatusSnapshot();
			const bin = s.status.binaryPath;
			if (!bin) {
				return handleAgyControlAction({ action: "install" });
			}
			s.installing = true;
			s.status.installState = "installing";
			s.status.installError = null;
			notify();
			try {
				await updateAgyBinary(bin);
			} catch (err) {
				s.status.installState = "error";
				s.status.installError = err instanceof Error ? err.message : String(err);
				s.installing = false;
				notify();
				return getAgyStatusSnapshot();
			}
			s.installing = false;
			return refreshAgyStatus({ force: true });
		}

		case "login": {
			const bin = s.status.binaryPath;
			if (!bin || s.status.installState !== "meets-minimum") {
				s.status.authState = "error";
				s.status.authError = "Install Antigravity CLI before signing in.";
				notify();
				return getAgyStatusSnapshot();
			}
			cancelPendingLogin();
			s.status.authError = null;
			s.status.terminalPrompt = null;

			if (action.method === "terminal-login") {
				s.status.authState = "authenticating";
				notify();
				try {
					const active = await startTerminalLogin({
						binaryPath: bin,
						spawnProcess: s.spawnProcess,
					});
					s.terminalLogin = active;
					s.status.authState = "awaiting-code";
					s.status.terminalPrompt = active.prompt as AgyTerminalLoginPrompt;
					notify();
				} catch (err) {
					s.status.authState = "error";
					s.status.authError = err instanceof Error ? err.message : String(err);
					notify();
				}
				return getAgyStatusSnapshot();
			}

			// Browser OAuth via `agy acp` `authenticate` RPC (`oauth-personal` / `oauth-business`)
			const controller = new AbortController();
			s.authController = controller;
			s.status.authState = "authenticating";
			notify();
			try {
				await runAcpAuthenticate({
					binaryPath: bin,
					method: action.method as Exclude<AgyAuthMethodId, "terminal-login">,
					signal: controller.signal,
					spawnProcess: s.spawnProcess,
				});
				s.authController = null;
				return refreshAgyStatus({ force: true });
			} catch (err) {
				s.authController = null;
				if (controller.signal.aborted) {
					s.status.authState = "unauthenticated";
					s.status.authError = null;
				} else {
					s.status.authState = "error";
					s.status.authError = err instanceof Error ? err.message : String(err);
				}
				notify();
				return getAgyStatusSnapshot();
			}
		}

		case "submit-code": {
			const active = s.terminalLogin;
			if (!active) {
				s.status.authError = "No active authorization-code sign-in is in progress.";
				notify();
				return getAgyStatusSnapshot();
			}
			s.status.authState = "authenticating";
			s.status.authError = null;
			notify();
			try {
				await active.submitCode(action.code);
				s.terminalLogin = null;
				s.status.terminalPrompt = null;
				return refreshAgyStatus({ force: true });
			} catch (err) {
				s.terminalLogin = null;
				s.status.terminalPrompt = null;
				s.status.authState = "error";
				s.status.authError = err instanceof Error ? err.message : String(err);
				notify();
				return getAgyStatusSnapshot();
			}
		}

		case "cancel-login": {
			cancelPendingLogin();
			s.status.authState = "unauthenticated";
			s.status.authError = null;
			s.status.terminalPrompt = null;
			notify();
			return getAgyStatusSnapshot();
		}

		case "logout": {
			cancelPendingLogin();
			const bin = s.status.binaryPath;
			if (bin) {
				await logoutAgy({ binaryPath: bin, spawnProcess: s.spawnProcess }).catch(() => undefined);
			}
			s.models = [];
			s.status.authState = "unauthenticated";
			s.status.authError = null;
			s.status.terminalPrompt = null;
			notify();
			return getAgyStatusSnapshot();
		}
	}
}

function cancelPendingLogin(): void {
	const s = state();
	if (s.authController) {
		s.authController.abort();
		s.authController = null;
	}
	if (s.terminalLogin) {
		s.terminalLogin.cancel();
		s.terminalLogin = null;
	}
}
