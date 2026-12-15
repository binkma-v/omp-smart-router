import type { Api, Model } from "@oh-my-pi/pi-ai";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type Difficulty = 1 | 2 | 3 | 4 | 5;
export type TaskKind = "qa" | "code" | "research" | "debug" | "refactor";
export type OutputScale = "s" | "m" | "l";
export type ModelTier = "free" | "fast" | "balanced" | "frontier";

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** Multiplier for hidden reasoning tokens relative to visible output tokens. */
export const THINKING_TOKEN_RATIO: Record<EffortLevel, number> = {
	low: 0.35,
	medium: 1.1,
	high: 2.4,
	xhigh: 4.2,
	max: 5.5,
};

export const OUTPUT_SCALE_TOKENS: Record<OutputScale, number> = {
	s: 220,
	m: 750,
	l: 2200,
};

/** Router policy on the OMP int scale. Applied equally to paid and free models. */
export const DIFFICULTY_MIN_INTELLIGENCE: Record<Difficulty, number> = {
	1: 15,
	2: 25,
	3: 38,
	4: 50,
	5: 58,
};

/**
 * Latency matters less as tasks get harder: a wrong answer on a d5 turn costs far more
 * than an extra minute of thinking. Multiplies `weights.latency`.
 */
export const LATENCY_WEIGHT_BY_DIFFICULTY: Record<Difficulty, number> = {
	1: 1,
	2: 0.8,
	3: 0.5,
	4: 0.25,
	5: 0.15,
};

/**
 * Re-prefill (context switch) cost weight by difficulty. Capability comes first on hard turns;
 * cache protection matters mostly for easy ones.
 */
export const CONTEXT_WEIGHT_BY_DIFFICULTY: Record<Difficulty, number> = {
	1: 1,
	2: 0.8,
	3: 0.3,
	4: 0.15,
	5: 0.1,
};

/** Prefer qualifying free models through d3. */
export const FREE_MAX_DIFFICULTY: Difficulty = 3;

/** A provider below this quota pressure will have quota left at reset: route one difficulty level up. */
export const GREEDY_PRESSURE = 0.9;

/** Automatic judge candidates need an OMP-rated intelligence of at least this. */
export const JUDGE_MIN_INTELLIGENCE = 35;

/** free: $0 model; subscription: plan quota is the only marginal cost; metered: billed per token. */
export type Billing = "free" | "subscription" | "metered";


export const TASK_PHASES = ["analysis", "design", "execution", "verification", "wrapup"] as const;
export type TaskPhase = typeof TASK_PHASES[number];

export interface TaskDemand {
	reasoning: number;
	novelty: number;
	complexity: number;
	uncertainty: number;
	execution: number;
	confidence: number;
}

export interface Classification {
	demand?: TaskDemand;
	easierTurns?: number;
	stepDown?: boolean;
	phase?: TaskPhase;
	goal?: string;
	taskDifficulty?: Difficulty;
	uncertain?: boolean;
	difficulty: Difficulty;
	kind: TaskKind;
	outputScale: OutputScale;
	expectedOutputTokens: number;
	classifierMs: number;
	source: "heuristic" | "llm" | "history";
	classifierModel?: string;
	continued?: boolean;
	/** The judge call behind this classification, for telemetry. */
	judgeAttempt?: { model: string; ms: number; ok: boolean; reason?: string };
	/** An easy request in the middle of a hard task: keep the current model and effort. */
	holdCurrent?: boolean;
}

export interface ModelProfile {
	/** Prior output throughput in tokens/sec before live EMA calibration. */
	baseTps: number;
	/** Prior time-to-first-token in ms before live EMA calibration. */
	baseTtftMs: number;
	/** Prior prefill throughput in tokens/sec (used to estimate re-prefill latency). */
	prefillTps: number;
	/** Relative quota scarcity penalty (0 = free/unlimited, 1 = normal, >1 = scarce flagship). */
	quotaWeight: number;
	tier: ModelTier;
}

export interface LowUsageHours {
	timeZone: string;
	weight: number; // Expected hourly consumption relative to normal hours (0..1).
	startHour: number;
	endHour: number; // A smaller value ends on the next day.
}

export interface QuotaWindowSnapshot {
	id: string; // e.g. "5h", "7d", "monthly"
	usedFraction: number; // 0..1
	durationMs: number;
	resetsAt?: number;
	status?: string;
	/** Hourly observations in this provider's current quota window. */
	samples?: { at: number; used: number }[];
}

