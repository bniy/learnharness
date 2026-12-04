/**
 * The model catalog's server surface — backed exclusively by the dynamic
 * Antigravity CLI (`agy`) model list discovered from the user's authenticated
 * `agy` installation.
 *
 * Antigravity CLI handles billing/quota directly; every model reports
 * `cost: null` (rendered as `"Antigravity CLI"` in the UI).
 */
import {
	clampThinkingLevel,
	getSupportedThinkingLevels,
	type Model,
	type ThinkingLevel,
} from "../core/agent-types.ts";
import { AGY_PROVIDER } from "../core/contracts/agy.ts";
import type { ChatSettings } from "../core/contracts/chat.ts";
import type {
	CatalogDefaults,
	CatalogProvider,
	ModelCatalogEntry,
	ModelCatalogResponse,
	RolePins,
	SlotPins,
} from "../core/contracts/models.ts";
import type { EffectiveModelSpec, EffectiveSlot } from "../core/settings-resolution.ts";
import {
	BACKGROUND_MODEL_ROLES,
	MODEL_SLOTS,
	type BackgroundModelRole,
	type ModelSlotName,
	type ModelsSettings,
} from "../core/settings.ts";
import { getCachedAgyModels, isAgyReady, refreshAgyStatus } from "./agy.ts";
import { effectiveSettings } from "./stores.ts";

export type ModelDto = ModelCatalogEntry;

export async function refreshConnectionCatalog(): Promise<void> {
	await refreshAgyStatus();
}

export function connectionModel(provider: string, id: string): Model | undefined {
	if (provider !== AGY_PROVIDER) return undefined;
	return getCachedAgyModels().find((m) => m.id === id);
}

export function catalogDefaultsFor(strong: EffectiveSlot | null): CatalogDefaults | null {
	const model = strong ? { provider: strong.provider, id: strong.id } : undefined;
	if (!model) return null;
	const level = strong?.thinkingLevel;
	return {
		model,
		...(level !== undefined ? { thinkingLevel: level } : {}),
	};
}

export function catalogDefaults(): CatalogDefaults | null {
	return catalogDefaultsFor(effectiveSettings().models.strong);
}

export function rolePinsFor(
	models: Record<BackgroundModelRole, EffectiveModelSpec | undefined>,
): RolePins {
	const pins = {} as RolePins;
	for (const role of BACKGROUND_MODEL_ROLES) {
		const spec = models[role];
		pins[role] = spec
			? {
					model: { provider: spec.provider, id: spec.id },
					...(spec.thinkingLevel !== undefined ? { thinkingLevel: spec.thinkingLevel } : {}),
				}
			: null;
	}
	return pins;
}

export function catalogRolePins(): RolePins {
	return rolePinsFor(effectiveSettings().agent.models);
}

export function catalogSlots(): SlotPins {
	const slots = effectiveSettings().models;
	const pins = {} as SlotPins;
	for (const name of ["strong", "cheap", "vision"] as const) {
		const slot: EffectiveSlot | null = slots[name];
		pins[name] = slot
			? {
					model: { provider: slot.provider, id: slot.id },
					...(slot.thinkingLevel !== undefined ? { thinkingLevel: slot.thinkingLevel } : {}),
					...(slot.cacheRetention !== undefined ? { cacheRetention: slot.cacheRetention } : {}),
				}
			: null;
	}
	return pins;
}

export function catalogProviders(): CatalogProvider[] {
	return [
		{
			id: AGY_PROVIDER,
			envVar: "",
			keyPresent: isAgyReady(),
		},
	];
}

export function toModelDto(model: Model): ModelDto {
	return {
		id: model.id,
		name: model.name,
		provider: model.provider,
		reasoning: model.reasoning,
		input: [...model.input],
		supportedLevels: getSupportedThinkingLevels(model),
		cost: null,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

export function catalogContextLimits(): Map<string, number> {
	const index = new Map<string, number>();
	for (const model of getCachedAgyModels()) {
		if (typeof model.contextWindow === "number" && model.contextWindow > 0) {
			index.set(`${model.provider}:${model.id}`, model.contextWindow);
		}
	}
	return index;
}

export function modelCatalog(): ModelCatalogResponse {
	const models = getCachedAgyModels()
		.map(toModelDto)
		.sort((a, b) => a.id.localeCompare(b.id));
	return {
		models,
		defaults: catalogDefaults(),
		rolePins: catalogRolePins(),
		slots: catalogSlots(),
		providers: catalogProviders(),
	};
}

export type SettingsValidation =
	| { ok: true }
	| { ok: false; error: string; supported?: ThinkingLevel[] };

export function validateChatSettings(settings: ChatSettings): SettingsValidation {
	if (settings.model) {
		const { provider, id } = settings.model;
		if (provider !== AGY_PROVIDER) {
			return { ok: false, error: `Unknown provider "${provider}" — only "${AGY_PROVIDER}" is supported.` };
		}
		if (!connectionModel(provider, id)) {
			return { ok: false, error: `No model "${id}" in the ${provider} catalog` };
		}
	}
	return { ok: true };
}

export function validateModelsSettings(settings: ModelsSettings, stored?: ModelsSettings): SettingsValidation {
	for (const name of MODEL_SLOTS) {
		const slot = settings[name];
		if (!slot) continue;
		const previous = stored?.[name]?.model;
		if (slot.model && previous && slot.model.provider === previous.provider && slot.model.id === previous.id) continue;
		const verdict = validateSlotSpec(name, slot);
		if (!verdict.ok) return verdict;
	}
	return { ok: true };
}

function validateSlotSpec(
	_name: ModelSlotName,
	slot: { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel },
): SettingsValidation {
	if (slot.model) {
		const { provider, id } = slot.model;
		if (provider !== AGY_PROVIDER) {
			return { ok: false, error: `Unknown provider "${provider}" — only "${AGY_PROVIDER}" is supported.` };
		}
		if (!connectionModel(provider, id)) {
			return { ok: false, error: `No model "${id}" in the ${provider} catalog` };
		}
	}
	return { ok: true };
}

function clampLevelFor(provider: string, id: string, level: ThinkingLevel): ThinkingLevel {
	const model = connectionModel(provider, id);
	if (!model) return level;
	return clampThinkingLevel(level, getSupportedThinkingLevels(model));
}

export function clampModelsLevels(settings: ModelsSettings): ModelsSettings {
	const out: ModelsSettings = {};
	for (const name of MODEL_SLOTS) {
		const slot = settings[name];
		if (!slot?.model) continue;
		out[name] =
			slot.thinkingLevel !== undefined
				? {
						...slot,
						thinkingLevel: clampLevelFor(slot.model.provider, slot.model.id, slot.thinkingLevel),
					}
				: slot;
	}
	return out;
}

export function clampChatLevel(settings: ChatSettings, strong: EffectiveSlot | null): ChatSettings {
	if (settings.thinkingLevel === undefined) return settings;
	const provider = settings.model?.provider ?? strong?.provider;
	const id = settings.model?.id ?? strong?.id;
	if (!provider || !id) return settings;
	return { ...settings, thinkingLevel: clampLevelFor(provider, id, settings.thinkingLevel) };
}
