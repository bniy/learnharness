import * as fs from "node:fs";
import * as path from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model, type ThinkingLevel, type Usage } from "../core/agent-types.ts";
import { AGY_API, AGY_PROVIDER, isAgyReady } from "../core/contracts/agy.ts";
import type { PluginCallPurpose, PluginModelSpec } from "../core/plugin-agents.ts";
import type { PluginInference, PluginInferenceOptions } from "../core/plugins.ts";
import type { ModelCatalogResponse } from "../core/contracts/models.ts";
import { providerKeyMissing } from "../core/settings.ts";
import { validatePluginInferenceOptions as optionsFor } from "../core/plugin-validation.ts";

export interface PluginAgyEngine {
	binaryPath: string;
	model: Model<Api>;
	thinkingLevel: ThinkingLevel;
}

export interface PluginInferenceDeps {
	catalog(): ModelCatalogResponse | Promise<ModelCatalogResponse>;
	agyReady(): { ready: boolean; binaryPath: string | null } | Promise<{ ready: boolean; binaryPath: string | null }>;
	modelForId(id: string): Model<Api> | undefined;
}

export interface PluginInferenceAdapter {
	inference: PluginInference;
	engineFor(model: PluginModelSpec, purpose: PluginCallPurpose, options?: PluginInferenceOptions): Promise<PluginAgyEngine>;
	onUsage(model: PluginModelSpec, usage: Usage): void;
}

const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
function abortError(): Error {
	return new DOMException("Plugin inference cancelled or disabled", "AbortError");
}
function check(signal: AbortSignal): void {
	if (signal.aborted) throw abortError();
}

async function bounded<T>(value: PromiseLike<T> | T, signal: AbortSignal): Promise<T> {
	check(signal);
	let abort!: () => void;
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () => reject(abortError());
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		return await Promise.race([Promise.resolve(value), cancelled]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

function modelSpec(value: PluginModelSpec): PluginModelSpec {
	if (!value || typeof value.provider !== "string" || !value.provider.trim() || typeof value.id !== "string" || !value.id.trim()) {
		throw new Error("An explicit model provider and id are required");
	}
	if (value.thinkingLevel !== undefined && !levels.includes(value.thinkingLevel)) {
		throw new Error("Invalid model thinkingLevel");
	}
	return {
		provider: value.provider,
		id: value.id,
		...(value.thinkingLevel === undefined ? {} : { thinkingLevel: value.thinkingLevel }),
	};
}

function purposeOf(purpose: PluginCallPurpose): PluginCallPurpose {
	if (purpose !== "user" && purpose !== "background") {
		throw new Error("Explicit inference purpose must be user or background");
	}
	return purpose;
}

/**
 * Plugin inference adapter (Antigravity CLI backend).
 * Exposes `catalog()` only on `ctx.inference` — raw `stream`/`complete` are
 * intentionally omitted so plugins always run through managed `ctx.workers`
 * (`agy -p`) or `ctx.agents` (`agy acp`).
 */
export function createPluginInference(
	{ signal, dataDirectory }: { signal: AbortSignal; dataDirectory: string },
	injected?: PluginInferenceDeps,
): PluginInferenceAdapter {
	const directory = path.resolve(/* turbopackIgnore: true */ dataDirectory);
	let defaults: Promise<PluginInferenceDeps> | undefined;
	const dependencies = (): Promise<PluginInferenceDeps> => {
		check(signal);
		if (injected) return Promise.resolve(injected);
		return (defaults ??= Promise.all([import("./model-catalog.ts"), import("./agy.ts")]).then(
			([catalog, agy]) => ({
				catalog: catalog.modelCatalog,
				agyReady: () => {
					const st = agy.getAgyStatus();
					return { ready: isAgyReady(st), binaryPath: st.binaryPath };
				},
				modelForId: (id: string) => agy.getAgyCatalogModels().find((m) => m.id === id),
			}),
		));
	};

	const catalog = async (caller = signal) => {
		const deps = await bounded(dependencies(), caller);
		return structuredClone(await bounded(deps.catalog(), caller));
	};

	const onUsage = (model: PluginModelSpec, usage: Usage) => {
		if (signal.aborted) return;
		const spec = modelSpec(model);
		const row = {
			timestamp: new Date().toISOString(),
			model: spec,
			usage: {
				input: usage.input,
				output: usage.output,
				cacheRead: usage.cacheRead,
				cacheWrite: usage.cacheWrite,
				totalTokens: usage.totalTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		fs.mkdirSync(directory, { recursive: true });
		fs.appendFileSync(path.join(/* turbopackIgnore: true */ directory, "usage.jsonl"), `${JSON.stringify(row)}\n`, { mode: 0o600 });
	};

	const engineFor = async (
		model: PluginModelSpec,
		purpose: PluginCallPurpose,
		options?: PluginInferenceOptions,
	): Promise<PluginAgyEngine> => {
		check(signal);
		optionsFor(options);
		const spec = modelSpec(model);
		purposeOf(purpose);
		const deps = await bounded(dependencies(), signal);
		const listing = await bounded(deps.catalog(), signal);
		if (!listing.providers.some((p) => p.id === spec.provider)) {
			throw new Error(`Unknown model provider: ${spec.provider}`);
		}
		const agy = await bounded(deps.agyReady(), signal);
		if (!agy.ready || !agy.binaryPath) {
			const missing = providerKeyMissing(spec.provider, []);
			throw Object.assign(new Error(missing.error), missing);
		}
		if (!listing.models.some((m) => m.provider === spec.provider && m.id === spec.id)) {
			throw new Error(`Selected model unavailable in host catalog: ${spec.provider}/${spec.id}`);
		}
		check(signal);
		const resolvedModel: Model<Api> = deps.modelForId(spec.id) ?? {
			id: spec.id,
			name: spec.id,
			api: AGY_API,
			provider: AGY_PROVIDER,
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		};
		return {
			binaryPath: agy.binaryPath,
			model: resolvedModel,
			thinkingLevel: clampThinkingLevel(spec.thinkingLevel, getSupportedThinkingLevels(resolvedModel)),
		};
	};

	return {
		inference: {
			catalog: () => catalog(),
		},
		engineFor,
		onUsage,
	};
}
