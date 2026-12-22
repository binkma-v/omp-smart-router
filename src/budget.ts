import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { Calibration } from "./calibration.ts";
import type { DiscoveredModel, QuotaWindowSnapshot } from "./types.ts";

type Prices = Model<Api>["cost"];
export interface QuotaBudget {
	short?: number; // fraction of a full window per list-price USD
	weekly?: number;
	shortLeft?: number;
	weeklyLeft?: number;
}

/** One million tokens: 15% fresh (one third written to cache), 80% read, 5% generated. */
export function referencePrice(cost: Prices): number | undefined {
	if (!cost || !(cost.input >= 0 && cost.output >= 0)) return;
	const price = 0.10 * cost.input + 0.05 * (cost.cacheWrite || cost.input) +
		0.80 * (cost.cacheRead ?? cost.input) + 0.05 * cost.output;
	return price > 0 && Number.isFinite(price) ? price : undefined;
}

export function modelBudget(rates: Calibration[string], windows: readonly QuotaWindowSnapshot[], now: number): QuotaBudget {
	const budget: QuotaBudget = { short: rates.short?.fractionPerUsd, weekly: rates.weekly?.fractionPerUsd };
	for (const w of windows) {
		if (w.resetsAt && w.resetsAt <= now) continue;
		const key = w.durationMs === 18_000_000 ? "shortLeft" : w.durationMs === 604_800_000 ? "weeklyLeft" : undefined;
		if (key) budget[key] = Math.min(budget[key] ?? 1, 1 - w.usedFraction);
	}
	return budget;
}

export function priceWeight(price: number, budget?: QuotaBudget): number {
	// Normalize measured scarcity to the score scale only. Never use these anchors as real limits.
	const relative = Math.max((budget?.short ?? 0) * 10, (budget?.weekly ?? 0) * 60) || 1;
	return (price * relative) ** 0.75;
}

export interface TaskForecast {
	requests: number;
	listUsd: number;
	short?: number;
	weekly?: number;
	shareOfRemaining: number;
}

/** A cold switch rebuilds the prefix once. Subsequent requests read it plus new tool input. */
export function forecastTask(item: DiscoveredModel, context: number, warm: boolean, generated: number, requests: number): TaskForecast {
	const { cost, model: { contextWindow } } = item;
	const long = cost.longContext;
	const rate = long && context > long.inputThreshold ? long : cost;
	const input = rate.input ?? cost.input;
	const read = rate.cacheRead ?? cost.cacheRead ?? input;
	const write = rate.cacheWrite ?? cost.cacheWrite;
	const output = rate.output ?? cost.output;
	const first = context * (warm ? read : requests > 1 ? write || input : input);
	const fresh = Math.min(4_000, Math.max(0, contextWindow - generated));
	const cached = Math.min(context, Math.max(0, contextWindow - generated - fresh));
	const followUp = cached * read + fresh * (write || input);
	const listUsd = (first + (requests - 1) * followUp + requests * generated * output) / 1_000_000;
	const budget = item.budget;
	const short = budget?.short ? listUsd * budget.short : undefined;
	const weekly = budget?.weekly ? listUsd * budget.weekly : undefined;
	const shareOfRemaining = Math.max(
		(short ?? 0) / Math.max(0.001, budget?.shortLeft ?? 1),
		(weekly ?? 0) / Math.max(0.001, budget?.weeklyLeft ?? 1),
	);
	return { requests, listUsd, short, weekly, shareOfRemaining };
}