export interface ProviderQuotaState {
	provider: string;
	fetchedAt: number;
	windows: QuotaWindowSnapshot[];
	/**
	 * Dynamic multiplier applied to `quotaWeight`:
	 * - < 1.0: expiring surplus (use-it-or-lose-it before reset)
	 * - = 1.0: healthy or unknown (e.g. Google / antigravity-cli)
	 * - > 1.0: elevated 5h or 7d burn-rate pressure
	 */
	pressureMultiplier: number;
	/** True when a window is exhausted or its remaining reserve needs protection. */
	exhausted: boolean;
	summary: string;
}

export type GoPlan = "go" | "go-plus" | "go-teams";

/** Subset of OpenCode's price-multiplier condition language: UTC weekday/hour windows. */
export interface AllowanceCondition {
	utc_days?: { in: string[] };
	utc_hours?: { gte?: string; lt?: string };
	all?: AllowanceCondition[];
	any?: AllowanceCondition[];
}

/** One OpenCode Go model: list prices per 1M tokens and the dollar allowance each plan grants for it. */
export interface GoAllowanceEntry {
	input: number;
	cacheRead: number;
	output: number;
	/** Monthly list-price USD of usage per plan (`go`, `go-plus`, `go-teams`). */
	monthly: Record<string, number>;
	/** Peak-pricing windows; the matching factors multiply every price. */
	multipliers?: Array<{ when: AllowanceCondition; factor: number }>;
}

export interface GoAllowanceTable {
	fetchedAt: number;
	models: Record<string, GoAllowanceEntry>;
}

export interface QuotaSnapshot {
	updatedAt: number;
	providers: Record<string, ProviderQuotaState>;
	/** OpenCode Go per-model allowance table, refreshed every few hours. */
	allowances?: GoAllowanceTable;
	/** Authoritative list of `${provider}/${id}` served by auth-gateway `/v1/models`, when using a gateway. */
	gatewayModelIds?: string[];
}


export interface DiscoveredModel {
	intelligence: number;
	intelligenceSource: "omp" | "estimate";
	key: string; // `${provider}/${id}`
	model: Model<Api>;
	isFree: boolean;
	supportedEfforts: EffortLevel[];
	telemetrySamples: number;
	profile: ModelProfile;
	effectiveTps: number;
	effectiveTtftMs: number;
	recentErrorPenalty: number;
	quotaPressure: number;
	quotaExhausted: boolean;
	/** Measured judge latency (EMA ms), when this model has served as the classifier. */
	judgeMs?: number;
	judgeSamples: number;
	/** Cooling down after a failed or timed-out judge call. */
	judgeBlocked: boolean;
}

export interface TelemetryEntry {
	emaTps: number;
	emaTtftMs: number;
	samples: number;
	consecutiveErrors: number;
	lastErrorAt?: number;
	/** Epoch ms until which this model is quarantined due to a policy/privacy/400/403/404 error. */
	blockedUntil?: number;
	blockReason?: string;
	lastUsedAt: number;
	judgeMs?: number;
	judgeSamples?: number;
	judgeFails?: number;
	judgeBlockedUntil?: number;
}

export type TelemetryStore = Record<string, TelemetryEntry>;

export interface ModelOverride {
	intelligence?: Partial<Record<EffortLevel, number>>;
	baseTps?: number;
	quotaWeight?: number;
	/** Selection weight for a healthy, qualifying free model (default: 1; higher is preferred). */
	freeWeight?: number;
	disabled?: boolean;
	/** Treat as free, e.g. during a time-limited promo that the model's list price does not show. */
	free?: boolean;
}

export type EscalationTrigger = "step_overflow" | "tool_errors" | "context_growth" | "verification_failed";

export interface MidTaskEscalationConfig {
	enabled: boolean;
	/** Escalate easy (d1/d2) tasks that still require tool calls after this many tool turns. */
	easyTurnLimit: number;
	/** Escalate after this many consecutive tool-error turns on any non-frontier task. */
	toolErrorThreshold: number;
	/** Reassess d1–d3 tasks at d4 after at least two tool turns and this much context growth. */
	contextGrowthTokens: number;
	/** Maximum mid-task escalations allowed per user prompt (default: 1 to protect KV cache). */
	maxEscalationsPerTask: number;
}

export interface AntigravityReplayConfig {
	/** Enable automatic pruning + far-history summarization when replaying into Antigravity CLI (150KB ACP limit). */
	enabled: boolean;
	/** Target UTF-8 replay byte ceiling (leaves headroom under OMP's 150,000-byte hard cap). */
	maxReplayBytes: number;
	/** Number of recent user turns whose tool results are kept verbatim during Stage 1 pruning. */
	protectedRecentTurns: number;
	/** Max UTF-8 bytes kept per folded older tool result during Stage 1 pruning. */
	oldToolResultPreviewBytes: number;
	/** Target UTF-8 byte budget reserved for lossless recent messages during Stage 2 summarization. */
	recentBudgetBytes: number;
	/** Timeout for the lightweight far-history summarizer LLM call (ms). */
	summarizeTimeoutMs: number;
}

