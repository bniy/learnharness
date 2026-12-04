/**
 * Managed Antigravity CLI (`agy`) runtime discovery, version checking, and
 * official installer orchestration.
 *
 * Google ToS Section 6 compliance:
 * - LearnHarness NEVER downloads unofficial wrappers, patches binaries, or
 *   reads/stores/proxies Google OAuth tokens.
 * - Managed installation executes Google's official CLI installer into
 *   LearnHarness's private runtime directory (`LH_DATA_DIR/runtime/agy`).
 * - Users may optionally configure a local `agy` executable override, or
 *   LearnHarness discovers an already-installed `agy` on `PATH`.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	AGY_MINIMUM_VERSION,
	type AgyBinarySource,
	type AgyInstallState,
} from "../../core/contracts/agy.ts";

export const AGY_INSTALL_SCRIPT_UNIX = "https://antigravity.google/cli/install.sh";
export const AGY_INSTALL_SCRIPT_WINDOWS = "https://antigravity.google/cli/install.ps1";

const VERSION_PROBE_TIMEOUT_MS = 5_000;

export interface AgyBinaryResolution {
	source: AgyBinarySource;
	path: string | null;
}

export interface AgyInstallationStatus {
	source: AgyBinarySource;
	binaryPath: string | null;
	state: AgyInstallState;
	version: string | null;
	minimumVersion: string;
	error?: string | null;
}

export type ReadAgyVersion = (binaryPath: string) => Promise<string | null>;

function isExecutableFile(candidate: string): boolean {
	try {
		const stat = fs.statSync(candidate);
		if (!stat.isFile()) return false;
		if (process.platform !== "win32") {
			fs.accessSync(candidate, fs.constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

function expandHome(raw: string): string {
	if (raw === "~") return os.homedir();
	if (raw.startsWith("~/") || raw.startsWith("~\\")) {
		return path.join(os.homedir(), raw.slice(2));
	}
	return raw;
}

function managedBinaryCandidates(runtimeDir: string): string[] {
	const exe = process.platform === "win32" ? "agy.exe" : "agy";
	return [
		path.join(runtimeDir, "bin", exe),
		path.join(runtimeDir, exe),
		path.join(runtimeDir, ".local", "bin", exe),
	];
}

function commonSystemCandidates(): string[] {
	const home = os.homedir();
	if (process.platform === "win32") {
		const localAppData = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
		return [
			path.join(localAppData, "agy", "bin", "agy.exe"),
			path.join(localAppData, "Programs", "agy", "agy.exe"),
			path.join(home, ".local", "bin", "agy.exe"),
		];
	}
	return [
		path.join(home, ".local", "bin", "agy"),
		path.join(home, ".antigravity", "bin", "agy"),
		"/usr/local/bin/agy",
		"/opt/homebrew/bin/agy",
		"/opt/antigravity/bin/agy",
	];
}

function findOnPath(): string | null {
	const pathEnv = process.env.PATH ?? "";
	const dirs = pathEnv.split(path.delimiter).filter(Boolean);
	const names = process.platform === "win32" ? ["agy.exe"] : ["agy"];
	for (const dir of dirs) {
		for (const name of names) {
			const candidate = path.join(/* turbopackIgnore: true */ dir, name);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	for (const candidate of commonSystemCandidates()) {
		if (isExecutableFile(candidate)) return candidate;
	}
	return null;
}

/**
 * Resolve the `agy` binary to run.
 * Priority:
 *   1. `LH_AGY_BIN` environment variable (test seam & headless container override)
 *   2. User-configured `binaryOverride` in Settings → Antigravity (if set, NEVER silently falls back)
 *   3. LearnHarness's managed installation in `runtimeDir`
 *   4. System `PATH` / standard user install locations
 */
export function resolveAgyBinary(options: {
	runtimeDir: string;
	binaryOverride?: string | null;
}): AgyBinaryResolution {
	const envBin = process.env.LH_AGY_BIN?.trim();
	if (envBin) {
		const resolved = path.resolve(expandHome(envBin));
		return isExecutableFile(resolved)
			? { source: "override", path: resolved }
			: { source: "none", path: null };
	}

	if (options.binaryOverride && options.binaryOverride.trim()) {
		const resolved = path.resolve(expandHome(options.binaryOverride.trim()));
		return isExecutableFile(resolved)
			? { source: "override", path: resolved }
			: { source: "none", path: null };
	}

	for (const candidate of managedBinaryCandidates(options.runtimeDir)) {
		if (isExecutableFile(candidate)) {
			return { source: "managed", path: candidate };
		}
	}

	const pathBin = findOnPath();
	if (pathBin) {
		return { source: "path", path: pathBin };
	}

	return { source: "none", path: null };
}

/** Parse a semantic `x.y.z` version from `agy --version` output. */
export function parseAgyVersion(output: string): string | null {
	const match = /(\d+\.\d+\.\d+)/.exec(output);
	return match ? match[1]! : null;
}

