import {
	type Billing,
	type CandidateEvaluation,
	CAPABILITY_BLEND,
	CAPABILITY_DELTA_CAP,
	type CapabilityKey,
	type Classification,
	DEFAULT_TASK_PROFILES,
	domainForKind,
	CONTEXT_WEIGHT_BY_DIFFICULTY,
	DIFFICULTY_MIN_INTELLIGENCE,
	type Difficulty,
	type DiscoveredModel,
	EFFORT_LEVELS,
	type EffortLevel,
	type EscalationSignal,
	FREE_MAX_DIFFICULTY,
	GREEDY_PRESSURE,
	LATENCY_WEIGHT_BY_DIFFICULTY,
	type MidTaskEscalationConfig,
	type MidTaskState,
	type RouteDecision,
	type RouterConfig,
	type TaskDomain,
	THINKING_TOKEN_RATIO,
} from "./types.ts";

import { forecastTask, referencePrice } from "./budget.ts";
import { expectedRequests, type WorkloadHistory } from "./workload.ts";

export interface RouteInput {
	workload?: WorkloadHistory;
	completedTurns?: number;
	/** Keep a large session's incumbent only while it still clears this turn's requirements. */
	stableScene?: boolean;
	catalog: readonly DiscoveredModel[];
	classification: Classification;
	currentModelKey?: string;
	currentEffort?: EffortLevel;
	contextTokens: number;
	requiresImages?: boolean;
	config: RouterConfig;
}

const MIN_EFFORT: Record<Difficulty, EffortLevel> = {
	1: "low",
	2: "low",
	3: "medium",
	4: "high",
	5: "xhigh",
};

function reasoningEfforts(item: DiscoveredModel, input: RouteInput, difficulty: Difficulty): EffortLevel[] {
	const { classification, currentModelKey, currentEffort } = input;
	let floor = EFFORT_LEVELS.indexOf(MIN_EFFORT[difficulty]);
	// Preserve a stronger setting when continuing substantive work on this model, and in full
	// for an easy aside inside a hard task.
	if ((classification.continued || classification.holdCurrent) && item.key === currentModelKey && currentEffort) {
		const current = EFFORT_LEVELS.indexOf(currentEffort);
		floor = Math.max(floor, current - (classification.stepDown && !classification.holdCurrent ? 1 : 0));
	}
	const eligible = item.supportedEfforts.filter((effort) => EFFORT_LEVELS.indexOf(effort) >= floor);
	return eligible.length ? eligible : item.supportedEfforts.slice(-1);
}

/**
 * AA relative-strength adjustment for a task domain, in OMP int points.
 * Each AA dimension contributes (score - the model's own "general" score), so a
 * model strong at coding relative to its general level gains on code tasks and
 * loses nothing on general ones. Missing dimensions are dropped and the rest
 * renormalized; "writing" (no AA board) falls back to legal/strategy/general.
 * Returns 0 when the model has no usable AA scores.
 */
export function capabilityDelta(
	item: DiscoveredModel,
	domain: TaskDomain,
	config: RouterConfig,
): number {
	const caps = item.capabilities;
	if (!caps) return 0;
	const weights = { ...DEFAULT_TASK_PROFILES[domain], ...(config.taskProfiles?.[domain] ?? {}) };
	const scoreOf = (key: CapabilityKey): number | undefined => {
		const v = caps[key];
		if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
		if (key === "writing") {
			const fb = [caps.legal, caps.strategy, caps.general]
				.filter((x): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0);
			return fb.length ? fb.reduce((a, b) => a + b, 0) / fb.length : undefined;
		}
		return undefined;
	};
	const reference = scoreOf("general");
	if (reference === undefined) return 0;
	let weighted = 0;
	let totalWeight = 0;
	for (const [key, w] of Object.entries(weights)) {
		if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) continue;
		const score = scoreOf(key as CapabilityKey);
		if (score === undefined) continue;
		weighted += w * (score - reference);
		totalWeight += w;
	}
	if (!totalWeight) return 0;
	const blend = typeof config.capabilityBlend === "number" && Number.isFinite(config.capabilityBlend) && config.capabilityBlend >= 0
		? config.capabilityBlend : CAPABILITY_BLEND;
	const delta = blend * (weighted / totalWeight);
	return Math.max(-CAPABILITY_DELTA_CAP, Math.min(CAPABILITY_DELTA_CAP, delta));
}

