import type { Api, Model } from "@oh-my-pi/pi-ai";
import { ALLOWANCE_PROVIDER, allowanceQuotaWeight } from "./allowance.ts";
import { modelBudget, priceWeight, referencePrice } from "./budget.ts";
import { buildAaIndex, matchAaCapabilities } from "./aa.ts";
import { computeProviderQuotaState, isCursorThirdParty, quotaKeyForModel } from "./quota.ts";
import {
	type AaSnapshot,
	type DiscoveredModel,
	EFFORT_LEVELS,
	type EffortLevel,
	type ModelProfile,
	type QuotaSnapshot,
	type RouterConfig,
	type TelemetryStore,
} from "./types.ts";

interface ProfileRule {
	match: RegExp;
	profile: ModelProfile;
}

const NON_CHAT_PATTERN = /embed|whisper|tts|dall-e|imagen|nano-banana|moderation|rerank|audio-only/i;

const TRAINING_OPT_IN_PATTERN = /(^|[-_/])contributor($|[-_/])/i;
const FREE_NAME_PATTERN = /(^|[-_/])free($|[-_/])/i;
const ERROR_BACKOFF_WINDOW_MS = 10 * 60 * 1000;

// Latency and quota defaults for models without observed throughput.
const PROFILE_RULES: readonly ProfileRule[] = [
	// --- Frontier / Heavy Reasoning ---
	{
		match: /claude-(mythos|fable)-5/i,
		profile: {
			baseTps: 45,
			baseTtftMs: 1800,
			prefillTps: 28_000,
			quotaWeight: 2.6,
			tier: "frontier",
		},
	},
	{
		match: /claude-opus-5/i,
		profile: {
			baseTps: 55,
			baseTtftMs: 1500,
			prefillTps: 32_000,
			quotaWeight: 1.8,
			tier: "frontier",
		},
	},
	{
		match: /claude-opus-4/i,
		profile: {
			baseTps: 55,
			baseTtftMs: 1500,
			prefillTps: 30_000,
			quotaWeight: 1.9,
			tier: "frontier",
		},
	},
	{
		match: /gpt-6(?:\.\d+)?-astra/i,
		profile: {
			baseTps: 48,
			baseTtftMs: 1900,
			prefillTps: 30_000,
			quotaWeight: 2.5,
			tier: "frontier",
		},
	},
	{
		match: /gemini-4-(argon|carbon)/i,
		profile: {
			baseTps: 75,
			baseTtftMs: 1300,
			prefillTps: 45_000,
			quotaWeight: 1.6,
			tier: "frontier",
		},
	},
	{
		match: /gemini-4-neon/i,
		profile: {
			baseTps: 90,
			baseTtftMs: 1100,
			prefillTps: 50_000,
			quotaWeight: 0.65,
			tier: "frontier",
		},
	},
	{
		match: /gpt-6\.2-sol/i,
		profile: {
			baseTps: 85,
			baseTtftMs: 1200,
			prefillTps: 45_000,
			quotaWeight: 1.15,
			tier: "frontier",
		},
	},

	// --- Balanced / Daily Workhorses ---
	{
		match: /claude-sonnet-5/i,
		profile: {
			baseTps: 85,
			baseTtftMs: 1100,
			prefillTps: 42_000,
			quotaWeight: 1.0,
			tier: "balanced",
		},
	},
	{
		match: /gpt-6(\.1)?-sol/i,
		profile: {
			baseTps: 90,
			baseTtftMs: 1100,
			prefillTps: 45_000,
			quotaWeight: 0.95,
			tier: "balanced",
		},
	},
	{
		match: /gemini-4-hydrogen/i,
		profile: {
			baseTps: 115,
			baseTtftMs: 900,
			prefillTps: 60_000,
			quotaWeight: 0.9,
			tier: "balanced",
		},
	},
	{
		match: /gpt-6\.1-terra/i,
		profile: {
			baseTps: 120,
			baseTtftMs: 850,
			prefillTps: 55_000,
			quotaWeight: 0.6,
			tier: "fast",
		},
	},
	{
		match: /kimi-k3|grok-4\.7/i,
		profile: {
			baseTps: 90,
			baseTtftMs: 1100,
			prefillTps: 40_000,
			quotaWeight: 0.85,
			tier: "balanced",
		},
	},

	// --- Fast / Cheap Models ---
	{
		match: /gemini-3\.8-flash/i,
		profile: {
			baseTps: 150,
			baseTtftMs: 650,
			prefillTps: 75_000,
			quotaWeight: 0.35,
			tier: "fast",
		},
	},
	{
		match: /claude-haiku/i,
		profile: {
			baseTps: 140,
			baseTtftMs: 700,
			prefillTps: 65_000,
			quotaWeight: 0.45,
			tier: "fast",
		},
	},
	{
		match: /gpt-oss-120b/i,
		profile: {
			baseTps: 160,
			baseTtftMs: 600,
			prefillTps: 70_000,
			quotaWeight: 0.25,
			tier: "fast",
		},
	},
	{
		match: /step-5/i,
		profile: {
			baseTps: 110,
			baseTtftMs: 900,
			prefillTps: 50_000,
			quotaWeight: 0.5,
			tier: "fast",
		},
	},
	{
		match: /muse-spark/i,
		profile: {
			baseTps: 125,
			baseTtftMs: 800,
			prefillTps: 60_000,
			quotaWeight: 0.14,
			tier: "fast",
		},
	},

	{
		match: /llama|meta/i,
		profile: {
			baseTps: 135,
			baseTtftMs: 750,
			prefillTps: 65_000,
			quotaWeight: 0.15,
			tier: "fast",
		},
	},
];

