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

/** Minimum effective intelligence score required for each difficulty tier. */
export const DIFFICULTY_MIN_INTELLIGENCE: Record<Difficulty, number> = {
	1: 50,
	2: 64,
	3: 76,
	4: 85,
	5: 92,
};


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
}

export interface ModelProfile {
	/** Effective intelligence score (0-100) for each thinking effort level. */
	intelligence: Record<EffortLevel, number>;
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

export interface QuotaWindowSnapshot {
	id: string; // e.g. "5h", "7d", "monthly"
	usedFraction: number; // 0..1
	durationMs: number;
	resetsAt?: number;
	status?: string;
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
	/** True when a 5h or 7d window is effectively exhausted (>= 96% used). */
	exhausted: boolean;
	summary: string;
}

export interface QuotaSnapshot {
	updatedAt: number;
	providers: Record<string, ProviderQuotaState>;
	/** Authoritative list of `${provider}/${id}` served by auth-gateway `/v1/models`, when using a gateway. */
	gatewayModelIds?: string[];
}


export interface DiscoveredModel {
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
}

export type TelemetryStore = Record<string, TelemetryEntry>;

export interface ModelOverride {
	intelligence?: Partial<Record<EffortLevel, number>>;
	baseTps?: number;
	quotaWeight?: number;
	disabled?: boolean;
}

export type EscalationTrigger = "step_overflow" | "tool_errors" | "context_growth" | "verification_failed";

export interface MidTaskEscalationConfig {
	enabled: boolean;
	/** Escalate easy (d1/d2) tasks that still require tool calls after this many tool turns. */
	easyTurnLimit: number;
	/** Escalate after this many consecutive tool-error turns on any non-frontier task. */
	toolErrorThreshold: number;
	/** Escalate easy (d1/d2) tasks when context grows by at least this many tokens during the task. */
	contextGrowthTokens: number;
	/** Maximum mid-task escalations allowed per user prompt (default: 1 to protect KV cache). */
	maxEscalationsPerTask: number;
}

export interface MidTaskState {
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
}

export interface EscalationSignal {
	trigger: EscalationTrigger;
	nextDifficulty: Difficulty;
	detail: string;
}

export interface RouterConfig {
	enabled: boolean;
	/** Providers eligible for routing (default: your 4 annual-plan providers). */
	allowedProviders: string[];
	/** Re-scan interval for dynamic model & free-tier discovery (ms). */
	scanIntervalMs: number;
	/** Background refresh interval for 5h/7d provider quota snapshots (ms). */
	quotaRefreshIntervalMs: number;
	/** Timeout for fast difficulty classifier call (ms). */
	classifierTimeoutMs: number;
	/** Prefer these models (in order) for the lightweight classifier call. */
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
	 * Context token ceiling above which easy turns (d <= 2) strongly prefer keeping the
	 * current model and downgrading thinking effort instead of paying a cold re-prefill.
	 */
	cacheKeepContextTokens: number;
	/** Target thinking effort for free/promotional reasoning models (clamped to each model's max supported effort; default: "max"). */
	freeModelEffort: EffortLevel;
	/** Whether to allow `*-contributor` models that require opting in to training on request data (default: false). */
	allowTrainingModels: boolean;
	/** Automatic mid-task escalation rules when a task proves harder than initially classified. */
	midTaskEscalation: MidTaskEscalationConfig;
	/** Per-model manual overrides keyed by `${provider}/${id}`. */



	modelOverrides: Record<string, ModelOverride>;
}

export interface CandidateEvaluation {
	successPrior: number;
	failurePenalty: number;
	modelKey: string;
	model: Model<Api>;
	effort: EffortLevel;
	tier: ModelTier;
	isFree: boolean;
	isSameModel: boolean;
	intelligence: number;
	estimatedPrefillTokens: number;
	estimatedThinkingTokens: number;
	estimatedLatencySec: number;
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