function evaluateCandidate(
	item: DiscoveredModel,
	effort: EffortLevel,
	input: RouteInput,
	minIntelligence: number,
	requiredIntelligence: number,
	greedy: boolean,
	requests: number,
): CandidateEvaluation {
	const { classification, currentModelKey, contextTokens, config } = input;
	const isSameModel = item.key === currentModelKey;
	const override = config.modelOverrides[item.key]?.intelligence?.[effort];
	const explicit = typeof override === "number" && Number.isFinite(override) && override >= 0;
	const baseIntelligence = explicit ? override : item.intelligence;
	// Explicit per-effort overrides stay authoritative; AA scores only adjust the OMP baseline.
	const delta = explicit ? 0 : capabilityDelta(item, classification.domain ?? domainForKind(classification.kind), config);
	const intelligence = baseIntelligence + delta;

	// 1. Cold re-prefill tokens & latency incurred only when switching away from the active model.
	const estimatedPrefillTokens = isSameModel ? 0 : Math.max(0, contextTokens);
	const prefillLatencySec =
		estimatedPrefillTokens > 0 ? estimatedPrefillTokens / item.profile.prefillTps : 0;

	// Subscription list prices estimate plan burn, never a dollar bill.
	const billing: Billing = item.isFree
		? "free"
		: !item.payPerUse && config.subscriptionProviders.includes(item.model.provider) ? "subscription" : "metered";
	const metered = billing === "metered";
	const inputPricePerM = metered ? (item.cost?.input ?? 0) : 0;
	const cacheWritePricePerM = metered ? (item.cost?.cacheWrite || inputPricePerM) : 0;
	const outputPricePerM = metered ? (item.cost?.output ?? 0) : 0;

	const prefillCostUsd = (estimatedPrefillTokens / 1_000_000) * cacheWritePricePerM;

	// 2. Output + hidden reasoning token budget (effort sets the ceiling; actual thinking scales with difficulty).
	const difficultyThinkingScale = 0.25 + (classification.difficulty - 1) * 0.22;
	const estimatedThinkingTokens = item.model.reasoning
		? Math.round(classification.expectedOutputTokens * THINKING_TOKEN_RATIO[effort] * difficultyThinkingScale)
		: 0;
	const totalGeneratedTokens = classification.expectedOutputTokens + estimatedThinkingTokens;
	const outputCostUsd = (totalGeneratedTokens / 1_000_000) * outputPricePerM;

	// Free models intentionally run at max effort; avoid penalizing them into losing to paid models on easy turns.
	const latencyThinkingTokens = item.isFree
		? Math.min(
				estimatedThinkingTokens,
				Math.round(classification.expectedOutputTokens * THINKING_TOKEN_RATIO.low),
			)
		: estimatedThinkingTokens;
	const estimatedLatencySec =
		item.effectiveTtftMs / 1000 +
		prefillLatencySec +
		(classification.expectedOutputTokens + latencyThinkingTokens) / Math.max(10, item.effectiveTps);

	// 3. Normalized cost components so latency, prefill waste, output tokens, and 5h/7d quota are comparable.
	// Exhausted accounts are filtered before scoring; usable free models incur no quota pressure.
	const effectiveQuotaPressure = item.isFree ? 1.0 : item.quotaPressure;
	// Subscription tokens are paid in quota: scarcer models and tighter windows cost more per token.
	const quotaPerToken = item.profile.quotaWeight * effectiveQuotaPressure;
	const price = metered ? referencePrice(item.cost) : item.referencePrice;
	const forecast = !item.isFree && price
		? forecastTask(item, contextTokens, isSameModel, totalGeneratedTokens, requests) : undefined;

	const prefillRate = billing === "free" ? 0.45
		: forecast ? 1.0 : 1.0 + (metered ? inputPricePerM : quotaPerToken) * 0.25;
	const prefillPenalty = (estimatedPrefillTokens / 12_000) * prefillRate;

	// Use the same task horizon for both billing modes. 0.06 per $/M per
	// 2,000 tokens is 30 score units per billed dollar.
	const generatedUnits = totalGeneratedTokens / 2000;
	const taskCost = metered
		? 0.35 * generatedUnits * requests + 30 * (forecast?.listUsd ?? prefillCostUsd + outputCostUsd)
		: forecast && price ? quotaPerToken * forecast.listUsd / price * 5
		: item.isFree ? 0 : 0.35 * generatedUnits * quotaPerToken;

	// Staying for the warm cache is an easy-turn preference; hard turns go by capability.
	const longContextStayDiscount =
		isSameModel && contextTokens >= config.cacheKeepContextTokens && classification.difficulty <= 2 ? 0.55 : 1.0;

	const latencyTerm = (estimatedLatencySec / 10) * config.weights.latency *
		LATENCY_WEIGHT_BY_DIFFICULTY[classification.difficulty];
	const prefillTerm = prefillPenalty * config.weights.prefillToken *
		CONTEXT_WEIGHT_BY_DIFFICULTY[classification.difficulty];
	// For priced subscriptions, replace the single-call output estimate with the entire
	// workload in units of 200k reference tokens. Difficulty never discounts quota burn.
	const outputTerm = taskCost * config.weights.outputToken;
	const reserve = forecast ? Math.max(0, forecast.shareOfRemaining - 0.10) * 10 : 0;
	const quotaTerm = (quotaPerToken * longContextStayDiscount + reserve) * config.weights.quota;

	// Minimize expected loss. These are capability priors, not measured success rates.
	const demand = classification.demand;
	const reasoning = demand?.reasoning ?? classification.difficulty / 5;
	const novelty = demand?.novelty ?? 0;
	const uncertainty = demand?.uncertainty ?? 0;
	const target = minIntelligence + 3 * novelty + 2 * uncertainty;
	const successPrior = 1 / (1 + Math.exp((target - intelligence - 4) / 5));
	const taskValue = (classification.difficulty ** 2 / 3) *
		(1 + reasoning + novelty + uncertainty) * (1 - 0.35 * (demand?.execution ?? 0));
	const failurePenalty = taskValue * (1 - successPrior);

	// Cold-start exploration nudge on short sessions so newly discovered free models get real TPS samples.
	const freeExploreBonus =
		item.isFree && item.telemetrySamples === 0 && contextTokens < 4_000 ? 0.06 : 0;

	const freeWeight = config.modelOverrides[item.key]?.freeWeight ?? 1;
	const priority = item.isFree && classification.difficulty <= FREE_MAX_DIFFICULTY &&
		intelligence >= requiredIntelligence && item.recentErrorPenalty === 0 &&
		Number.isFinite(freeWeight) && freeWeight > 0 ? freeWeight : 1;
	const totalScore = (
		latencyTerm +
		prefillTerm +
		outputTerm +
		quotaTerm +
		item.recentErrorPenalty +
		failurePenalty -
		freeExploreBonus
	) / priority;

	return {
		modelKey: item.key,
		model: item.model,
		effort,
		tier: item.profile.tier,
		isFree: item.isFree,
		billing,
		greedy,
		requiredIntelligence,
		isSameModel,
		intelligence,
		baseIntelligence,
		capabilityDelta: delta,
		intelligenceSource: explicit ? "override" : delta !== 0 ? "aa" : item.intelligenceSource,
		successPrior,
		failurePenalty,
		estimatedPrefillTokens,
		estimatedThinkingTokens,
		estimatedLatencySec,
		estimatedTokenCost: metered ? forecast?.listUsd ?? prefillCostUsd + outputCostUsd : 0,
		forecast,
		quotaPressure: effectiveQuotaPressure,
		totalScore,
	};
}

