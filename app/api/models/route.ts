import { modelCatalog, providerKeyPresent, refreshConnectionCatalog, refreshGoogleModelCatalog, refreshModelCatalog } from "@/src/server";
import { AUTH_PROVIDER_KEYS, type ModelCatalogRefreshResponse } from "@/src/core";

const headers = { "Cache-Control": "no-store" };

/**
 * The model picker's data (model-control wave): pi-ai's configured-provider
 * catalog as client-safe DTOs — id/name/cost/context/modality plus each
 * model's supported thinking levels. Reads bundled and locally saved
 * metadata; the existing connection catalogs still refresh independently.
 */
export async function GET() {
	await refreshConnectionCatalog();
	return Response.json(modelCatalog(), { headers });
}

/** Explicit catalog refresh: contacts pi.dev and, when GEMINI_API_KEY is set,
 *  force-refreshes Google's /v1beta/models listing. */
export async function POST() {
	const [remote, google] = await Promise.allSettled([
		refreshModelCatalog(),
		refreshGoogleModelCatalog({ force: true }),
	]);
	if (remote.status === "rejected") {
		return Response.json({ error: "Model catalog refresh failed" }, { status: 502, headers });
	}
	let outcome = remote.value;
	if (google.status === "fulfilled") {
		if (google.value === "updated") outcome = "updated";
	} else if (outcome !== "updated") {
		const otherKeyed = AUTH_PROVIDER_KEYS.some(({ id }) => id !== "google" && providerKeyPresent(id));
		if (!otherKeyed) {
			return Response.json({ error: "Model catalog refresh failed" }, { status: 502, headers });
		}
	}
	return Response.json({ outcome, catalog: modelCatalog() } satisfies ModelCatalogRefreshResponse, { headers });
}
