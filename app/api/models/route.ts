import { modelCatalog, refreshAgyStatus } from "@/src/server";
import type { ModelCatalogRefreshResponse } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

/** Return the dynamic Antigravity CLI model catalog + resolved slots/rolePins. */
export async function GET() {
	await refreshAgyStatus();
	return Response.json(modelCatalog(), { headers });
}

/** Force-refresh the dynamic model catalog from the authenticated `agy` CLI. */
export async function POST() {
	const before = JSON.stringify(modelCatalog().models.map((m) => m.id));
	const status = await refreshAgyStatus({ force: true });
	const catalog = modelCatalog();
	const after = JSON.stringify(catalog.models.map((m) => m.id));
	const outcome = status.authState !== "authenticated"
		? "no-providers"
		: before !== after
			? "updated"
			: "unchanged";
	return Response.json({ outcome, catalog } satisfies ModelCatalogRefreshResponse, { headers });
}