function buildReason(
	chosen: CandidateEvaluation,
	switchedModel: boolean,
	keptCache: boolean,
	input: RouteInput,
): string {
	const { classification, contextTokens } = input;
	const ctxK = `${(contextTokens / 1000).toFixed(1)}k`;
	const tag = chosen.isFree ? "free" : chosen.tier;
	const qNote =
		chosen.quotaPressure !== 1.0 ? `, quota ${chosen.quotaPressure.toFixed(2)}x` : "";

	if (!switchedModel) {
		if (keptCache && contextTokens >= input.config.cacheKeepContextTokens) {
			return `d${classification.difficulty} (${classification.kind}), ctx ${ctxK}: kept KV cache on ${chosen.model.id} with effort=${chosen.effort}${qNote}`;
		}
		return `d${classification.difficulty} (${classification.kind}), ctx ${ctxK}: stayed on ${chosen.model.id}:${chosen.effort} (${tag}${qNote})`;
	}

	if (classification.difficulty >= 4) {
		return `d${classification.difficulty} (${classification.kind}): escalated to ${chosen.model.id}:${chosen.effort} (Q=${chosen.intelligence}, ~${chosen.estimatedLatencySec.toFixed(1)}s${qNote})`;
	}

	return `d${classification.difficulty} (${classification.kind}), ctx ${ctxK}: routed to ${chosen.model.id}:${chosen.effort} (${tag}, ~${chosen.estimatedLatencySec.toFixed(1)}s${qNote})`;
}

