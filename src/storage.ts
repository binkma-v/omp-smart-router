import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AA_REFRESH_MS } from "./aa.ts";
import type { WorkloadHistory } from "./workload.ts";
import { DEFAULT_TASK_PROFILES, type AaSnapshot, type QuotaSnapshot, type RouterConfig, type TelemetryEntry, type TelemetryStore } from "./types.ts";

const AGENT_DIR = path.join(os.homedir(), ".omp", "agent");
const WORKLOAD_PATH = path.join(AGENT_DIR, "smart-router-workload.json");
export const BROKER_DB_PATH = path.join(AGENT_DIR, "agent.db");
export const CONFIG_PATH = path.join(AGENT_DIR, "smart-router.json");
export const TELEMETRY_PATH = path.join(AGENT_DIR, "smart-router-telemetry.json");
export const QUOTA_PATH = path.join(AGENT_DIR, "smart-router-quota.json");
export const DECISION_LOG_PATH = path.join(AGENT_DIR, "smart-router-decisions.jsonl");
export const AA_SNAPSHOT_PATH = path.join(AGENT_DIR, "smart-router-aa.json");

export const DEFAULT_CONFIG: RouterConfig = {
	enabled: true,
	allowedProviders: [],
	subscriptionProviders: ["anthropic", "openai-codex", "antigravity-cli", "opencode-go"],
	opencodeGoPlan: "go",
	decisionLog: true,
	maxTaskQuotaFraction: 0.5,
	scanIntervalMs: 10 * 60 * 1000, // rescan available & promotional free models every 10 min
	quotaRefreshIntervalMs: 3 * 60 * 1000, // refresh 5h/7d usage windows every 3 min in background
	classifierTimeoutMs: 4500,
	classifierModels: [], // automatic: see rankJudges()
	weights: {
		latency: 1.0,
		prefillToken: 1.4, // penalize cold cross-model re-prefill
		outputToken: 0.9, // account for output + hidden thinking tokens
		quota: 0.75, // preserve paid quotas without starving your paid plans when headroom is healthy
	},

	switchHysteresis: 0.14,
	cacheKeepContextTokens: 16_000,
	freeModelEffort: "max",
	allowTrainingModels: false,
	midTaskEscalation: {
		enabled: true,
		easyTurnLimit: 3,
		toolErrorThreshold: 2,
		contextGrowthTokens: 14_000,
		maxEscalationsPerTask: 1,
	},
	antigravityReplay: {
		enabled: true,
		maxReplayBytes: 135_000,
		protectedRecentTurns: 3,
		oldToolResultPreviewBytes: 900,
		recentBudgetBytes: 95_000,
		summarizeTimeoutMs: 12_000,
	},
	aa: { refreshIntervalMs: AA_REFRESH_MS },
	taskProfiles: structuredClone(DEFAULT_TASK_PROFILES),
	modelOverrides: {},
};

function readJsonSafe<T>(filePath: string): Partial<T> | undefined {
	try {
		if (!fs.existsSync(filePath)) return undefined;
		return JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<T>;
	} catch {
		return undefined;
	}
}

