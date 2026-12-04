import { handleAgyControlAction, refreshAgyStatus } from "@/src/server";
import type { AgyAuthMethodId, AgyControlAction } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

const ALLOWED_AUTH_METHODS = new Set<AgyAuthMethodId>([
	"oauth-personal",
	"oauth-business",
	"terminal-login",
]);

function parseAction(body: unknown): AgyControlAction | null {
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;
	const rec = body as Record<string, unknown>;
	switch (rec.action) {
		case "check":
		case "install":
		case "update":
		case "cancel-login":
		case "logout":
			return { action: rec.action };
		case "set-binary-override":
			if (rec.path !== null && typeof rec.path !== "string") return null;
			return { action: "set-binary-override", path: rec.path };
		case "login":
			if (typeof rec.method !== "string" || !ALLOWED_AUTH_METHODS.has(rec.method as AgyAuthMethodId)) return null;
			return { action: "login", method: rec.method as AgyAuthMethodId };
		case "submit-code":
			if (typeof rec.code !== "string" || !rec.code.trim()) return null;
			return { action: "submit-code", code: rec.code };
		default:
			return null;
	}
}

/** Return current Antigravity CLI installation, version, and single-account auth status. */
export async function GET(request: Request) {
	const url = new URL(request.url);
	const force = url.searchParams.get("refresh") === "1";
	const status = await refreshAgyStatus({ force });
	return Response.json(status, { headers });
}

/** Execute an Antigravity CLI control action (install, update, set override, login, submit code, logout). */
export async function POST(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400, headers });
	}
	const action = parseAction(body);
	if (!action) {
		return Response.json({ error: "Invalid Antigravity control action" }, { status: 400, headers });
	}
	const status = await handleAgyControlAction(action);
	return Response.json(status, { headers });
}
