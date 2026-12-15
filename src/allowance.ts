import type {
	AllowanceCondition,
	GoAllowanceEntry,
	GoAllowanceTable,
	GoPlan,
} from "./types.ts";

/** Provider whose plan quota is a per-model dollar allowance (OpenCode Go). */
export const ALLOWANCE_PROVIDER = "opencode-go";
export const GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models";
export const ALLOWANCE_TTL_MS = 6 * 3_600_000;

// A typical coding-agent turn: fresh input, cache-read input and visible+reasoning output tokens.
const TURN_FRESH_TOKENS = 4_000;
const TURN_CACHED_TOKENS = 40_000;
const TURN_OUTPUT_TOKENS = 1_200;

// One turn costing 0.0015% of the monthly allowance maps to this quotaWeight. Weight grows with the
// square root of the cost ratio: a 200x costlier model is ~14x scarcer, not 200x, so capability
// still decides hard turns.
const REFERENCE_FRACTION = 1.5e-5;
const REFERENCE_WEIGHT = 0.12;
const MIN_WEIGHT = 0.05;
const MAX_WEIGHT = 2.5;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

interface RawCondition extends AllowanceCondition {}
interface RawModel {
	id?: unknown;
	type?: unknown;
	cost?: {
		text?: { input?: { price?: unknown; cache?: { read?: unknown } }; output?: { price?: unknown } };
		multipliers?: Array<{ when?: RawCondition; factor?: unknown }>;
	};
	go?: { monthly_usage?: Record<string, unknown> | null };
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Parse the public `/v1/models` listing into per-model allowance entries (paid chat models only). */
export function parseGoModels(rawJson: string): GoAllowanceTable | undefined {
	try {
		const parsed = JSON.parse(rawJson) as { data?: RawModel[] };
		if (!Array.isArray(parsed.data)) return undefined;
		const models: Record<string, GoAllowanceEntry> = {};
		for (const m of parsed.data) {
			if (typeof m.id !== "string" || m.type !== "chat") continue;
			const input = num(m.cost?.text?.input?.price);
			const output = num(m.cost?.text?.output?.price);
			const usage = m.go?.monthly_usage;
			if (input === undefined || output === undefined || !usage) continue;
			const monthly: Record<string, number> = {};
			for (const [plan, limit] of Object.entries(usage)) {
				const n = num(limit);
				if (n !== undefined && n > 0) monthly[plan] = n;
			}
			if (Object.keys(monthly).length === 0) continue;
			const multipliers = (m.cost?.multipliers ?? []).flatMap((x) => {
				const factor = num(x.factor);
				return x.when && factor !== undefined && factor > 0 ? [{ when: x.when, factor }] : [];
			});
			models[m.id] = {
				input,
				cacheRead: num(m.cost?.text?.input?.cache?.read) ?? input * 0.1,
				output,
				monthly,
				...(multipliers.length ? { multipliers } : {}),
			};
		}
		return Object.keys(models).length ? { fetchedAt: Date.now(), models } : undefined;
	} catch {
		return undefined;
	}
}

export async function fetchGoAllowances(timeoutMs = 4000): Promise<GoAllowanceTable | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(GO_MODELS_URL, { signal: controller.signal });
		return res.ok ? parseGoModels(await res.text()) : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

const clock = (s: string): number => {
	const [h = "0", m = "0"] = s.split(":");
	return Number(h) * 60 + Number(m);
};

function matches(cond: AllowanceCondition, now: Date): boolean {
	if (cond.utc_days && !cond.utc_days.in.includes(DAYS[now.getUTCDay()]!)) return false;
	if (cond.utc_hours) {
		const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
		if (cond.utc_hours.gte !== undefined && minutes < clock(cond.utc_hours.gte)) return false;
		if (cond.utc_hours.lt !== undefined && minutes >= clock(cond.utc_hours.lt)) return false;
	}
	if (cond.all && !cond.all.every((c) => matches(c, now))) return false;
	if (cond.any && !cond.any.some((c) => matches(c, now))) return false;
	return true;
}

/** Peak/off-peak price factor in effect at `now` (1 off-peak; DeepSeek doubles on weekday UTC peaks). */
export function allowancePriceFactor(entry: GoAllowanceEntry, now: number): number {
	const at = new Date(now);
	let factor = 1;
	for (const m of entry.multipliers ?? []) if (matches(m.when, at)) factor *= m.factor;
	return factor;
}

/** Share of the monthly allowance one typical turn consumes, or undefined if the plan has no limit for it. */
export function allowanceTurnFraction(entry: GoAllowanceEntry, plan: GoPlan, now: number): number | undefined {
	const limit = entry.monthly[plan];
	if (!limit) return undefined;
	const usd = (TURN_FRESH_TOKENS * entry.input + TURN_CACHED_TOKENS * entry.cacheRead +
		TURN_OUTPUT_TOKENS * entry.output) / 1_000_000;
	return (usd * allowancePriceFactor(entry, now)) / limit;
}

/** Quota scarcity weight derived from how fast this model drains the plan's monthly allowance. */
export function allowanceQuotaWeight(entry: GoAllowanceEntry, plan: GoPlan, now: number): number | undefined {
	const fraction = allowanceTurnFraction(entry, plan, now);
	if (fraction === undefined) return undefined;
	const weight = REFERENCE_WEIGHT * Math.sqrt(fraction / REFERENCE_FRACTION);
	return Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, weight));
}