// Compare only explicitly versioned siblings from the same provider with identical prices.
function newerSamePrice(a: CandidateEvaluation, b: CandidateEvaluation): boolean {
	if (a.model.provider !== b.model.provider || a.billing !== b.billing) return false;
	const parse = (id: string) => /^(.+?)-(\d+(?:\.\d+)*)([-_].+)$/i.exec(id);
	const av = parse(a.model.id);
	const bv = parse(b.model.id);
	if (!av || !bv || av[1]!.toLowerCase() !== bv[1]!.toLowerCase() || av[3]!.toLowerCase() !== bv[3]!.toLowerCase()) return false;
	const ac = a.model.cost;
	const bc = b.model.cost;
	if (!ac || !bc || !(["input", "output", "cacheRead", "cacheWrite"] as const)
		.every((key) => Number.isFinite(ac[key]) && ac[key] === bc[key]) ||
		JSON.stringify(ac.longContext ?? null) !== JSON.stringify(bc.longContext ?? null)) return false;
	const left = av[2]!.split(".").map(Number);
	const right = bv[2]!.split(".").map(Number);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const delta = (left[i] ?? 0) - (right[i] ?? 0);
		if (delta !== 0) return delta > 0;
	}
	return false;
}

export function chooseRoute(input: RouteInput): RouteDecision | undefined {
	const { catalog, classification, contextTokens, config } = input;
	if (catalog.length === 0) return undefined;

	const minIntelligence = DIFFICULTY_MIN_INTELLIGENCE[classification.difficulty];
	const requiredWindow = Math.max(8192, contextTokens + classification.expectedOutputTokens);
	const allowed = config.sceneModels?.[classification.domain ?? domainForKind(classification.kind)];
	const pool = catalog.filter(({ model, key, quotaExhausted }) =>
		(!allowed || allowed.includes(key)) && !quotaExhausted && model.contextWindow >= requiredWindow &&
		(!input.requiresImages || model.input?.includes("image")),
	);

	const holdingFollowUp = classification.continued && classification.holdCurrent;
	const allCandidates: CandidateEvaluation[] = [];
	const requests = Math.max(1, Math.round(expectedRequests(input.workload, classification.kind, classification.difficulty)) -
		(input.completedTurns ?? 0));
	const switchLimit = config.maxTaskQuotaFraction ?? 0.5;
	for (const item of pool) {
		// Quota that would otherwise expire unused buys one difficulty level more on that provider.
		const greedy = !item.isFree && !item.payPerUse && item.quotaPressure < GREEDY_PRESSURE && !classification.holdCurrent &&
			classification.difficulty >= 2 && classification.difficulty < 5;
		const difficulty = (greedy ? classification.difficulty + 1 : classification.difficulty) as Difficulty;
		const requiredIntelligence = DIFFICULTY_MIN_INTELLIGENCE[difficulty];
		let efforts: readonly EffortLevel[];
		if (!item.model.reasoning) {
			efforts = ["low"];
		} else if (item.isFree && !(holdingFollowUp && item.key === input.currentModelKey)) {
			// Clamp target freeModelEffort to the highest effort this model actually supports.
			const targetIdx = EFFORT_LEVELS.indexOf(config.freeModelEffort);
			const bestFreeEffort =
				[...item.supportedEfforts]
					.reverse()
					.find((e) => EFFORT_LEVELS.indexOf(e) <= targetIdx) ??
				item.supportedEfforts[item.supportedEfforts.length - 1] ??
				"xhigh";
			efforts = [bestFreeEffort];
		} else {
			efforts = reasoningEfforts(item, input, difficulty);
		}

		for (const effort of efforts) {
			const candidate = evaluateCandidate(item, effort, input, minIntelligence, requiredIntelligence, greedy, requests);
			const forecast = candidate.forecast;
			if (forecast && !candidate.isSameModel &&
				((forecast.short ?? 0) > switchLimit || forecast.shareOfRemaining >= 1)) continue;
			allCandidates.push(candidate);
		}
	}


	if (allCandidates.length === 0) return undefined;

	const healthyKeys = new Set(pool
		.filter((item) => item.recentErrorPenalty === 0)
		.map((item) => item.key));
	const healthy = allCandidates.filter((c) => healthyKeys.has(c.modelKey));
	const available = healthy.length ? healthy : allCandidates;
	// Clear the difficulty bar first. On d4–d5, prefer a qualifying paid model.
	const qualifies = (c: CandidateEvaluation) => c.intelligence >= c.requiredIntelligence;
	const freeAllowed = classification.difficulty <= FREE_MAX_DIFFICULTY;
	let eligible = available.filter((c) => qualifies(c) && (freeAllowed || !c.isFree));
	if (!eligible.length) eligible = available.filter(qualifies);
	if (!eligible.length) {
		const maxQ = Math.max(...available.map((c) => c.intelligence));
		eligible = available.filter((c) => c.intelligence >= maxQ - 2);
	}

	// Pay-per-use models cost money on every request: use them only when nothing included qualifies.
	const payPerUse = new Set(pool.filter((item) => item.payPerUse).map((item) => item.key));
	let included = eligible.filter((c) => qualifies(c) && !payPerUse.has(c.modelKey));
	// A surplus-quota bar raised one level must not push the task onto a paid model.
	if (!included.length) {
		included = available.filter((c) => !payPerUse.has(c.modelKey) && (freeAllowed || !c.isFree) &&
			c.intelligence >= DIFFICULTY_MIN_INTELLIGENCE[classification.difficulty]);
	}
	if (included.length) eligible = included;

	// Do not sacrifice the task's capability floor for a cheaper, inadequate model.
	const highBurn = (c: CandidateEvaluation) => (c.forecast?.shareOfRemaining ?? 0) > 0.25;
	const lowBurn = eligible.filter(c => !highBurn(c));
	if (lowBurn.length) eligible = lowBurn;

	// A free candidate that fits wins over paid cache savings, except when carrying
	// on a hard task that has not stepped down. Hold-aside is handled separately.
	const continuingHardTask = classification.continued && !classification.stepDown &&
		(classification.taskDifficulty ?? classification.difficulty) > FREE_MAX_DIFFICULTY;
	const preferredFree = freeAllowed && healthy.length > 0 && !continuingHardTask
		? eligible.filter((c) => c.isFree && qualifies(c))
		: [];
	if (preferredFree.length) eligible = preferredFree;
	// Prefer the newest eligible sibling without suppressing fallbacks that cannot serve this request.
	eligible = eligible.filter((candidate, _, candidates) =>
		!candidates.some((other) => newerSamePrice(other, candidate)));
	const rated = eligible.filter((c) => c.intelligenceSource !== "estimate");
	if (rated.length) eligible = rated;
	if (preferredFree.length) {
		const best = Math.max(...eligible.map((c) => c.intelligence));
		eligible = eligible.filter((c) => c.intelligence >= best - 2);
	}

	eligible.sort((a, b) => a.totalScore - b.totalScore);

	let chosen = eligible[0]!;
	const bestSameModel = eligible.find((c) => c.isSameModel);
	const currentItem =
		input.currentModelKey !== undefined
			? catalog.find((m) => m.key === input.currentModelKey)
			: undefined;
	const currentUnhealthy =
		currentItem !== undefined &&
		(currentItem.recentErrorPenalty > 0 ||
			currentItem.quotaExhausted ||
			(!currentItem.isFree && currentItem.quotaPressure >= 2.0));

	let keptCache = chosen.isSameModel;

	// Compare efforts on the incumbent before applying the free-model preference.
	let held: CandidateEvaluation | undefined;
	if (!currentUnhealthy && (input.stableScene || classification.holdCurrent)) {
		for (const candidate of available) {
			if (!candidate.isSameModel || (input.stableScene && !qualifies(candidate)) ||
				(included.length && payPerUse.has(candidate.modelKey)) ||
				(lowBurn.length && highBurn(candidate))) continue;
			if (holdingFollowUp && candidate.effort === input.currentEffort) {
				held = candidate;
				break;
			}
			if (!held || candidate.totalScore < held.totalScore) held = candidate;
		}
	}
	if (held) {
		chosen = held;
		keptCache = true;
	}

	// Hysteresis & KV-cache protection: do not switch away from a healthy active model
	// unless the alternative delivers a clear margin over the best same-model effort.
	if (!held && !chosen.isSameModel && bestSameModel && !currentUnhealthy) {
		const isLongEasy =
			classification.difficulty <= 2 && contextTokens >= config.cacheKeepContextTokens;
		const steppingDown = classification.continued && chosen.intelligence < bestSameModel.intelligence;
		const requiredMargin = isLongEasy || steppingDown ? Math.max(config.switchHysteresis, 0.35) : config.switchHysteresis;

		if ((steppingDown && !classification.stepDown) || chosen.totalScore >= bestSameModel.totalScore * (1 - requiredMargin)) {
			chosen = bestSameModel;
			keptCache = true;
		}
	}

	const switchedModel = !chosen.isSameModel;
	const alternatives = eligible
		.filter((c) => !(c.modelKey === chosen.modelKey && c.effort === chosen.effort))
		.slice(0, 3);

	return {
		chosen,
		switchedModel,
		keptCache,
		classification,
		contextTokens,
		reason: buildReason(chosen, switchedModel, keptCache, input),
		alternatives,
	};
}