export function compareSemver(a: string, b: string): number {
	const pa = a.split(".").map((n) => Number.parseInt(n, 10));
	const pb = b.split(".").map((n) => Number.parseInt(n, 10));
	for (let i = 0; i < 3; i++) {
		const da = pa[i] ?? 0;
		const db = pb[i] ?? 0;
		if (da > db) return 1;
		if (da < db) return -1;
	}
	return 0;
}

export async function readAgyVersion(binaryPath: string): Promise<string | null> {
	return new Promise<string | null>((resolve) => {
		let settled = false;
		const finish = (value: string | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		let stdout = "";
		let stderr = "";
		let child;
		try {
			child = spawn(binaryPath, ["--version"], {
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch {
			finish(null);
			return;
		}
		const timer = setTimeout(() => {
			try { child.kill("SIGKILL"); } catch { /* ignore */ }
			finish(null);
		}, VERSION_PROBE_TIMEOUT_MS);

		child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
		child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
		child.on("error", () => finish(null));
		child.on("close", (code) => {
			if (code !== 0) {
				finish(null);
				return;
			}
			finish(parseAgyVersion(`${stdout}\n${stderr}`));
		});
	});
}

export async function inspectAgyInstallation(
	options: { runtimeDir: string; binaryOverride?: string | null },
	readVersion: ReadAgyVersion = readAgyVersion,
): Promise<AgyInstallationStatus> {
	const resolved = resolveAgyBinary(options);
	if (!resolved.path) {
		const overrideMissing = Boolean(options.binaryOverride?.trim());
		return {
			source: resolved.source,
			binaryPath: null,
			state: "not-installed",
			version: null,
			minimumVersion: AGY_MINIMUM_VERSION,
			error: overrideMissing
				? `Configured binary override was not found or is not executable: ${options.binaryOverride}`
				: null,
		};
	}

	const version = await readVersion(resolved.path);
	if (!version) {
		return {
			source: resolved.source,
			binaryPath: resolved.path,
			state: "version-unchecked",
			version: null,
			minimumVersion: AGY_MINIMUM_VERSION,
			error: "Could not verify Antigravity CLI version (`agy --version`).",
		};
	}

	if (compareSemver(version, AGY_MINIMUM_VERSION) < 0) {
		return {
			source: resolved.source,
			binaryPath: resolved.path,
			state: "update-required",
			version,
			minimumVersion: AGY_MINIMUM_VERSION,
			error: `Antigravity CLI ${version} is older than required ${AGY_MINIMUM_VERSION}.`,
		};
	}

	return {
		source: resolved.source,
		binaryPath: resolved.path,
		state: "meets-minimum",
		version,
		minimumVersion: AGY_MINIMUM_VERSION,
		error: null,
	};
}

/**
 * Install the official unmodified `agy` CLI into `runtimeDir` using Google's
 * official CLI installer script. Isolates `HOME` / install prefix during the
 * install step so the user's shell rc files are never modified.
 */
export async function installManagedAgy(runtimeDir: string, signal?: AbortSignal): Promise<void> {
	fs.mkdirSync(path.join(runtimeDir, "bin"), { recursive: true });
	if (process.platform === "win32") {
		await runInstallCommand(
			"powershell.exe",
			["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm ${AGY_INSTALL_SCRIPT_WINDOWS} | iex`],
			{
				...process.env,
				USERPROFILE: runtimeDir,
				LOCALAPPDATA: runtimeDir,
				AGY_INSTALL_DIR: path.join(runtimeDir, "bin"),
			},
			runtimeDir,
			signal,
		);
	} else {
		const hasCurl = spawnSync("which", ["curl"], { stdio: "ignore" }).status === 0;
		if (!hasCurl) throw new Error("Installing Antigravity CLI requires `curl` on PATH.");
		await runInstallCommand(
			"bash",
			["-c", `curl -fsSL ${AGY_INSTALL_SCRIPT_UNIX} | bash`],
			{
				...process.env,
				HOME: runtimeDir,
				XDG_BIN_HOME: path.join(runtimeDir, "bin"),
				AGY_INSTALL_DIR: path.join(runtimeDir, "bin"),
			},
			runtimeDir,
			signal,
		);
	}
}

/** Update an existing `agy` binary via its built-in `agy update` subcommand. */
export async function updateAgyBinary(binaryPath: string, signal?: AbortSignal): Promise<void> {
	await runInstallCommand(binaryPath, ["update"], process.env, path.dirname(binaryPath), signal);
}

function runInstallCommand(
	cmd: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	cwd: string,
	signal?: AbortSignal,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Operation aborted"));
			return;
		}
		const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		let stderr = "";
		let stdout = "";
		const onAbort = () => {
			try { child.kill("SIGTERM"); } catch { /* ignore */ }
			reject(new Error("Operation aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
		child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
		child.on("error", (err) => {
			signal?.removeEventListener("abort", onAbort);
			reject(err);
		});
		child.on("close", (code) => {
			signal?.removeEventListener("abort", onAbort);
			if (code === 0) resolve();
			else reject(new Error((stderr || stdout || `Command exited with code ${code}`).trim()));
		});
	});
}
