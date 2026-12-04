/**
 * Client-safe token and session accounting folds for the Antigravity CLI backend.
 *
 * Antigravity CLI (`agy`) handles billing/entitlements directly under the user's
 * Google account. LearnHarness never estimates dollar prices; token totals and
 * cache hit rates fold cleanly and surface `"Antigravity CLI"` as the billing source.
 */
import { AGY_PROVIDER } from "./contracts/agy.ts";
import type { CallUsage, ChatRecord, JobRecord, TurnUsage } from "./contracts.ts";

export type CallPricer = (usage: Partial<CallUsage>, model: string) => number | null;

export interface SessionPricing {
	cost: number;
	unpriced: number;
	subscription?: number;
	subscriptionProviders?: string[];
	/** Derived at read time, keyed by the persisted turn's id. Never stored. */
	turnCosts: Record<string, number | null>;
}

export const unpricedCallPricer: CallPricer = () => null;
export const callCost: CallPricer = unpricedCallPricer;

export function subscriptionLabel(model: string | undefined): string | undefined {
	if (!model) return undefined;
	if (model.startsWith(`${AGY_PROVIDER}:`)) return "Antigravity CLI";
	return undefined;
}

export function isSubscriptionModel(model: string | undefined): boolean {
	return subscriptionLabel(model) !== undefined;
}

export function subscriptionLabels(models: readonly (string | undefined)[]): string[] {
	return [...new Set(models.flatMap((model) => {
		const label = subscriptionLabel(model);
		return label ? [label] : [];
	}))];
}

/** Absent stays absent. Long-cache precision is unknown if any write-bearing
 * step lacks the split; never silently turn that missing detail into zero. */
export function sumSteps(steps: readonly CallUsage[]): CallUsage {
	const sumIfAny = (vals: (number | undefined)[]): number | undefined =>
		vals.every((v) => v === undefined) ? undefined : vals.reduce<number>((a, v) => a + (v ?? 0), 0);
	return {
		inputTokens: sumIfAny(steps.map((s) => s.inputTokens)),
		outputTokens: sumIfAny(steps.map((s) => s.outputTokens)),
		cacheReadTokens: sumIfAny(steps.map((s) => s.cacheReadTokens)),
		cacheWriteTokens: sumIfAny(steps.map((s) => s.cacheWriteTokens)),
		cacheWrite1hTokens: steps.some((s) => (s.cacheWriteTokens ?? 0) > 0 && s.cacheWrite1hTokens === undefined)
			? undefined
			: sumIfAny(steps.map((s) => s.cacheWrite1hTokens)),
		reasoningTokens: sumIfAny(steps.map((s) => s.reasoningTokens)),
	};
}

/** Observed session-wide token reuse, not a prediction of cache warmth. */
export function sessionCacheHitRate(record: Pick<ChatRecord, "turns">): number | null {
	let promptTokens = 0;
	let cacheReadTokens = 0;
	for (const turn of record.turns ?? []) {
		for (const step of turn.steps) {
			const input = step.inputTokens;
			const read = step.cacheReadTokens ?? 0;
			const write = step.cacheWriteTokens ?? 0;
			if (input === undefined || [input, read, write].some((v) => !Number.isFinite(v) || v < 0)) return null;
			promptTokens += input + read + write;
			cacheReadTokens += read;
		}
	}
	return cacheReadTokens > 0 && Number.isFinite(promptTokens)
		? cacheReadTokens / promptTokens
		: null;
}

export function turnCost(turn: Pick<TurnUsage, "model" | "steps">, price: CallPricer = unpricedCallPricer): number | null {
	if (isSubscriptionModel(turn.model) || turn.steps.length === 0) return null;
	let total = 0;
	for (const step of turn.steps) {
		const cost = price(step, turn.model);
		if (cost === null) return null;
		total += cost;
	}
	return total;
}

export function sessionCost(record: Pick<ChatRecord, "turns">, price: CallPricer = unpricedCallPricer): SessionPricing {
	let cost = 0;
	let unpriced = 0;
	let subscription = 0;
	const turnCosts: Record<string, number | null> = {};
	for (const turn of record.turns ?? []) {
		const dollars = turnCost(turn, price);
		turnCosts[turn.id] = dollars;
		if (isSubscriptionModel(turn.model)) subscription++;
		else if (dollars === null) unpriced++;
		else cost += dollars;
	}
	return {
		cost,
		unpriced,
		...(subscription ? { subscription, subscriptionProviders: subscriptionLabels((record.turns ?? []).map((turn) => turn.model)) } : {}),
		turnCosts,
	};
}

export function jobCost(job: Pick<JobRecord, "usage">, price: CallPricer = unpricedCallPricer): number | null {
	const usage = job.usage;
	if (!usage || isSubscriptionModel(usage.model)) return null;
	if (usage.calls && usage.calls.length === usage.steps) {
		return turnCost({ model: usage.model, steps: usage.calls }, price);
	}
	return price(usage, usage.model);
}
