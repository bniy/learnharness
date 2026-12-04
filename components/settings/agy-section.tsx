"use client";

import { useCallback, useEffect, useState } from "react";
import { AGY_MINIMUM_VERSION, isAgyReady, type AgyControlAction, type AgyStatus } from "@/src/core";
import { notifySettingsSaved } from "@/components/settings-signal";
import { SettingsGroup, SettingsRow } from "./controls.tsx";

export interface AgySectionProps {
	compact?: boolean;
	onStatusChange?: (status: AgyStatus) => void;
}

export function AgySection({ compact = false, onStatusChange }: AgySectionProps) {
	const [status, setStatus] = useState<AgyStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [overrideDraft, setOverrideDraft] = useState("");
	const [codeDraft, setCodeDraft] = useState("");

	const load = useCallback(async () => {
		try {
			const res = await fetch("/api/agy");
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as { status: AgyStatus };
			setStatus(data.status);
			setOverrideDraft(data.status.binaryOverride ?? "");
			onStatusChange?.(data.status);
		} catch (err) {
			setError(err instanceof Error ? err.message : "Could not load Antigravity CLI status.");
		}
	}, [onStatusChange]);

	useEffect(() => {
		void load();
	}, [load]);

	const runAction = useCallback(
		async (action: AgyControlAction) => {
			setBusy(true);
			setError(null);
			try {
				const res = await fetch("/api/agy", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(action),
				});
				const data = (await res.json().catch(() => ({}))) as { status?: AgyStatus; error?: string };
				if (data.status) {
					setStatus(data.status);
					setOverrideDraft(data.status.binaryOverride ?? "");
					onStatusChange?.(data.status);
				}
				if (!res.ok) {
					setError(data.error ?? `Action failed (${res.status})`);
				} else {
					if (action.action === "submit-code") setCodeDraft("");
					notifySettingsSaved("agy");
					notifySettingsSaved("models");
				}
			} catch (err) {
				setError(err instanceof Error ? err.message : "Request failed.");
			} finally {
				setBusy(false);
			}
		},
		[onStatusChange],
	);

	if (!status) {
		return (
			<p className="px-1 py-2 text-xs text-muted-foreground" data-testid="agy-loading">
				Checking Antigravity CLI…
			</p>
		);
	}

	const ready = isAgyReady(status);
	const installed = status.binarySource !== "none" && status.installState !== "not-installed";
	const versionSupported = status.installState === "meets-minimum";

	const statusLabel = ready
		? "Ready"
		: !installed
			? "Not installed"
			: !versionSupported
				? `Outdated (< ${AGY_MINIMUM_VERSION})`
				: status.authState === "authenticating" || status.authState === "awaiting-code"
					? "Signing in…"
					: "Sign in required";

	return (
		<div className="flex flex-col gap-5" data-testid="agy-section">
			<SettingsGroup label={compact ? "Antigravity CLI" : "Runtime & Authentication"}>
				<SettingsRow
					label="Status"
					testid="agy-status-row"
					hint={
						status.binaryPath
							? `${status.version ? `v${status.version} · ` : ""}${status.binarySource} · ${status.binaryPath}`
							: `Requires Google Antigravity CLI >= ${AGY_MINIMUM_VERSION}`
					}
				>
					<span
						data-testid="agy-status-badge"
						className={`rounded-sm border px-2 py-0.5 font-ui text-xs ${
							ready ? "border-border bg-accent text-foreground" : "border-border text-muted-foreground"
						}`}
					>
						{statusLabel}
					</span>
				</SettingsRow>

				<SettingsRow
					label="Managed CLI"
					testid="agy-install-row"
					hint="Install or update the official unmodified Google Antigravity CLI binary."
				>
					<div className="flex items-center gap-2">
						<button
							type="button"
							data-testid="agy-install-button"
							disabled={busy}
							onClick={() => void runAction({ action: installed ? "update" : "install" })}
							className="rounded-sm border border-border bg-background px-3 py-1 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 disabled:opacity-40"
						>
							{busy ? "Working…" : installed ? "Update CLI" : "Install Antigravity CLI"}
						</button>
						<button
							type="button"
							data-testid="agy-refresh-button"
							disabled={busy}
							onClick={() => void runAction({ action: "check" })}
							className="rounded-sm border border-border bg-background px-2.5 py-1 font-ui text-xs text-muted-foreground transition-colors hover:border-muted-foreground/50 hover:text-foreground disabled:opacity-40"
						>
							Refresh
						</button>
					</div>
				</SettingsRow>

				{installed && versionSupported && (
					<SettingsRow
						label="Google Account"
						testid="agy-auth-row"
						hint="Single-account sign-in handled natively by the official Antigravity CLI. LearnHarness never reads or stores OAuth tokens."
					>
						<div className="flex flex-wrap items-center justify-end gap-2">
							{status.authState === "authenticated" ? (
								<button
									type="button"
									data-testid="agy-logout-button"
									disabled={busy}
									onClick={() => void runAction({ action: "logout" })}
									className="rounded-sm border border-border bg-background px-3 py-1 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 disabled:opacity-40"
								>
									Sign out
								</button>
							) : (
								<>
									<button
										type="button"
										data-testid="agy-login-personal"
										disabled={busy}
										onClick={() => void runAction({ action: "login", method: "oauth-personal" })}
										className="rounded-sm border border-border bg-background px-3 py-1 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50 disabled:opacity-40"
									>
										Sign in with Google
									</button>
									<button
										type="button"
										data-testid="agy-login-business"
										disabled={busy}
										onClick={() => void runAction({ action: "login", method: "oauth-business" })}
										className="rounded-sm border border-border bg-background px-2.5 py-1 font-ui text-xs text-muted-foreground transition-colors hover:border-muted-foreground/50 hover:text-foreground disabled:opacity-40"
									>
										Enterprise
									</button>
									<button
										type="button"
										data-testid="agy-login-terminal"
										disabled={busy}
										onClick={() => void runAction({ action: "login", method: "terminal-login" })}
										className="rounded-sm border border-border bg-background px-2.5 py-1 font-ui text-xs text-muted-foreground transition-colors hover:border-muted-foreground/50 hover:text-foreground disabled:opacity-40"
									>
										Auth code
									</button>
								</>
							)}
						</div>
					</SettingsRow>
				)}

				{status.terminalPrompt && (
					<div
						className="flex flex-col gap-2 rounded-sm border border-border bg-background/60 p-3 text-xs"
						data-testid="agy-pending-login"
					>
						<p className="text-foreground">
							Complete sign-in in your browser, then paste the authorization code below:
						</p>
						{status.terminalPrompt.authUrl && (
							<a
								href={status.terminalPrompt.authUrl}
								target="_blank"
								rel="noreferrer"
								className="break-all font-mono text-xs underline"
							>
								{status.terminalPrompt.authUrl}
							</a>
						)}
						<div className="flex items-center gap-2">
							<input
								type="text"
								value={codeDraft}
								onChange={(e) => setCodeDraft(e.target.value)}
								placeholder="Paste authorization code…"
								data-testid="agy-login-code-input"
								className="h-7 min-w-0 flex-1 rounded-sm border border-border bg-background px-2 font-mono text-xs text-foreground outline-none"
							/>
							<button
								type="button"
								data-testid="agy-login-code-submit"
								disabled={busy || !codeDraft.trim()}
								onClick={() => void runAction({ action: "submit-code", code: codeDraft.trim() })}
								className="rounded-sm border border-border bg-background px-3 py-1 font-ui text-xs text-foreground hover:border-muted-foreground/50 disabled:opacity-40"
							>
								Submit code
							</button>
						</div>
					</div>
				)}
			</SettingsGroup>

			{!compact && (
				<SettingsGroup label="Advanced">
					<SettingsRow
						label="Local binary path override"
						testid="agy-override-row"
						hint="Optional absolute path to a local agy binary. Leave blank to use the managed installation."
					>
						<div className="flex items-center gap-2">
							<input
								type="text"
								value={overrideDraft}
								onChange={(e) => setOverrideDraft(e.target.value)}
								placeholder="/usr/local/bin/agy"
								data-testid="agy-override-input"
								className="h-7 w-56 rounded-sm border border-border bg-background px-2 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground/50"
							/>
							<button
								type="button"
								data-testid="agy-override-save"
								disabled={busy}
								onClick={() =>
									void runAction({
										action: "set-binary-override",
										path: overrideDraft.trim() || null,
									})
								}
								className="rounded-sm border border-border bg-background px-2.5 py-1 font-ui text-xs text-foreground hover:border-muted-foreground/50 disabled:opacity-40"
							>
								Save
							</button>
						</div>
					</SettingsRow>
				</SettingsGroup>
			)}

			{(error || status.installError || status.authError) && (
				<p role="alert" data-testid="agy-error" className="text-xs text-error">
					{error ?? status.installError ?? status.authError}
				</p>
			)}
		</div>
	);
}
