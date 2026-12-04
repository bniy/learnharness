/**
 * Antigravity CLI (`agy`) contracts — shared between browser shell and server.
 *
 * Pure types + constants only (no Node imports). LearnHarness delegates all
 * execution, authentication, session compaction, and model access to the
 * unmodified official `agy` CLI (`agy acp` for interactive sessions and
 * `agy -p` for headless background workers) in compliance with Section 6 of
 * the Google Antigravity Additional Terms of Service.
 */

export const AGY_PROVIDER = "antigravity" as const;
export const AGY_API = "antigravity-acp" as const;

/** Minimum `agy` CLI version required by LearnHarness (supports ACP v1,
 *  custom agents, headless stream-json, and terminal login). */
export const AGY_MINIMUM_VERSION = "1.5.14";

/** Honest ACP clientInfo identity — never spoofed to an IDE name. */
export const AGY_ACP_CLIENT_INFO = Object.freeze({
	name: "learnharness",
	title: "LearnHarness",
} as const);

/** Supported single-account ACP authentication methods. LearnHarness never
 *  reads, stores, proxies, or rotates Google OAuth tokens. */
export type AgyAuthMethodId = "oauth-personal" | "oauth-business" | "terminal-login";

export interface AgyAuthMethod {
	id: AgyAuthMethodId;
	name: string;
	description?: string;
}

export type AgyBinarySource = "managed" | "override" | "path" | "none";

export type AgyInstallState =
	| "not-installed"
	| "installing"
	| "meets-minimum"
	| "update-required"
	| "version-unchecked"
	| "error";

export type AgyAuthState =
	| "unknown"
	| "unauthenticated"
	| "authenticating"
	| "awaiting-code"
	| "authenticated"
	| "error";

export interface AgyTerminalLoginPrompt {
	/** Authorization URL printed by `agy` for the user to open in their browser. */
	authUrl: string;
	/** Optional instructions from the CLI. */
	message?: string;
}

export interface AgyStatus {
	binarySource: AgyBinarySource;
	binaryPath: string | null;
	binaryOverride: string | null;
	installState: AgyInstallState;
	version: string | null;
	minimumVersion: string;
	installError?: string | null;
	authState: AgyAuthState;
	authMethods: AgyAuthMethod[];
	terminalPrompt?: AgyTerminalLoginPrompt | null;
	authError?: string | null;
}

export type AgyControlAction =
	| { action: "check" }
	| { action: "install" }
	| { action: "update" }
	| { action: "set-binary-override"; path: string | null }
	| { action: "login"; method: AgyAuthMethodId }
	| { action: "submit-code"; code: string }
	| { action: "cancel-login" }
	| { action: "logout" };

export function isAgyReady(status: AgyStatus | null | undefined): boolean {
	return Boolean(
		status &&
			status.binaryPath &&
			status.installState === "meets-minimum" &&
			status.authState === "authenticated",
	);
}