function writeJsonAtomic(filePath: string, data: unknown): void {
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		const tmp = `${filePath}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(tmp, filePath);
	} catch {
		// Never break a user turn due to persistence errors.
	}
}

/** The user's config file, empty when absent. Unreadable content is an error, never "no settings". */
function readConfigFile(): { raw?: Partial<RouterConfig>; error?: string } {
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw)) return { raw };
		return { error: "not a JSON object" };
	} catch (error) {
		const { code, message } = error as NodeJS.ErrnoException;
		return code === "ENOENT" ? {} : { error: message };
	}
}

export function loadConfig(): RouterConfig {
	const { raw, error } = readConfigFile();
	// Defaults would widen allowedProviders and drop overrides, so a broken file disables routing.
	if (error) return { ...structuredClone(DEFAULT_CONFIG), enabled: false, loadError: error };
	if (!raw) return structuredClone(DEFAULT_CONFIG);
	return {
		...DEFAULT_CONFIG,
		...raw,
		allowedProviders: Array.isArray(raw.allowedProviders)
			? raw.allowedProviders
			: DEFAULT_CONFIG.allowedProviders,
		subscriptionProviders: Array.isArray(raw.subscriptionProviders)
			? raw.subscriptionProviders
			: DEFAULT_CONFIG.subscriptionProviders,
		classifierModels: Array.isArray(raw.classifierModels)
			? raw.classifierModels
			: DEFAULT_CONFIG.classifierModels,
		weights: {
			...DEFAULT_CONFIG.weights,
			...(raw.weights ?? {}),
		},
		midTaskEscalation: {
			...DEFAULT_CONFIG.midTaskEscalation,
			...(raw.midTaskEscalation ?? {}),
		},
		antigravityReplay: {
			...DEFAULT_CONFIG.antigravityReplay,
			...(raw.antigravityReplay ?? {}),
		},
		aa: {
			...DEFAULT_CONFIG.aa,
			...(raw.aa ?? {}),
		},
		taskProfiles: {
			...structuredClone(DEFAULT_TASK_PROFILES),
			...raw.taskProfiles,
		},
		modelOverrides: {

			...DEFAULT_CONFIG.modelOverrides,
			...(raw.modelOverrides ?? {}),
		},
	};
}

/**
 * Persist only explicitly changed keys so future DEFAULT_CONFIG updates aren't shadowed.
 * A file that can't be loaded is left untouched; the returned config carries `loadError`.
 */
export function patchConfig(patch: Partial<RouterConfig>): RouterConfig {
	const { raw, error } = readConfigFile();
	if (!error) writeJsonAtomic(CONFIG_PATH, { ...raw, ...patch });
	return loadConfig();
}


export function loadWorkload(): WorkloadHistory {
	const raw = readJsonSafe<WorkloadHistory>(WORKLOAD_PATH);
	return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

export function saveWorkload(history: WorkloadHistory): void {
	writeJsonAtomic(WORKLOAD_PATH, history);
}

export function loadTelemetry(): TelemetryStore {
	const raw = readJsonSafe<TelemetryStore>(TELEMETRY_PATH);
	return raw && typeof raw === "object" ? (raw as TelemetryStore) : {};
}

export function saveTelemetry(store: TelemetryStore): void {
	writeJsonAtomic(TELEMETRY_PATH, store);
}

export function loadAaSnapshot(): AaSnapshot {
	const raw = readJsonSafe<AaSnapshot>(AA_SNAPSHOT_PATH);
	if (raw && typeof raw.fetchedAt === "number" && raw.models && typeof raw.models === "object") {
		return { fetchedAt: raw.fetchedAt, models: raw.models, webMatches: raw.webMatches };
	}
	return { fetchedAt: 0, models: {} };
}

export function saveAaSnapshot(snapshot: AaSnapshot): void {
	writeJsonAtomic(AA_SNAPSHOT_PATH, snapshot);
}

export function loadQuotaSnapshot(): QuotaSnapshot {
	const raw = readJsonSafe<QuotaSnapshot>(QUOTA_PATH);
	if (raw && typeof raw.updatedAt === "number" && raw.providers && typeof raw.providers === "object") {
		return raw as QuotaSnapshot;
	}
	return { updatedAt: 0, providers: {} };
}

export function saveQuotaSnapshot(snapshot: QuotaSnapshot): void {
	writeJsonAtomic(QUOTA_PATH, snapshot);
}

function providerCooldownPath(provider: string): string {
	return path.join(AGENT_DIR, "smart-router-cooldowns", `${encodeURIComponent(provider)}.json`);
}

export function loadProviderCooldown(provider: string): number {
	return readJsonSafe<{ until: number }>(providerCooldownPath(provider))?.until ?? 0;
}

export function saveProviderCooldown(provider: string, until: number): void {
	const file = providerCooldownPath(provider);
	const previous = loadProviderCooldown(provider);
	if (until > previous) writeJsonAtomic(file, { until });
}

const EMA_ALPHA = 0.25;

const QUARANTINE_DURATION_MS = 24 * 60 * 60 * 1000;

export function recordTurnTelemetry(
	store: TelemetryStore,
	modelKey: string,
	obs: {
		tps?: number;
		ttftMs?: number;
		isError?: boolean;
		quarantineReason?: string;
		quarantineMs?: number;
	},
): TelemetryEntry {
	const now = Date.now();
	const prev = store[modelKey];

	if (obs.isError) {
		const duration = obs.quarantineMs ?? QUARANTINE_DURATION_MS;
		const next: TelemetryEntry = {
			...prev,
			emaTps: prev?.emaTps ?? 60,
			emaTtftMs: prev?.emaTtftMs ?? 1500,
			samples: prev?.samples ?? 0,
			consecutiveErrors: (prev?.consecutiveErrors ?? 0) + 1,
			lastErrorAt: now,
			blockedUntil: obs.quarantineReason ? now + duration : prev?.blockedUntil,
			blockReason: obs.quarantineReason ?? prev?.blockReason,
			lastUsedAt: now,
		};
		store[modelKey] = next;
		return next;
	}



	const validTps = obs.tps && Number.isFinite(obs.tps) && obs.tps > 2 && obs.tps < 1000 ? obs.tps : undefined;
	const validTtft =
		obs.ttftMs && Number.isFinite(obs.ttftMs) && obs.ttftMs > 50 && obs.ttftMs < 60_000
			? obs.ttftMs
			: undefined;

	const next: TelemetryEntry = {
		...prev,
		emaTps:
			validTps !== undefined
				? prev && prev.samples > 0
					? prev.emaTps * (1 - EMA_ALPHA) + validTps * EMA_ALPHA
					: validTps
				: (prev?.emaTps ?? 60),
		emaTtftMs:
			validTtft !== undefined
				? prev && prev.samples > 0
					? prev.emaTtftMs * (1 - EMA_ALPHA) + validTtft * EMA_ALPHA
					: validTtft
				: (prev?.emaTtftMs ?? 1200),
		samples: (prev?.samples ?? 0) + 1,
		consecutiveErrors: 0,
		lastUsedAt: now,
	};
	store[modelKey] = next;
	return next;
}

const JUDGE_COOLDOWN_MS = 10 * 60 * 1000;
const JUDGE_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000;

/**
 * Track the classifier call separately from the model's main-turn telemetry. A failed or
 * timed-out judge cools down at once (10 min, doubling per repeat, capped at 6 h), so the next
 * prompt tries another judge instead of repeating the same timeout.
 */
export function recordJudgeTelemetry(
	store: TelemetryStore,
	modelKey: string,
	obs: { ms: number; ok: boolean },
	now = Date.now(),
): TelemetryEntry {
	const prev = store[modelKey];
	const base: TelemetryEntry = prev ?? { emaTps: 60, emaTtftMs: 1200, samples: 0, consecutiveErrors: 0, lastUsedAt: now };
	let next: TelemetryEntry;
	if (obs.ok) {
		const samples = (base.judgeSamples ?? 0) + 1;
		const judgeMs = base.judgeMs === undefined ? obs.ms : base.judgeMs * (1 - EMA_ALPHA) + obs.ms * EMA_ALPHA;
		next = { ...base, judgeMs, judgeSamples: samples, judgeFails: 0, judgeBlockedUntil: undefined };
	} else {
		const fails = (base.judgeFails ?? 0) + 1;
		const cooldown = Math.min(JUDGE_COOLDOWN_MAX_MS, JUDGE_COOLDOWN_MS * 2 ** (fails - 1));
		next = { ...base, judgeFails: fails, judgeBlockedUntil: now + cooldown };
	}
	store[modelKey] = next;
	return next;
}