/**
 * Evaluate whether an active multi-turn tool-calling task has proven harder than initially classified
 * and should escalate to a stronger (model, effort) before the next turn executes.
 */
export function evaluateMidTaskEscalation(
	state: MidTaskState,
	contextTokens: number,
	cfg: MidTaskEscalationConfig,
): EscalationSignal | undefined {
	if (!cfg.enabled || !state.active) return undefined;
	if (state.escalations >= cfg.maxEscalationsPerTask) return undefined;
	if (state.currentDifficulty >= 5) return undefined;

	const contextDelta = Math.max(0, contextTokens - state.startContextTokens);

	if (state.verificationFailed) {
		const next = Math.min(5, Math.max(3, state.taskDifficulty ?? 1, state.currentDifficulty + 1)) as Difficulty;
		return { trigger: "verification_failed", nextDifficulty: next, detail: `verification failed -> d${next}` };
	}

	// 1. Consecutive tool errors indicate the current tier is struggling to resolve the task.
	if (state.consecutiveToolErrors >= cfg.toolErrorThreshold) {
		const next = Math.min(5, Math.max(3, state.currentDifficulty + 1)) as Difficulty;
		return {
			trigger: "tool_errors",
			nextDifficulty: next,
			detail: `${state.consecutiveToolErrors} consecutive tool-error turns -> d${next}`,
		};
	}

	// Growth across tool turns can expose a synthesis task even after a d3 reassessment.
	if (state.currentDifficulty <= 3 && state.toolTurns >= 2 && contextDelta >= cfg.contextGrowthTokens) {
		return {
			trigger: "context_growth",
			nextDifficulty: 4,
			detail: `context grew +${Math.round(contextDelta / 1000)}k tok on d${state.currentDifficulty} task -> d4`,
		};
	}

	const overTime = state.startedAt !== undefined && Date.now() - state.startedAt >= 90_000;
	if (state.currentDifficulty <= 2 && (state.toolTurns >= cfg.easyTurnLimit || overTime)) {
		const next = contextDelta >= cfg.contextGrowthTokens ? 4 : 3;
		return {
			trigger: "step_overflow",
			nextDifficulty: next,
			detail: `d${state.initialDifficulty} task reached ${overTime ? "90 seconds" : state.toolTurns + " tool turns"} -> d${next}`,
		};
	}

	return undefined;
}