export interface MidTaskState {
	requiresImages?: boolean;
	startedAt?: number;
	failedTurns?: number;
	verificationFailed?: boolean;
	taskDifficulty?: Difficulty;
	active: boolean;
	initialDifficulty: Difficulty;
	currentDifficulty: Difficulty;
	kind: TaskKind;
	toolTurns: number;
	consecutiveToolErrors: number;
	escalations: number;
	startContextTokens: number;
	/** Stop reason of the latest assistant turn, for the decision log. */
	lastStopReason?: string;
}

export interface EscalationSignal {
	trigger: EscalationTrigger;
	nextDifficulty: Difficulty;
	detail: string;
}

export interface RouterConfig {
	lowUsageHours?: LowUsageHours;
	enabled: boolean;
	/** Providers eligible for routing (default: your 4 annual-plan providers). */
	allowedProviders: string[];
	/**
	 * Providers billed by a plan quota rather than per token. Their list prices are ignored;
	 * token cost is quota weight x live quota pressure instead.
	 */
	subscriptionProviders: string[];
	/** OpenCode Go plan: sets each model's monthly dollar allowance (default: "go"). */
	opencodeGoPlan: GoPlan;
	/** Append every routing decision and task outcome to the local decision log. */
	decisionLog: boolean;
	/** Re-scan interval for dynamic model & free-tier discovery (ms). */
	scanIntervalMs: number;
	/** Background refresh interval for 5h/7d provider quota snapshots (ms). */
	quotaRefreshIntervalMs: number;
	/** Timeout for fast difficulty classifier call (ms). */
	classifierTimeoutMs: number;
	/**
	 * Judge models to try first, in order. Empty (default): pick automatically from OMP scores,
	 * measured judge latency and quota cost.
	 */
	classifierModels: string[];
	/**
	 * Objective weights balancing speed, token/prefill cost, and quota preservation.
	 * Higher `prefillWeight` makes the router stickier on long contexts to protect KV cache.
	 */
	weights: {
		latency: number;
		prefillToken: number;
		outputToken: number;
		quota: number;
	};
	/**
	 * Minimum relative improvement (0-1) required before switching away from the current model
	 * when the current model already satisfies the difficulty intelligence floor.
	 */
	switchHysteresis: number;
	/**
	 * Context token threshold for stronger cache protection on d1–d2, after free-tier
	 * preference and eligibility have been applied.
	 */
	cacheKeepContextTokens: number;
	/** Target thinking effort for free/promotional reasoning models (clamped to each model's max supported effort; default: "max"). */
	freeModelEffort: EffortLevel;
	/** Whether to allow `*-contributor` models that require opting in to training on request data (default: false). */
	allowTrainingModels: boolean;
	/** Automatic mid-task escalation rules when a task proves harder than initially classified. */
	midTaskEscalation: MidTaskEscalationConfig;
	/** Context pruning & far-history summarization settings for Antigravity CLI's 150KB ACP replay cap. */
	antigravityReplay: AntigravityReplayConfig;
	/** Per-model manual overrides keyed by `${provider}/${id}`. */



	modelOverrides: Record<string, ModelOverride>;
}

export interface CandidateEvaluation {
	intelligenceSource: "omp" | "estimate" | "override";
	successPrior: number;
	failurePenalty: number;
	modelKey: string;
	model: Model<Api>;
	effort: EffortLevel;
	tier: ModelTier;
	isFree: boolean;
	billing: Billing;
	/** Routed one difficulty level up because this provider has quota to spare before reset. */
	greedy: boolean;
	/** Intelligence bar this candidate had to clear (one level higher when greedy). */
	requiredIntelligence: number;
	isSameModel: boolean;
	intelligence: number;
	estimatedPrefillTokens: number;
	estimatedThinkingTokens: number;
	estimatedLatencySec: number;
	/** List-price USD; 0 for free and subscription models. */
	estimatedTokenCost: number;
	quotaPressure: number;
	totalScore: number; // lower is better
}

export interface RouteDecision {
	chosen: CandidateEvaluation;
	switchedModel: boolean;
	keptCache: boolean;
	classification: Classification;
	contextTokens: number;
	reason: string;
	alternatives: CandidateEvaluation[];
}