export function isFreeModel(model: Model<Api>): boolean {
	const zeroPrice = (model.cost?.input ?? 1) === 0 && (model.cost?.output ?? 1) === 0;
	// omp also reports zero when it has no price (e.g. Cursor); that is not the same as free.
	const status = (model as { pricingStatus?: string }).pricingStatus;
	const unpriced = status === "unknown" || status === "variable" || status === "included";
	return (zeroPrice && !unpriced) || FREE_NAME_PATTERN.test(model.id);
}

// Stand-in for a pay-per-use model no provider prices: assume an expensive one rather than $0.
const UNKNOWN_PRICE = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };

/** Price of the same model elsewhere in the registry, ignoring `-1m` / `-fast` variants if needed. */
function borrowedPrice(model: Model<Api>, models: readonly Model<Api>[]): Model<Api>["cost"] {
	for (const id of [model.id, model.id.replace(/(-1m)?(-fast)?$/, "")]) {
		const donor = models.find((m) => m.id === id && referencePrice(m.cost) !== undefined);
		if (donor) return donor.cost;
	}
	return UNKNOWN_PRICE;
}

export function isChatEligibleModel(model: Model<Api>): boolean {
	if (!model.contextWindow || model.contextWindow < 8192) return false;
	if (NON_CHAT_PATTERN.test(model.id)) return false;
	return true;
}

function resolveSupportedEfforts(model: Model<Api>): EffortLevel[] {
	if (!model.reasoning) return ["low"];
	if ("thinking" in model && model.thinking && typeof model.thinking === "object" && "efforts" in model.thinking) {
		const raw = model.thinking.efforts;
		if (Array.isArray(raw) && raw.length > 0) {
			const valid = EFFORT_LEVELS.filter((e) => raw.includes(e));
			if (valid.length > 0) return valid;
		}
	}
	return ["low", "medium", "high", "xhigh"];
}


function inferFallbackProfile(model: Model<Api>, free: boolean): ModelProfile {
	if (free) {
		return {
			baseTps: 120,
			baseTtftMs: 800,
			prefillTps: 58_000,
			quotaWeight: 0.05,
			tier: "free",
		};
	}

	const inputPrice = model.cost?.input ?? 2;
	if (inputPrice >= 4) {
		return {
			baseTps: 60,
			baseTtftMs: 1400,
			prefillTps: 35_000,
			quotaWeight: 1.6,
			tier: "frontier",
		};
	}
	if (inputPrice >= 1.5) {
		return {
			baseTps: 85,
			baseTtftMs: 1100,
			prefillTps: 45_000,
			quotaWeight: 1.0,
			tier: "balanced",
		};
	}
	return {
		baseTps: 130,
		baseTtftMs: 750,
		prefillTps: 60_000,
		quotaWeight: 0.4,
		tier: "fast",
	};
}

function resolveProfile(model: Model<Api>, free: boolean, config: RouterConfig): ModelProfile {
	const key = `${model.provider}/${model.id}`;
	const matched = PROFILE_RULES.find((rule) => rule.match.test(model.id));
	const base: ModelProfile = matched ? structuredClone(matched.profile) : inferFallbackProfile(model, free);

	if (free) {
		base.tier = "free";
		base.quotaWeight = Math.min(base.quotaWeight, 0.05);
	}

	if (typeof model.tps === "number" && Number.isFinite(model.tps) && model.tps > 0) base.baseTps = model.tps;
	const override = config.modelOverrides[key];
	if (override) {
		if (typeof override.baseTps === "number") base.baseTps = override.baseTps;
		if (typeof override.quotaWeight === "number") base.quotaWeight = override.quotaWeight;
	}

	return base;
}

