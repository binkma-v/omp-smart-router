import type { Api, Model } from "@oh-my-pi/pi-ai";
import { computeProviderQuotaState } from "./quota.ts";
import {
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

/**
 * Calibrated 2D (model, thinking_effort) priors for the 4 configured providers.
 * Any newly discovered model falls back to cost/tier heuristics and can be overridden in smart-router.json.
 */
const PROFILE_RULES: readonly ProfileRule[] = [
	// --- Frontier / Heavy Reasoning ---
	{
		match: /claude-(mythos|fable)-5/i,
		profile: {
			intelligence: { low: 82, medium: 88, high: 94, xhigh: 98, max: 99 },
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
			intelligence: { low: 80, medium: 87, high: 93, xhigh: 96, max: 98 },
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
			intelligence: { low: 76, medium: 83, high: 89, xhigh: 92, max: 94 },
			baseTps: 55,
			baseTtftMs: 1500,
			prefillTps: 30_000,
			quotaWeight: 1.9,
			tier: "frontier",
		},
	},
	{
		match: /gpt-6-astra/i,
		profile: {
			intelligence: { low: 82, medium: 89, high: 95, xhigh: 98, max: 99 },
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
			intelligence: { low: 79, medium: 86, high: 92, xhigh: 96, max: 98 },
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
			intelligence: { low: 77, medium: 85, high: 91, xhigh: 95, max: 97 },
			baseTps: 90,
			baseTtftMs: 1100,
			prefillTps: 50_000,
			quotaWeight: 0.85,
			tier: "frontier",
		},
	},
	{
		match: /gpt-6\.2-sol/i,
		profile: {
			intelligence: { low: 76, medium: 84, high: 90, xhigh: 94, max: 96 },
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
			intelligence: { low: 74, medium: 81, high: 87, xhigh: 90, max: 92 },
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
			intelligence: { low: 73, medium: 80, high: 86, xhigh: 90, max: 92 },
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
			intelligence: { low: 71, medium: 78, high: 84, xhigh: 88, max: 90 },
			baseTps: 115,
			baseTtftMs: 900,
			prefillTps: 60_000,
			quotaWeight: 0.75,
			tier: "balanced",
		},
	},
	{
		match: /gpt-6\.1-terra/i,
		profile: {
			intelligence: { low: 68, medium: 75, high: 81, xhigh: 85, max: 87 },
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
			intelligence: { low: 70, medium: 77, high: 83, xhigh: 87, max: 89 },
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
			intelligence: { low: 63, medium: 71, high: 77, xhigh: 81, max: 83 },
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
			intelligence: { low: 62, medium: 69, high: 75, xhigh: 78, max: 80 },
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
			intelligence: { low: 58, medium: 64, high: 68, xhigh: 70, max: 70 },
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
			intelligence: { low: 64, medium: 71, high: 76, xhigh: 80, max: 82 },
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
			intelligence: { low: 62, medium: 69, high: 75, xhigh: 79, max: 81 },
			baseTps: 125,
			baseTtftMs: 800,
			prefillTps: 60_000,
			quotaWeight: 0.14,
			tier: "fast",
		},
	},

	// --- Peer Free / Promotional Models (equal neutral priors; capped below d3 so paid workhorses handle moderate+ tasks) ---
	{
		match: /muse-ember|subq-savant|beam-contributor|iceman-contributor/i,
		profile: {
			intelligence: { low: 52, medium: 58, high: 63, xhigh: 66, max: 68 },
			baseTps: 120,
			baseTtftMs: 800,
			prefillTps: 58_000,
			quotaWeight: 0.05,
			tier: "free",
		},
	},
	{
		match: /llama|meta/i,
		profile: {
			intelligence: { low: 58, medium: 65, high: 71, xhigh: 74, max: 76 },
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
	return zeroPrice || FREE_NAME_PATTERN.test(model.id);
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
			intelligence: { low: 51, medium: 57, high: 62, xhigh: 65, max: 67 },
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
			intelligence: { low: 76, medium: 83, high: 89, xhigh: 93, max: 95 },
			baseTps: 60,
			baseTtftMs: 1400,
			prefillTps: 35_000,
			quotaWeight: 1.6,
			tier: "frontier",
		};
	}
	if (inputPrice >= 1.5) {
		return {
			intelligence: { low: 70, medium: 77, high: 83, xhigh: 87, max: 89 },
			baseTps: 85,
			baseTtftMs: 1100,
			prefillTps: 45_000,
			quotaWeight: 1.0,
			tier: "balanced",
		};
	}
	return {
		intelligence: { low: 60, medium: 67, high: 73, xhigh: 77, max: 79 },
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

	const override = config.modelOverrides[key];
	if (override) {
		if (override.intelligence) {
			for (const effort of Object.keys(override.intelligence) as EffortLevel[]) {
				const val = override.intelligence[effort];
				if (typeof val === "number") base.intelligence[effort] = val;
			}
		}
		if (typeof override.baseTps === "number") base.baseTps = override.baseTps;
		if (typeof override.quotaWeight === "number") base.quotaWeight = override.quotaWeight;
	}

	return base;
}

function computeRecentErrorPenalty(entry: TelemetryStore[string] | undefined, now: number): number {
	if (!entry || entry.consecutiveErrors <= 0 || !entry.lastErrorAt) return 0;
	const age = now - entry.lastErrorAt;
	if (age >= ERROR_BACKOFF_WINDOW_MS) return 0;
	const decay = 1 - age / ERROR_BACKOFF_WINDOW_MS;
	return entry.consecutiveErrors * 6 * decay;
}

export function scanAvailableModels(
	models: readonly Model<Api>[],
	config: RouterConfig,
	telemetry: TelemetryStore,
	quotaSnapshot?: QuotaSnapshot,
	now = Date.now(),
): DiscoveredModel[] {
	const allowed = new Set(config.allowedProviders);
	const discovered: DiscoveredModel[] = [];
	const seen = new Set<string>();

	const gatewayModels =
		quotaSnapshot?.gatewayModelIds && quotaSnapshot.gatewayModelIds.length > 0
			? new Set(quotaSnapshot.gatewayModelIds)
			: undefined;

	const liveQuotaByProvider = new Map<string, { pressure: number; exhausted: boolean }>();
	if (quotaSnapshot) {
		for (const [provider, raw] of Object.entries(quotaSnapshot.providers)) {
			const fresh = computeProviderQuotaState(provider, raw.windows, raw.fetchedAt, now);
			liveQuotaByProvider.set(provider, {
				pressure: fresh.pressureMultiplier,
				exhausted: fresh.exhausted,
			});
		}
	}

	for (const model of models) {
		if (!allowed.has(model.provider)) continue;
		if (!isChatEligibleModel(model)) continue;

		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);

		// When connected via auth-gateway, skip stale bundled models not actually served by the gateway.
		if (gatewayModels && !gatewayModels.has(key)) continue;
		if (config.modelOverrides[key]?.disabled) continue;

		if (!config.allowTrainingModels && TRAINING_OPT_IN_PATTERN.test(model.id)) continue;

		const stats = telemetry[key];
		if (stats?.blockedUntil && stats.blockedUntil > now) continue;

		const free = isFreeModel(model);
		const profile = resolveProfile(model, free, config);


		const trust = stats ? Math.min(1, stats.samples / 5) : 0;
		const effectiveTps = stats
			? profile.baseTps * (1 - trust) + stats.emaTps * trust
			: profile.baseTps;
		const effectiveTtftMs = stats
			? profile.baseTtftMs * (1 - trust) + stats.emaTtftMs * trust
			: profile.baseTtftMs;

		const quota = liveQuotaByProvider.get(model.provider);

		discovered.push({
			key,
			model,
			isFree: free,
			supportedEfforts: resolveSupportedEfforts(model),
			telemetrySamples: stats?.samples ?? 0,
			profile,
			effectiveTps,
			effectiveTtftMs,
			recentErrorPenalty: computeRecentErrorPenalty(stats, now),
			quotaPressure: quota ? quota.pressure : 1.0,
			quotaExhausted: quota ? quota.exhausted : false,
		});
	}

	return discovered;
}