// Fallback only for models missing a native OMP score.
const ESTIMATED_INT = { free: 30, fast: 30, balanced: 42, frontier: 53 };

function computeRecentErrorPenalty(entry: TelemetryStore[string] | undefined, now: number): number {
	if (!entry || entry.consecutiveErrors <= 0 || !entry.lastErrorAt) return 0;
	const age = now - entry.lastErrorAt;
	if (age >= ERROR_BACKOFF_WINDOW_MS) return 0;
	const decay = 1 - age / ERROR_BACKOFF_WINDOW_MS;
	return entry.consecutiveErrors * 6 * decay;
}

// Family, version and variant: `claude-opus-5-6`, `gpt-6.3-astra`, `kimi-k3.1-pro`. Sizes such as
// `120b` are not versions, and a trailing snapshot date does not make a separate variant.
const VERSIONED_ID = /^(.*?[a-z])-?v?(\d+(?:[.-]\d{1,2})*)(?![^-_])(.*?)(?:-\d{8})?$/;

/** Whether `a` is a higher version of the same provider, family and variant as `b`. */
export function isNewerVersion(a: Model<Api>, b: Model<Api>): boolean {
	if (a.provider !== b.provider) return false;
	const av = VERSIONED_ID.exec(a.id.toLowerCase());
	const bv = VERSIONED_ID.exec(b.id.toLowerCase());
	if (!av || !bv || av[1] !== bv[1] || av[3] !== bv[3]) return false;
	const left = av[2]!.split(/[.-]/).map(Number);
	const right = bv[2]!.split(/[.-]/).map(Number);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const delta = (left[i] ?? 0) - (right[i] ?? 0);
		if (delta !== 0) return delta > 0;
	}
	return false;
}

export function scanAvailableModels(
	models: readonly Model<Api>[],
	config: RouterConfig,
	telemetry: TelemetryStore,
	quotaSnapshot?: QuotaSnapshot,
	now = Date.now(),
	aaSnapshot?: AaSnapshot,
): DiscoveredModel[] {
	const aaIndex = aaSnapshot && Object.keys(aaSnapshot.models).length ? buildAaIndex(aaSnapshot) : undefined;
	const allowed = config.allowedProviders.length > 0 ? new Set(config.allowedProviders) : undefined;
	const discovered: DiscoveredModel[] = [];
	const seen = new Set<string>();

	const gatewayModels =
		quotaSnapshot?.gatewayModelIds && quotaSnapshot.gatewayModelIds.length > 0
			? new Set(quotaSnapshot.gatewayModelIds)
			: undefined;
	// Only providers routed through the gateway are checked against its list; a provider configured
	// directly on this machine (e.g. its own API key) is not stale just because the gateway lacks it.
	// Providers come from models.yml, so one the gateway stopped serving entirely is still checked;
	// snapshots written before that field existed fall back to the providers named in the served ids.
	const gatewayProviders = gatewayModels
		? new Set(quotaSnapshot?.gatewayProviders ?? [...gatewayModels].flatMap((id) => {
				const slash = id.indexOf("/");
				return slash > 0 ? [id.slice(0, slash)] : [];
			}))
		: undefined;

	for (const model of models) {
		if (allowed && !allowed.has(model.provider)) continue;
		if (!isChatEligibleModel(model)) continue;

		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);

		// When connected via auth-gateway, skip stale bundled models not actually served by the gateway.
		// A gateway listing bare ids still matches by model id.
		if (gatewayModels && gatewayProviders?.has(model.provider) && !gatewayModels.has(key) && !gatewayModels.has(model.id)) continue;
		if (config.modelOverrides[key]?.disabled) continue;

		if (!config.allowTrainingModels && TRAINING_OPT_IN_PATTERN.test(model.id)) continue;

		const stats = telemetry[key];
		if (stats?.blockedUntil && stats.blockedUntil > now) continue;

		const free = config.modelOverrides[key]?.free ?? isFreeModel(model);
		const profile = resolveProfile(model, free, config);
		const payPerUse = !free && isCursorThirdParty(model.provider, model.id);
		const cost = payPerUse && referencePrice(model.cost) === undefined ? borrowedPrice(model, models) : model.cost;
		const price = !free && !payPerUse && config.subscriptionProviders.includes(model.provider) ? referencePrice(model.cost) : undefined;
		if (price && config.modelOverrides[key]?.quotaWeight === undefined) profile.quotaWeight = priceWeight(price);
		const nativeInt = typeof model.int === "number" && Number.isFinite(model.int) && model.int >= 0
			? model.int : undefined;

		const trust = stats ? Math.min(1, stats.samples / 5) : 0;
		const effectiveTps = stats
			? profile.baseTps * (1 - trust) + stats.emaTps * trust
			: profile.baseTps;
		const effectiveTtftMs = stats
			? profile.baseTtftMs * (1 - trust) + stats.emaTtftMs * trust
			: profile.baseTtftMs;

		const rawCaps = config.modelOverrides[key]?.capabilities;
		const manualCaps = rawCaps
			? Object.fromEntries(Object.entries(rawCaps).filter(([, v]) =>
				typeof v === "number" && Number.isFinite(v) && v >= 0))
			: undefined;
		// Manual capabilities win; otherwise fall back to the auto-fetched AA snapshot.
		const capabilities = manualCaps && Object.keys(manualCaps).length
			? manualCaps
			: aaIndex
				? matchAaCapabilities(aaIndex, model.id, model.name)?.capabilities
				: undefined;
		const baseline = nativeInt ?? capabilities?.general;

		discovered.push({
			key,
			intelligence: baseline ?? ESTIMATED_INT[profile.tier],
			intelligenceSource: nativeInt !== undefined ? "omp" : baseline !== undefined ? "aa" : "estimate",
			capabilities: capabilities && Object.keys(capabilities).length ? capabilities : undefined,
			model,
			isFree: free,
			payPerUse,
			cost,
			supportedEfforts: resolveSupportedEfforts(model),
			telemetrySamples: stats?.samples ?? 0,
			profile,
			referencePrice: price,
			effectiveTps,
			effectiveTtftMs,
			recentErrorPenalty: computeRecentErrorPenalty(stats, now),
			quotaPressure: 1,
			quotaExhausted: false,
			judgeMs: stats?.judgeMs,
			judgeSamples: stats?.judgeSamples ?? 0,
			judgeBlocked: (stats?.judgeBlockedUntil ?? 0) > now,
		});
	}

	// Without an OMP int, a model takes the higher of its AA general score and its older versions' baseline.
	const rated = discovered.filter((item) => item.intelligenceSource !== "estimate");
	for (const item of discovered) {
		if (item.intelligenceSource === "omp") continue;
		for (const older of rated) {
			if (!isNewerVersion(item.model, older.model)) continue;
			if (item.intelligenceSource !== "estimate" && item.intelligence >= older.intelligence) continue;
			item.intelligence = older.intelligence;
			item.intelligenceSource = older.intelligenceSource;
		}
	}

	if (quotaSnapshot) updateQuotaPressure(discovered, config, quotaSnapshot, now);
	return discovered;
}

export function updateQuotaPressure(
	models: DiscoveredModel[],
	config: RouterConfig,
	snapshot: QuotaSnapshot,
	now: number,
): void {
	const states = new Map(Object.entries(snapshot.providers).map(([provider, raw]) => [
		provider,
		computeProviderQuotaState(provider, raw.windows, raw.fetchedAt, now, config.lowUsageHours),
	] as const));
	for (const item of models) {
		if (item.isFree) {
			item.quotaPressure = 1;
			item.quotaExhausted = false;
			continue;
		}
		// A model group's own limits (e.g. Antigravity Gemini vs Claude/GPT) plus any provider-wide state.
		const group = quotaKeyForModel(item.model.provider, item.model.id, states.keys());
		const relevant = [states.get(group), group === item.model.provider ? undefined : states.get(item.model.provider)]
			.filter((state) => state !== undefined);
		const calibration = snapshot.calibration;
		const rates = calibration && now - calibration.fetchedAt < 24 * 3_600_000 &&
			calibration.source === (config.quotaCalibrationUrl || "local") && calibration.models[item.key];
		item.budget = rates && item.referencePrice ? modelBudget(rates, relevant.flatMap(s => s.windows), now) : undefined;
		if (config.modelOverrides[item.key]?.quotaWeight === undefined) {
			// Explicit plan allowances (including peak prices) take precedence over estimates.
			const entry = item.model.provider === ALLOWANCE_PROVIDER ? snapshot.allowances?.models[item.model.id] : undefined;
			const allowance = entry && allowanceQuotaWeight(entry, config.opencodeGoPlan, now);
			if (allowance !== undefined) item.profile.quotaWeight = allowance;
			else if (item.referencePrice) item.profile.quotaWeight = priceWeight(item.referencePrice, item.budget);
		}
		item.quotaExhausted = relevant.some((state) => state.exhausted);
		item.quotaPressure = relevant.length > 0 ? Math.max(...relevant.map((state) => state.pressureMultiplier)) : 1;
	}
}
