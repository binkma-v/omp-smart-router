import { type AssistantMessage, isContextOverflow } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import {
	AntigravityContextManager,
	createDefaultSummarizer,
	type GenericMessage,
	isAntigravityModel,
	parseReplayLimitError,
	type TrimStats,
} from "./antigravity-context.ts";
import { scanAvailableModels, updateQuotaPressure } from "./catalog.ts";
import { classifyPrompt, type PreviousTask } from "./classifier.ts";
import {
	appendDecision,
	type DecisionRecord,
	describeCandidate,
	formatDecisionLog,
	overrideDirection,
	readDecisions,
	routeRecord,
} from "./decisions.ts";
import { ALLOWANCE_PROVIDER, ALLOWANCE_TTL_MS, fetchGoAllowances } from "./allowance.ts";
import { AA_REFRESH_MS, buildAaIndex, fetchAaSnapshot, fetchAaSnapshotFromUrl, matchAaCapabilities } from "./aa.ts";
import {
	ANTIGRAVITY_PROVIDER,
	computeProviderQuotaState,
	fetchAntigravityQuota,
	fetchQuotaSnapshot,
	formatQuotaReport,
	quotaKeyForModel,
	quotaKeyProvider,
	trackQuotaUsage,
} from "./quota.ts";
import { chooseRoute, evaluateMidTaskEscalation, type RouteInput } from "./scorer.ts";
import { loadRates, RATE_REFRESH_MS } from "./rates.ts";
import { recordWorkload } from "./workload.ts";
import {
	CONFIG_PATH,
	loadAaSnapshot,
	loadConfig,
	loadProviderCooldown,
	loadQuotaSnapshot,
	loadTelemetry,
	loadWorkload,
	patchConfig,
	recordJudgeTelemetry,
	recordTurnTelemetry,
	saveAaSnapshot,
	saveProviderCooldown,
	saveQuotaSnapshot,
	saveTelemetry,
	saveWorkload,
} from "./storage.ts";
import {
	type Classification,
	type DiscoveredModel,
	type Difficulty,
	domainForKind,
	TASK_DOMAINS,
	type TaskDomain,
	type EffortLevel,
	type MidTaskState,
	FREE_MAX_DIFFICULTY,
	OUTPUT_SCALE_TOKENS,
	type QuotaSnapshot,
	type RouteDecision,
	type RouterConfig,
	type TelemetryStore,
} from "./types.ts";

const STATUS_KEY = "smart-router";
const SCENE_ENTRY = "omp-smart-router.scene";

interface SceneState {
	manual?: TaskDomain;
	auto?: TaskDomain;
	pending?: TaskDomain;
	large?: boolean;
	modelOff?: boolean;
}

function sceneLabel(scene: SceneState): string {
	return scene.manual ? `manual/${scene.manual}` : `auto/${scene.auto ?? "general"}`;
}

// A side question or a single conflicting prediction shouldn't move a long session. Turns without a
// clear prediction of their own (inherited, uncertain, general) neither confirm nor cancel a pending switch.
function selectScene(scene: SceneState, rating: Classification, longContext: boolean): TaskDomain {
	const predicted = rating.domain ?? domainForKind(rating.kind);
	if (!scene.manual && !rating.holdCurrent && !rating.uncertain && !rating.domainInherited && predicted !== "general") {
		if (!scene.auto || scene.auto === predicted || scene.pending === predicted) {
			scene.auto = predicted;
			scene.pending = undefined;
		} else {
			scene.pending = predicted;
		}
	}
	scene.large ||= longContext || (rating.taskDifficulty ?? rating.difficulty) >= 4;
	return scene.manual ?? scene.auto ?? predicted;
}

interface ActiveSetting {
	model?: string;
	effort?: string;
}

const ACCOUNT_LIMIT = /\b(?:individual|account|subscription|plan|organization)(?:'s)? (?:usage |rate )?(?:quota|limit)\b|\binsufficient_quota\b/i;
const RATE_LIMIT = /rate[ _-]limit|too many requests|(?:usage limit|quota) (?:reached|exceeded|exhausted)|\binsufficient_quota\b/i;
// Provider moderation rejected this conversation (e.g. Codex `invalid_prompt`). The block is tied to the
// prompt, not the model's health, so it gets a short quarantine and the fallback leaves that provider.
const PROMPT_POLICY = /\binvalid_prompt\b|flagged as potentially violating|violat\w* (?:our |the )?usage polic/i;
// Antigravity's CLI reports output-safety failures as a trailing warning or a
// finished turn with that warning as text. Treat it as prompt-bound moderation:
// short quarantine and fail over outside the provider, never the same provider.
const CONTENT_SAFETY = /blocked by content safety filters?|output retries exhausted after \d+ attempts?/i;
const PROMPT_POLICY_QUARANTINE_MS = 10 * 60_000;
// The model itself can't serve this account: missing, forbidden, or barred by a data policy.
const MODEL_UNAVAILABLE = /unknown model|unsupported model|model_not_found|\bmodel\b[^.\n]{0,80}(?:not (?:found|enabled|supported|available)|does not exist|unsupported)|trains on request data|data policy|privacy|permission[ _](?:denied|error)|do(?:es)? not have (?:access|permission)|not enabled for/i;
// Any other HTTP 400 may be about this one request, so the model is only skipped briefly.
const BAD_REQUEST_QUARANTINE_MS = 10 * 60_000;
const RETRY_ENABLED = lookup("retry.enabled");
const RETRY_MODEL_FALLBACK = lookup("retry.modelFallback");
const RETRY_FALLBACK_CHAINS = lookup("retry.fallbackChains");
const SELECTOR_EFFORT = /:(?:off|minimal|low|medium|high|xhigh|max|persistent|auto|inherit)$/;

function selectorProvider(selector: string): string | undefined {
	const slash = selector.indexOf("/");
	return slash > 0 ? selector.slice(0, slash) : undefined;
}

function quotaResetDelay(message: string): number {
	// OMP appends the provider reset hint as `retry-after-ms=<ms>`; honour it before
	// falling back to prose ("resets in ...") or the 20-minute default.
	const retryAfterMs = message.match(/\bretry-after-ms\s*[:=]\s*(\d+(?:\.\d+)?)/i);
	if (retryAfterMs) {
		const ms = Number(retryAfterMs[1]);
		if (Number.isFinite(ms) && ms > 0) return ms;
	}
	const retryAfterSeconds = message.match(/\bretry-after\s*[:=]\s*["']?(\d+(?:\.\d+)?)\b/i);
	if (retryAfterSeconds) {
		const seconds = Number(retryAfterSeconds[1]);
		if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
	}
	const reset = message.match(/\bresets?\s+in\s+(?=\d)(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+)\s*s)?/i);
	const seconds = reset ? Number(reset[1] ?? 0) * 86400 + Number(reset[2] ?? 0) * 3600 +
		Number(reset[3] ?? 0) * 60 + Number(reset[4] ?? 0) : 0;
	return seconds > 0 ? seconds * 1000 : 20 * 60_000;
}

function formatDecisionSummary(decision: RouteDecision, scene?: SceneState, note?: string): string {
	const { chosen, classification, contextTokens, switchedModel, keptCache } = decision;
	const cacheTag = !switchedModel && keptCache && contextTokens >= 16_000 ? "keep-cache · " : "";
	const tierTag = chosen.isFree ? "free" : chosen.tier;
	const mode = scene ? (scene.manual ? "manual/" : "auto/") : "";
	const domain = classification.domain ?? domainForKind(classification.kind);
	const phase = classification.phase ? "/" + classification.phase : "";
	const task = mode + domain + phase + (classification.continued ? " ↪" : "");
	const noteTag = note ? `${note} · ` : "";
	return `router: d${classification.difficulty} · ${task} · ${noteTag}${cacheTag}${chosen.modelKey}:${chosen.effort} (${tierTag})`;
}

function formatModelsTable(catalog: readonly DiscoveredModel[]): string {
	const sorted = [...catalog].sort((a, b) => {
		const order = { free: 0, fast: 1, balanced: 2, frontier: 3 };
		return order[a.profile.tier] - order[b.profile.tier] || b.intelligence - a.intelligence;
	});

	const lines = [
		`Discovered ${sorted.length} models (${sorted.filter((m) => m.isFree).length} free/promo):`,
		"TIER      | MODEL                                   | INT    SOURCE     | TPS  | QUOTA | Q-PRES | CTX",
		"----------+-----------------------------------------+-------------------+------+-------+--------+-----",
	];
	for (const m of sorted) {
		const qStr = `${m.intelligence.toFixed(1).padEnd(6)} ${m.intelligenceSource}`.padEnd(17);
		const ctxK = `${Math.round((m.model.contextWindow ?? 0) / 1000)}k`;
		const qPres = m.quotaExhausted ? "EXH!  " : `${m.quotaPressure.toFixed(2)}x`.padStart(6);
		const errMark = m.recentErrorPenalty > 0 ? " !" : "";
		lines.push(
			`${m.profile.tier.padEnd(9)} | ${m.key.slice(0, 39).padEnd(39)} | ${qStr} | ${String(Math.round(m.effectiveTps)).padStart(4)} | ${m.profile.quotaWeight.toFixed(2).padStart(5)} | ${qPres} | ${ctxK}${errMark}`,
		);
	}
	return lines.join("\n");
}

function formatForecast(forecast: NonNullable<RouteDecision["chosen"]["forecast"]>): string {
	const parts = [`~${forecast.requests} requests`, `$${forecast.listUsd.toFixed(3)} list equivalent`];
	if (forecast.short !== undefined) parts.push(`5h ~${(100 * forecast.short).toFixed(1)}%`);
	if (forecast.weekly !== undefined) parts.push(`7d ~${(100 * forecast.weekly).toFixed(1)}%`);
	return `Task forecast: ${parts.join(" | ")}`;
}

function formatTrimSummary(stats: TrimStats): string {
	const beforeK = `${(stats.beforeBytes / 1000).toFixed(1)}KB`;
	const afterK = `${(stats.afterBytes / 1000).toFixed(1)}KB`;
	const details: string[] = [];
	if (stats.prunedThinking > 0) details.push(`${stats.prunedThinking} thinking`);
	if (stats.prunedToolResults > 0) details.push(`${stats.prunedToolResults} tool outputs`);
	if (stats.prunedToolCalls > 0) details.push(`${stats.prunedToolCalls} tool args`);
	if (stats.summarizedMessages > 0) {
		const via = stats.summarizerModel ? ` via ${stats.summarizerModel}` : " (extractive)";
		details.push(`${stats.summarizedMessages} older msgs summarized${via}`);
	}
	const scope = stats.scope === "delta" ? "delta " : "";
	const tail = details.length > 0 ? ` [${details.join(", ")}]` : "";
	return `Antigravity ${scope}replay ${stats.mode}: ${beforeK} -> ${afterK}${tail}`;
}

function reportProviders(
	config: RouterConfig,
	catalog: readonly DiscoveredModel[],
	quota: QuotaSnapshot,
): string[] {
	const groups = Object.keys(quota.providers).filter((key) => key !== quotaKeyProvider(key));
	if (config.allowedProviders.length > 0) {
		return [...config.allowedProviders, ...groups.filter((key) => config.allowedProviders.includes(quotaKeyProvider(key)))];
	}
	return [...new Set([...catalog.map((m) => m.model.provider), ...Object.keys(quota.providers)])];
}

function formatStatusReport(
	config: RouterConfig,
	scene: SceneState,
	pinned: boolean,
	catalog: readonly DiscoveredModel[],
	quota: QuotaSnapshot,
	lastDecision: RouteDecision | undefined,
	lastTrim?: TrimStats,
): string {
	const freeList = catalog.filter((m) => m.isFree).map((m) => m.key);
	const providers = reportProviders(config, catalog, quota);
	const providerSummary =
		config.allowedProviders.length > 0
			? config.allowedProviders.join(", ")
			: `all (${providers.join(", ") || "none"})`;
	const lines = [
		`Smart Router: ${config.enabled && !scene.modelOff ? "ON" : "OFF"}${pinned ? " (PINNED for this session)" : ""}`,
		`Scene: ${sceneLabel(scene)} · model: ${scene.modelOff ? "manual" : pinned ? "pinned" : config.enabled ? "auto" : "off"}`,
		`Providers: ${providerSummary}`,
		`Models scanned: ${catalog.length} (${freeList.length} free: ${freeList.join(", ") || "none"})`,
		`Config: ${CONFIG_PATH}`,
		"",
		formatQuotaReport(quota, providers, Date.now(), config.lowUsageHours),
	];

	if (lastDecision) {
		const { chosen, classification, contextTokens, switchedModel, keptCache, alternatives } = lastDecision;
		lines.push(
			"",
			`Last turn: d${classification.difficulty} (${classification.kind}, out=${classification.outputScale}, ${classification.source} ${classification.classifierMs}ms)`,
			`Chosen: ${chosen.modelKey}:${chosen.effort} | switched=${switchedModel} | keptCache=${keptCache} | ctx=${contextTokens} tok | re-prefill=${chosen.estimatedPrefillTokens} tok`,
			"Task: " + formatDecisionSummary(lastDecision, scene) + (classification.uncertain ? " | uncertain" : ""),
			`INT: ${chosen.intelligence} (${chosen.intelligenceSource})`,
			`Easier turns: ${classification.easierTurns ?? 0}/2 | step down: ${Boolean(classification.stepDown)} | failure penalty: ${chosen.failurePenalty.toFixed(2)}`,
			`Reason: ${lastDecision.reason}`,
		);
		if (alternatives.length > 0) {
			lines.push(
				"Alternatives: " +
					alternatives
						.map((a) => `${a.modelKey}:${a.effort}(Q${a.intelligence},s=${a.totalScore.toFixed(2)})`)
						.join(" | "),
			);
		}
	}
	if (config.antigravityReplay.enabled) {
		const capK = `${Math.round(config.antigravityReplay.maxReplayBytes / 1000)}KB`;
		lines.push(
			lastTrim
				? `Antigravity replay guard: ON (cap ${capK}; last: ${formatTrimSummary(lastTrim)})`
				: `Antigravity replay guard: ON (cap ${capK}, prune + far-history summarize)`,
		);
	}
	return lines.join("\n");
}

export default function smartRouter(pi: ExtensionAPI): void {
	let config: RouterConfig = loadConfig();
	let telemetry: TelemetryStore = loadTelemetry();
	let quota: QuotaSnapshot = loadQuotaSnapshot();
	let workload = loadWorkload();
	let quotaRefreshInFlight: Promise<void> | undefined;
	let aaSnapshot = loadAaSnapshot();
	let aaRefreshInFlight: Promise<boolean> | undefined;
	let nextAaAttempt = 0;
	let catalog: DiscoveredModel[] = [];
	let lastScanAt = 0;
	let lastDecision: RouteDecision | undefined;
	const previousTasks: PreviousTask[] = [];
	let taskState: MidTaskState | undefined;
	let turnStartedAt: number | undefined;
	let firstTokenAt: number | undefined;
	// OMP re-runs before_agent_start for the same prompt when a hook changes the model; the
	// prompt routed here is not classified again until its first turn has started.
	let routedPrompt: { session: string; prompt: string; at: number } | undefined;
	let turnSetting: ActiveSetting | undefined;
	const pinnedSessions = new Set<string>();
	const agyContext = new AntigravityContextManager();
	let scene: SceneState = {};
	let lastApplied: { session: string; model?: string; effort?: string } | undefined;
	let warnedConfigError: string | undefined;

	const activeSetting = (ctx: ExtensionContext): ActiveSetting => ({
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		effort: ctx.model?.reasoning ? String(pi.getThinkingLevel()) : undefined,
	});
	const noteApplied = (ctx: ExtensionContext, chosen: { modelKey: string; model: { reasoning?: boolean } }) => {
		lastApplied = {
			session: ctx.sessionManager.getSessionId(),
			model: chosen.modelKey,
			effort: chosen.model.reasoning ? String(pi.getThinkingLevel()) : undefined,
		};
	};
	const log = (record: DecisionRecord) => {
		if (config.decisionLog) appendDecision(record);
	};

	const triggerQuotaRefresh = (): Promise<void> => {
		if (quotaRefreshInFlight) return quotaRefreshInFlight;

		const allowanceAllowed =
			config.allowedProviders.length === 0 || config.allowedProviders.includes(ALLOWANCE_PROVIDER);
		const allowancesDue =
			allowanceAllowed &&
			(catalog.length === 0 || catalog.some((m) => m.model.provider === ALLOWANCE_PROVIDER)) &&
			Date.now() - (quota.allowances?.fetchedAt ?? 0) >= ALLOWANCE_TTL_MS;
		const antigravityDue =
			(config.allowedProviders.length === 0 || config.allowedProviders.includes(ANTIGRAVITY_PROVIDER)) &&
			(catalog.length === 0 || catalog.some((m) => m.model.provider === ANTIGRAVITY_PROVIDER));
		// Each source applies as soon as it lands: a slow `agy` (often over ssh) must not hold back the rest.
		const apply = (next: QuotaSnapshot | undefined) => {
			if (!next || (Object.keys(next.providers).length === 0 && (next.gatewayModelIds?.length ?? 0) === 0)) return;
			quota = trackQuotaUsage(quota, next, config.lowUsageHours);
			saveQuotaSnapshot(quota);
			// Force catalog rebuild on next turn so updated 5h/7d pressures & gateway models apply immediately.
			lastScanAt = 0;
		};
		const ratesUrl = config.quotaCalibrationUrl;
		const ratesDue = quota.calibration?.source !== (ratesUrl || "local") ||
			Date.now() - quota.calibration.fetchedAt >= RATE_REFRESH_MS;
		quotaRefreshInFlight = Promise.all([
			fetchQuotaSnapshot(undefined, config.lowUsageHours).then(apply),
			ratesDue ? loadRates(ratesUrl).then((calibration) => {
				quota = { ...quota, calibration };
				saveQuotaSnapshot(quota);
				lastScanAt = 0;
			}).catch(() => {
				// A missing mirror or busy broker cannot block routing. Cached rates expire in the catalog.
			}) : undefined,
			antigravityDue
				? fetchAntigravityQuota(config.antigravityUsageCommand, undefined, config.lowUsageHours).then(apply)
				: undefined,
			allowancesDue
				? fetchGoAllowances().then((allowances) => {
						if (!allowances) return;
						quota = { ...quota, allowances };
						saveQuotaSnapshot(quota);
						lastScanAt = 0;
					})
				: undefined,
		])
			.then(() => {})
			.finally(() => {
				quotaRefreshInFlight = undefined;
			});

		return quotaRefreshInFlight;
	};

	const aaApiKey = () => config.aa?.apiKey ?? process.env.AA_API_KEY;
	const aaSnapshotUrl = () => config.aa?.snapshotUrl?.trim() || process.env.AA_SNAPSHOT_URL?.trim();

	const triggerAaRefresh = (force = false): Promise<boolean> | undefined => {
		const snapshotUrl = aaSnapshotUrl();
		const apiKey = aaApiKey();
		if (!snapshotUrl && !apiKey) return;
		const now = Date.now();
		if (!force && (now < nextAaAttempt || (aaSnapshot.webMatches !== undefined &&
			now - aaSnapshot.fetchedAt < (config.aa?.refreshIntervalMs ?? AA_REFRESH_MS)))) return;
		if (aaRefreshInFlight) return aaRefreshInFlight;
		aaRefreshInFlight = (snapshotUrl ? fetchAaSnapshotFromUrl(snapshotUrl) : fetchAaSnapshot(apiKey!))
			.then((next) => {
				aaSnapshot = next;
				saveAaSnapshot(next);
				lastScanAt = 0;
				nextAaAttempt = 0;
				return true;
			})
			.catch(() => {
				nextAaAttempt = Date.now() + 15 * 60_000;
				return false;
			})
			.finally(() => {
				aaRefreshInFlight = undefined;
			});
		return aaRefreshInFlight;
	};

	const refreshForRouting = async () => {
		void triggerAaRefresh();
		const now = Date.now();
		const crossedReset = Object.values(quota.providers).some(provider =>
			provider.windows.some(w => w.resetsAt && w.resetsAt > quota.updatedAt && w.resetsAt <= now));
		if (!crossedReset && now - quota.updatedAt < config.quotaRefreshIntervalMs) return;
		const timeout = Promise.withResolvers<void>();
		const timer = setTimeout(timeout.resolve, 1200);
		try {
			await Promise.race([triggerQuotaRefresh(), timeout.promise]);
		} finally {
			clearTimeout(timer);
		}
	};

	/** Quota state key for a model: its quota group when one is known, else the provider. */
	const quotaKey = (provider: string, modelId: string) =>
		quotaKeyForModel(provider, modelId, Object.keys(quota.providers));

	const quotaWithCooldowns = (now = Date.now(), available?: readonly { provider: string }[]): QuotaSnapshot => {
		let providers = quota.providers;
		const observed = new Map<string, number>();
		for (const [model, stats] of Object.entries(telemetry)) {
			const provider = selectorProvider(model);
			if (provider && (stats.blockedUntil ?? 0) > now && ACCOUNT_LIMIT.test(stats.blockReason ?? "")) {
				const key = quotaKey(provider, model.slice(provider.length + 1));
				observed.set(key, Math.max(observed.get(key) ?? 0, stats.blockedUntil!));
			}
		}
		const keys = [...Object.keys(quota.providers), ...observed.keys()];
		const providersToCheck =
			config.allowedProviders.length > 0
				? [...new Set([
						...config.allowedProviders,
						...keys.filter((key) => config.allowedProviders.includes(quotaKeyProvider(key))),
					])]
				: [...new Set([
						...(available ? available.map(m => m.provider) : catalog.map(m => m.model.provider)),
						...config.subscriptionProviders,
						...keys,
					])];
		for (const provider of providersToCheck) {
			const until = Math.max(loadProviderCooldown(provider), observed.get(provider) ?? 0);
			if (until <= now) continue;
			if (providers === quota.providers) providers = { ...providers };
			const state = providers[provider];
			providers[provider] = {
				provider,
				fetchedAt: state?.fetchedAt ?? now,
				windows: [...(state?.windows ?? []), {
					id: "account backoff", usedFraction: 1, durationMs: until - now, resetsAt: until,
				}],
				pressureMultiplier: 6,
				exhausted: true,
				summary: "account rate limited",
			};
		}
		return providers === quota.providers ? quota : { ...quota, providers };
	};

	const exhaustedProviders = (now: number) => new Set(Object.values(quotaWithCooldowns(now).providers)
		.filter(({ provider, windows, fetchedAt }) =>
			computeProviderQuotaState(provider, windows, fetchedAt, now, config.lowUsageHours).exhausted)
		.map((state) => state.provider));

	const refreshCatalog = (ctx: ExtensionContext, force = false): DiscoveredModel[] => {
		const now = Date.now();
		if (!force && catalog.length > 0 && now - lastScanAt < config.scanIntervalMs) {
			updateQuotaPressure(catalog, config, quotaWithCooldowns(now), now);
			return catalog;
		}
		config = loadConfig();
		telemetry = loadTelemetry();
		const available = ctx.modelRegistry.getAvailable();
		// A broken config offers no models, so nothing (judge included) runs outside the user's limits.
		catalog = config.loadError ? []
			: scanAvailableModels(available, config, telemetry, quotaWithCooldowns(now, available), now, aaSnapshot);
		lastScanAt = now;
		return catalog;
	};

	const updateStatus = (ctx: ExtensionContext, text?: string): void => {
		if (!ctx.hasUI) return;
		if (!config.enabled || scene.modelOff) {
			ctx.ui.setStatus(STATUS_KEY, config.loadError ? "router: off · config error"
				: scene.modelOff ? "router: off · manual model" : "router: off");
			return;
		}
		const sessionId = ctx.sessionManager.getSessionId();
		if (pinnedSessions.has(sessionId)) {
			ctx.ui.setStatus(STATUS_KEY, "router: pinned");
			return;
		}
		ctx.ui.setStatus(STATUS_KEY, text ?? (lastDecision ? formatDecisionSummary(lastDecision, scene) : `router: ${sceneLabel(scene)} · model auto`));
	};

	const saveScene = (ctx: ExtensionContext) => {
		pi.appendEntry(SCENE_ENTRY, { ...scene, session: ctx.sessionManager.getSessionId() });
	};

	// Re-read a broken config until the user fixes it, and say why routing is paused.
	const checkConfig = (ctx: ExtensionContext) => {
		if (config.loadError) {
			config = loadConfig();
			lastScanAt = 0;
		}
		if (!config.loadError) {
			warnedConfigError = undefined;
			return;
		}
		updateStatus(ctx);
		if (ctx.hasUI && warnedConfigError !== config.loadError) {
			warnedConfigError = config.loadError;
			ctx.ui.notify(`Smart router is paused: can't load ${CONFIG_PATH} (${config.loadError}). Fix the file; it was left untouched.`, "warning");
		}
	};

	// OMP 19.7 does not dispatch model_changed to extensions. Check before any
	// routing action, including the first prompt after /model or a cycle shortcut.
	const canSwitch = (ctx: ExtensionContext): boolean => {
		const session = ctx.sessionManager.getSessionId();
		checkConfig(ctx);
		if (!config.enabled || scene.modelOff) return false;
		if (ctx.agent.kind === "sub") return true;
		const before = activeSetting(ctx);
		if (lastApplied?.session === session && lastApplied.model && before.model && lastApplied.model !== before.model) {
			const change = ctx.sessionManager.getBranch().findLast(e => e.type === "model_change" &&
				(!e.role || e.role === "default" || e.role === "fallback"));
			if (change?.type === "model_change" && (change.role === "fallback" || change.resolvedModelIsFallback) &&
				change.model.replace(SELECTOR_EFFORT, "") === before.model) {
				lastApplied = { session, ...before };
			} else {
				const { session: _, ...from } = lastApplied;
				log({ t: "override", session, from, to: before, direction: overrideDirection(catalog, from, before) });
				scene.modelOff = true;
				routedPrompt = undefined;
				saveScene(ctx);
				updateStatus(ctx);
				if (ctx.hasUI) ctx.ui.notify("Manual model selected. Router off for this session; /router on to resume.", "info");
				return false;
			}
		}
		return !pinnedSessions.has(session);
	};

	const applyRoute = async (input: RouteInput, onDeclined: (decision: RouteDecision) => void) => {
		let pool = input.catalog;
		for (;;) {
			const decision = chooseRoute({ ...input, catalog: pool, workload });
			if (!decision) return;
			if (!decision.switchedModel || await pi.setModel(decision.chosen.model)) {
				if (decision.chosen.model.reasoning) pi.setThinkingLevel(decision.chosen.effort);
				return decision;
			}
			onDeclined(decision);
			// A model declined by OMP cannot become usable by changing its effort.
			pool = pool.filter((item) => item.key !== decision.chosen.modelKey);
		}
	};

	/** True when OMP's own retry engine will move a failed turn on `modelKey` to a configured fallback. */
	const ompChainCovers = (modelKey: string): boolean => {
		const scope = pi.pi.settings;
		if (RETRY_ENABLED?.get(scope) !== true || RETRY_MODEL_FALLBACK?.get(scope) !== true) return false;
		const chains = RETRY_FALLBACK_CHAINS?.get(scope) as Record<string, readonly string[]> | undefined;
		if (!chains) return false;
		const provider = selectorProvider(modelKey);
		return [modelKey, provider && `${provider}/*`, "default"].some((entry) => !!entry && (chains[entry]?.length ?? 0) > 0);
	};

	const recover = async (ctx: ExtensionContext, models: readonly DiscoveredModel[], from: string, reason: string) => {
		const session = ctx.sessionManager.getSessionId();
		const prior = lastDecision?.classification;
		const fallback = await applyRoute({
			catalog: models.filter((item) => item.key !== from),
			completedTurns: taskState?.toolTurns,
			classification: {
				...prior,
				difficulty: taskState?.currentDifficulty ?? prior?.difficulty ?? 3,
				kind: prior?.kind ?? "qa",
				domain: scene.manual ?? scene.auto ?? prior?.domain,
				outputScale: prior?.outputScale ?? "m",
				expectedOutputTokens: prior?.expectedOutputTokens ?? OUTPUT_SCALE_TOKENS.m,
				classifierMs: 0,
				source: "heuristic",
				holdCurrent: false,
			},
			contextTokens: ctx.getContextUsage()?.tokens ?? 0,
			requiresImages: taskState?.requiresImages,
			config,
		}, (declined) => log({
			t: "recover", session, from, to: describeCandidate(declined.chosen), reason, applied: false,
		}));
		log({ t: "recover", session, from, to: fallback && describeCandidate(fallback.chosen), reason, applied: !!fallback });
		if (fallback) noteApplied(ctx, fallback.chosen);
		updateStatus(ctx, fallback ? formatDecisionSummary(fallback, scene, "recovered") : "router: no usable fallback");
		if (ctx.hasUI) {
			ctx.ui.notify(fallback
				? `Smart router switched to ${fallback.chosen.modelKey}. Failed requests aren't resent by the router.`
				: "Smart router found no usable fallback; the active model was not changed.", "warning");
		}
		return fallback;
	};

	const resetReplayState = (ctx: ExtensionContext) => {
		agyContext.resetSession(ctx.sessionManager.getSessionId());
	};

	const openSession = (ctx: ExtensionContext) => {
		const session = ctx.sessionManager.getSessionId();
		const saved = ctx.sessionManager.getBranch().findLast(entry => entry.type === "custom" && entry.customType === SCENE_ENTRY);
		scene = {};
		if (saved?.type === "custom") {
			const data = saved.data as SceneState & { session: string };
			if (data?.session === session) scene = { ...data };
		}
		lastApplied = { session, ...activeSetting(ctx) };
		lastDecision = undefined;
		routedPrompt = undefined;
		taskState = undefined;
		turnSetting = undefined;
		previousTasks.length = 0;
		resetReplayState(ctx);
	};

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind === "sub") return;
		openSession(ctx);
		refreshCatalog(ctx, true);
		// Non-blocking background refresh of 5h/7d quotas.
		void triggerQuotaRefresh();
		void triggerAaRefresh();
		checkConfig(ctx);
		updateStatus(ctx);
	});

	for (const resetEvent of ["session_switch", "session_clear", "session_compact", "session_branch", "session_tree"] as const) {
		pi.on(resetEvent, async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			if (resetEvent === "session_compact") {
				resetReplayState(ctx);
				return;
			}
			openSession(ctx);
			if (resetEvent === "session_clear") {
				scene = { manual: scene.manual, modelOff: scene.modelOff };
				saveScene(ctx);
			}
			updateStatus(ctx);
		});
	}

	pi.on("input", async (_event, ctx) => {
		if (ctx.agent.kind !== "sub") canSwitch(ctx);
	});

	// Non-destructively adapt context sent to Antigravity CLI when replaying >150KB
	// (Stage 1: strip thinking + fold old tool outputs; Stage 2: summarize far history + keep recent turns;
	// Stage 3: hard byte ceiling + prefix lock so subsequent Antigravity turns stay in 1M live `resume` mode).
	pi.on("context", async (event, ctx) => {
		if (config.loadError || !config.antigravityReplay.enabled) return;
		if (!isAntigravityModel(ctx.model)) return;

		const sessionId = ctx.sessionManager.getSessionId();
		const models = refreshCatalog(ctx);
		const prepared = await agyContext.prepareContext({
			sessionId,
			messages: event.messages as unknown as GenericMessage[],
			model: ctx.model,
			cfg: config.antigravityReplay,
			summarize: createDefaultSummarizer(models, config, ctx),
		});

		if (!prepared.messages) return;

		const { stats } = prepared;
		if (!stats.reusedLock && stats.mode !== "none") {
			log({
				t: "context_trim",
				session: sessionId,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				mode: stats.mode,
				scope: stats.scope,
				beforeBytes: stats.beforeBytes,
				afterBytes: stats.afterBytes,
				prunedThinking: stats.prunedThinking,
				prunedToolResults: stats.prunedToolResults,
				prunedToolCalls: stats.prunedToolCalls,
				summarizedMessages: stats.summarizedMessages,
				summarizerModel: stats.summarizerModel,
			});
			if (ctx.hasUI) {
				ctx.ui.notify(formatTrimSummary(stats), "info");
			}
		}

		return { messages: prepared.messages as typeof event.messages };
	});

	const routePrompt = async (prompt: string, hasImages: boolean, ctx: ExtensionContext) => {
		await refreshForRouting();
		const models = refreshCatalog(ctx);
		const activeTask = taskState?.active ? lastDecision?.classification : undefined;
		const rating = await classifyPrompt(prompt, hasImages, models, config, ctx, previousTasks, activeTask);
		const contextTokens = ctx.getContextUsage()?.tokens ?? 0;
		const nextScene = { ...scene };
		const domain = selectScene(nextScene, rating, contextTokens >= config.cacheKeepContextTokens);
		const stableScene = Boolean(scene.large && (scene.manual ?? scene.auto ?? "general") === domain);
		const classification = { ...rating, domain, holdCurrent: rating.holdCurrent &&
			(rating.continued || lastDecision?.classification.domain === domain) };
		const attempts = classification.judgeAttempts;
		if (attempts?.length) {
			telemetry = loadTelemetry();
			for (const attempt of attempts) {
				recordJudgeTelemetry(telemetry, attempt.model, attempt);
				if (!attempt.ok) lastScanAt = 0; // let the next prompt see the cooldown
			}
			saveTelemetry(telemetry);
		}
		const rawEffort = pi.getThinkingLevel();
		const currentEffort: EffortLevel | undefined =
			rawEffort === "low" ||
			rawEffort === "medium" ||
			rawEffort === "high" ||
			rawEffort === "xhigh" ||
			rawEffort === "max"
				? rawEffort
				: undefined;

		const input: RouteInput = {
			catalog: refreshCatalog(ctx), classification, stableScene, workload,
			currentModelKey: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			currentEffort, contextTokens, requiresImages: hasImages, config,
		};
		return { input, nextScene };
	};

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.reason !== "prompt") return;
		if (ctx.agent.kind === "sub") return;
		const sessionId = ctx.sessionManager.getSessionId();
		if (!canSwitch(ctx)) {
			updateStatus(ctx);
			return;
		}

		if (routedPrompt?.session === sessionId && routedPrompt.prompt === event.prompt &&
			Date.now() - routedPrompt.at < 120_000) {
			return; // same prompt, retried by OMP after our model switch: already routed
		}

		const before = activeSetting(ctx);
		if (lastApplied?.session === sessionId && lastApplied.effort !== undefined &&
			before.effort !== undefined && lastApplied.effort !== before.effort) {
			const { session: _, ...from } = lastApplied;
			log({ t: "override", session: sessionId, from, to: before, direction: overrideDirection(catalog, from, before) });
		}

		const { input, nextScene } = await routePrompt(event.prompt, Boolean(event.images?.length), ctx);
		if (ctx.sessionManager.getSessionId() !== sessionId || !canSwitch(ctx)) return;
		const decision = await applyRoute(input, (declined) => log(routeRecord(sessionId, event.prompt, declined, before, false)));
		if (!decision) {
			updateStatus(ctx, "router: no usable model");
			if (ctx.hasUI) ctx.ui.notify("Smart router found no usable model; the active model was not changed. Use /router quota or /model.", "warning");
			return;
		}
		const { classification, contextTokens } = decision;
		noteApplied(ctx, decision.chosen);
		const sceneChanged = scene.auto !== nextScene.auto || scene.large !== nextScene.large;
		scene = nextScene;
		if (sceneChanged) saveScene(ctx);
		routedPrompt = { session: sessionId, prompt: event.prompt, at: Date.now() };
		log(routeRecord(sessionId, event.prompt, decision, before, true));

		lastDecision = decision;
		turnSetting = undefined;
		taskState = {
			startedAt: Date.now(),
			failedTurns: 0,
			active: true,
			requiresImages: Boolean(event.images?.length),
			taskDifficulty: classification.taskDifficulty,
			initialDifficulty: classification.difficulty,
			currentDifficulty: classification.difficulty,
			kind: classification.kind,
			toolTurns: 0,
			consecutiveToolErrors: 0,
			escalations: 0,
			startContextTokens: contextTokens,
		};

		updateStatus(ctx, formatDecisionSummary(decision, scene));
	});

	pi.on("turn_start", async (_event, ctx) => {
		turnStartedAt = Date.now();
		firstTokenAt = undefined;
		routedPrompt = undefined;
		turnSetting = activeSetting(ctx);
	});

	pi.on("turn_end", async (event, ctx) => {
		const child = ctx.agent.kind === "sub";
		const msg = event.message;
		if (msg.role !== "assistant") return;

		const assistant = msg as AssistantMessage;
		if (taskState?.active) taskState.lastStopReason = assistant.stopReason;
		const key = assistant.provider && assistant.model ? `${assistant.provider}/${assistant.model}` : turnSetting?.model;
		if (key) turnSetting = { ...turnSetting, model: key };

		const sessionIdForReplay = ctx.sessionManager.getSessionId();
		const turnModel = assistant.provider ? { provider: assistant.provider, api: assistant.api } : ctx.model;
		const assistantText = assistant.stopReason === "stop"
			? assistant.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")
			: "";
		const safetyTextMatch = isAntigravityModel(turnModel) && /agent executor error:/i.test(assistantText)
			? assistantText.match(CONTENT_SAFETY)
			: undefined;
		const safetyTextFailure = Boolean(safetyTextMatch);

		if (key && (assistant.stopReason === "error" || safetyTextFailure)) {
			const errMsg = assistant.stopReason === "error"
				? assistant.errorMessage ?? ""
				: safetyTextMatch?.[0] ?? "";
			if (safetyTextFailure && taskState?.active) taskState.lastStopReason = "error";
			const status = assistant.errorStatus;

			// Antigravity ACP replay limit error: never globally quarantine Gemini for 24h.
			// Reset the ACP session lock and tighten the per-session replay budget; fall back if repeated.
			const replayErr = parseReplayLimitError(errMsg);
			if (replayErr && isAntigravityModel(turnModel)) {
				const { tightenedBudget, consecutiveErrors } = agyContext.noteReplayLimitError(
					sessionIdForReplay,
					replayErr.limitBytes,
					config.antigravityReplay.maxReplayBytes,
				);
				// Keep the next route from rotating to a sibling Antigravity model
				// that shares the same replay wall; trim may still fit on retry.
				telemetry = loadTelemetry();
				recordTurnTelemetry(telemetry, key, {
					isError: true,
					quarantineReason: errMsg.slice(0, 140),
					quarantineMs: 15 * 60_000,
				});
				saveTelemetry(telemetry);
				lastScanAt = 0;
				if (!child && consecutiveErrors >= 2 && canSwitch(ctx)) {
					await recover(ctx, refreshCatalog(ctx, true).filter((m) => !isAntigravityModel(m.model)), key,
						`repeated antigravity replay limit (${replayErr.actualBytes}B > ${replayErr.limitBytes}B)`);
					return;
				}
				log({
					t: "recover",
					session: sessionIdForReplay,
					from: key,
					reason: `antigravity replay ${replayErr.actualBytes}B > ${replayErr.limitBytes}B; reset ACP lock & tightened budget to ${tightenedBudget}B`,
				});
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Antigravity replay hit ${(replayErr.actualBytes / 1000).toFixed(0)}KB/${(replayErr.limitBytes / 1000).toFixed(0)}KB limit; tightened budget to ${(tightenedBudget / 1000).toFixed(0)}KB — resend to continue on Gemini.`,
						"warning",
					);
				}
				return;
			}

			if (isAntigravityModel(turnModel)) {
				agyContext.noteTurnCompleted(sessionIdForReplay, turnModel, false);
			}

			// A too-long conversation says nothing about the model; omp compacts and retries it.
			if (isContextOverflow(assistant)) return;

			const isPromptPolicy = PROMPT_POLICY.test(errMsg) || CONTENT_SAFETY.test(errMsg);
			const isUnavailable = status === 403 || status === 404 || MODEL_UNAVAILABLE.test(errMsg);
			const isRateLimit = !isPromptPolicy && (status === 429 || RATE_LIMIT.test(errMsg));
			const accountLimit = isRateLimit && ACCOUNT_LIMIT.test(errMsg);
			const quarantineReason = isPromptPolicy || isRateLimit || isUnavailable || status === 400
				? errMsg.slice(0, 140) || (isRateLimit ? "rate limited" : `HTTP ${status}`)
				: undefined;
			// Undefined keeps the default 24 h quarantine.
			const quarantineMs = isPromptPolicy
				? PROMPT_POLICY_QUARANTINE_MS
				: isRateLimit ? quotaResetDelay(errMsg)
				: isUnavailable ? undefined : BAD_REQUEST_QUARANTINE_MS;
			if (accountLimit && quarantineMs !== undefined && turnModel?.provider) {
				// Only the exhausted quota group backs off; sibling groups keep serving.
				saveProviderCooldown(quotaKey(turnModel.provider, key.slice(key.indexOf("/") + 1)), Date.now() + quarantineMs);
			}

			telemetry = loadTelemetry();
			recordTurnTelemetry(telemetry, key, {
				isError: true,
				quarantineReason,
				quarantineMs,
			});
			saveTelemetry(telemetry);
			lastScanAt = 0;

			// The child's native retry engine owns its ordered fallback chain.
			if (!child) {
				// OMP walks `retry.fallbackChains` for this same failure right after turn_end. Switching here too
				// makes OMP walk the chain of the router's pick instead, and two chains that point at each other
				// ping-pong without end. Let OMP own in-turn recovery; the quarantine above steers the next route.
				// A safety notice emitted as normal text ends the turn without an OMP error to retry, so recover directly.
				if (quarantineReason && (safetyTextFailure || !ompChainCovers(key))) {
					const models = refreshCatalog(ctx, true);
					// Same-provider siblings share the moderation layer that just refused this prompt.
					const otherProviders = isPromptPolicy && turnModel?.provider
						? models.filter((m) => m.model.provider !== turnModel.provider)
						: models;
					if (canSwitch(ctx)) await recover(ctx, otherProviders.length > 0 ? otherProviders : models, key, quarantineReason);
				}
				void triggerQuotaRefresh();
			}
			return;
		}

		agyContext.noteTurnCompleted(sessionIdForReplay, turnModel, assistant.stopReason !== "aborted");
		if (child) return;

		const now = Date.now();
		const outputTokens = assistant.usage?.output ?? 0;
		// Time to first token, then throughput over the streaming part only.
		const ttftMs = turnStartedAt && firstTokenAt ? firstTokenAt - turnStartedAt : undefined;
		const streamMs = turnStartedAt ? now - (firstTokenAt ?? turnStartedAt) : 0;
		if (key && outputTokens >= 25 && streamMs > 300) {
			telemetry = loadTelemetry();
			recordTurnTelemetry(telemetry, key, { tps: outputTokens / (streamMs / 1000), ttftMs });
			saveTelemetry(telemetry);
		}
		turnStartedAt = undefined;
		firstTokenAt = undefined;

		// Mid-task escalation: only runs when tools were invoked (i.e. another turn is coming).
		if (!taskState?.active || event.toolResults.length === 0 || !canSwitch(ctx)) return;

		taskState.toolTurns += 1;
		const hadToolError = event.toolResults.some((r) => Boolean(r.isError));
		if (hadToolError) taskState.failedTurns = (taskState.failedTurns ?? 0) + 1;
		const failedIds = new Set(event.toolResults.filter((r) => r.isError).map((r) => r.toolCallId));
		const failedCheck = assistant.content.some((part) => {
			if (part.type !== "toolCall" || !failedIds.has(part.id)) return false;
			if (/^(test|verify|lint|typecheck)$/.test(part.name)) return true;
			if (!/^(bash|shell|exec)$/.test(part.name)) return false;
			const command = String(part.arguments?.command ?? part.arguments?.cmd ?? "");
			return /(?:^|&&|\|\||;|\n)\s*(?:(?:python3? -m )?pytest|(?:npm|bun|pnpm|yarn|go|cargo) (?:run )?(?:test|lint|typecheck)|tsc|make check)\b/.test(command);
		});
		taskState.verificationFailed = failedCheck || (hadToolError && lastDecision?.classification.phase === "verification");
		taskState.consecutiveToolErrors = hadToolError ? taskState.consecutiveToolErrors + 1 : 0;

		const contextTokens = ctx.getContextUsage()?.tokens ?? (assistant.usage?.totalTokens || taskState.startContextTokens);
		const signal = evaluateMidTaskEscalation(taskState, contextTokens, config.midTaskEscalation);
		if (!signal) return;

		await refreshForRouting();
		const models = refreshCatalog(ctx);
		const currentModelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		if (!canSwitch(ctx)) return;
		const effortBefore = pi.getThinkingLevel();
		const escalatedDecision = await applyRoute({
			catalog: models,
			completedTurns: taskState.toolTurns,
			classification: {
				...lastDecision?.classification,
				continued: true,
				holdCurrent: false,
				stepDown: false,
				easierTurns: 0,
				taskDifficulty: Math.max(signal.nextDifficulty, taskState.taskDifficulty ?? 1) as Difficulty,
				phase: hadToolError ? "analysis" : lastDecision?.classification.phase,
				difficulty: signal.nextDifficulty,
				kind: taskState.kind,
				domain: scene.manual ?? scene.auto ?? lastDecision?.classification.domain,
				outputScale: signal.nextDifficulty >= 4 ? "l" : "m",
				expectedOutputTokens:
					signal.nextDifficulty >= 4 ? OUTPUT_SCALE_TOKENS.l : OUTPUT_SCALE_TOKENS.m,
				classifierMs: 0,
				source: "heuristic",
			},
			currentModelKey,
			currentEffort: lastDecision?.chosen.effort,
			contextTokens,
			requiresImages: taskState.requiresImages,
			// Bypass anti-flapping hysteresis during an explicit mid-task escalation.
			config: { ...config, switchHysteresis: 0 },
		}, (declined) => log({
			t: "escalate", session: ctx.sessionManager.getSessionId(), trigger: signal.trigger, detail: signal.detail,
			ctx: contextTokens, changed: false, applied: false, from: currentModelKey, to: describeCandidate(declined.chosen),
		}));

		if (!escalatedDecision) return;

		const changed = escalatedDecision.switchedModel ||
			(escalatedDecision.chosen.model.reasoning && effortBefore !== escalatedDecision.chosen.effort);

		log({
			t: "escalate", session: ctx.sessionManager.getSessionId(), trigger: signal.trigger, detail: signal.detail,
			ctx: contextTokens, changed, from: currentModelKey, to: describeCandidate(escalatedDecision.chosen),
		});
		if (changed) noteApplied(ctx, escalatedDecision.chosen);
		taskState.currentDifficulty = signal.nextDifficulty;
		taskState.taskDifficulty = escalatedDecision.classification.taskDifficulty;
		taskState.consecutiveToolErrors = 0;
		// Reclassifying the same model at the same effort spends no switch budget.
		if (!changed) {
			lastDecision = escalatedDecision;
			updateStatus(ctx);
			return;
		}
		taskState.escalations += 1;
		lastDecision = {
			...escalatedDecision,
			reason: `mid-task escalation (${signal.detail}) -> ${escalatedDecision.chosen.modelKey}:${escalatedDecision.chosen.effort}`,
		};

		updateStatus(ctx, formatDecisionSummary(lastDecision, scene, `escalated (${signal.trigger})`));
		if (ctx.hasUI) {
			ctx.ui.notify(`Smart router escalated mid-task: ${lastDecision.reason}`, "info");
		}
	});

	pi.on("message_update", async (_event, ctx) => {
		if (ctx.agent.kind === "sub") return;
		if (turnStartedAt && firstTokenAt === undefined) firstTokenAt = Date.now();
	});

	pi.on("before_subagent_spawn", async (event, ctx) => {
		if (!canSwitch(ctx)) return;
		await refreshForRouting();
		const models = refreshCatalog(ctx, true);
		if (!canSwitch(ctx)) return;

		const spawn = event as { patterns?: string[]; modelRole?: string; agent?: string };
		const prior = taskState?.active ? lastDecision?.classification : undefined;
		const difficulty = prior?.difficulty ?? 3;
		const now = Date.now();
		const exhausted = exhaustedProviders(now);

		// Preserve the configured selectors and their effort when healthy. Only append
		// one fallback per other provider: another model on a full account won't help.
		const domain = scene.manual ?? scene.auto ?? prior?.domain ?? "general";
		const allowed = config.sceneModels?.[domain];
		const selectors = spawn.patterns ?? [];
		const active = activeSetting(ctx).model;
		const prefersCheap = prior && difficulty <= FREE_MAX_DIFFICULTY &&
			(!spawn.modelRole || spawn.modelRole === "default" || spawn.modelRole === "task");
		const preferred = selectors.length || prefersCheap || !active ? selectors : [active];
		const usable = preferred.filter((selector) => {
			const key = selector.replace(SELECTOR_EFFORT, "");
			if (allowed && (!allowed.includes(key) || !models.some(m => m.key === key))) return false;
			const provider = selectorProvider(key);
			const free = models.find((m) => m.key === key)?.isFree ?? false;
			const group = provider && quotaKey(provider, key.slice(provider.length + 1));
			return (!provider || free || (!exhausted.has(provider) && !exhausted.has(group!) &&
				loadProviderCooldown(provider) <= now)) &&
				(telemetry[key]?.blockedUntil ?? 0) <= now;
		});
		const represented = new Set(usable.map(selectorProvider));
		let pool = models.filter((item) => !represented.has(item.model.provider));
		const first = usable[0];
		let firstFallback: RouteDecision["chosen"] | undefined;
		for (;;) {
			const route = chooseRoute({
				catalog: pool, workload,
				classification: {
					difficulty, kind: prior?.kind ?? "code", outputScale: "m", domain,
					expectedOutputTokens: OUTPUT_SCALE_TOKENS.m, classifierMs: 0, source: "heuristic",
				},
				contextTokens: 0,
				requiresImages: spawn.modelRole === "vision",
				config,
			});
			if (!route) break;
			const { chosen } = route;
			firstFallback ??= chosen;
			usable.push(chosen.model.reasoning ? `${chosen.modelKey}:${chosen.effort}` : chosen.modelKey);
			pool = pool.filter((item) => item.model.provider !== chosen.model.provider);
		}
		if (!usable.length) {
			return { block: true, reason: "Smart router found no usable subagent model. Check /router quota." };
		}
		log({
			t: "subagent", session: ctx.sessionManager.getSessionId(), agent: spawn.agent, role: spawn.modelRole,
			d: difficulty, to: first ? { model: first } : firstFallback && describeCandidate(firstFallback),
		});
		return { model: usable, note: `router: d${difficulty} · ${usable.length} model option${usable.length === 1 ? "" : "s"}` };
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (ctx.agent.kind === "sub" || !taskState?.active || !lastDecision) return;
		taskState.active = false;
		if (taskState.lastStopReason === "stop" && !taskState.verificationFailed) {
			workload = loadWorkload();
			recordWorkload(workload, taskState.kind, taskState.initialDifficulty, taskState.toolTurns);
			saveWorkload(workload);
		}
		log({
			t: "outcome",
			session: ctx.sessionManager.getSessionId(),
			...(turnSetting ?? activeSetting(ctx)),
			d: taskState.currentDifficulty,
			toolTurns: taskState.toolTurns,
			failedTurns: taskState.failedTurns ?? 0,
			escalations: taskState.escalations,
			verificationFailed: Boolean(taskState.verificationFailed),
			stop: taskState.lastStopReason,
			ms: taskState.startedAt ? Date.now() - taskState.startedAt : undefined,
		});
		const leafId = ctx.sessionManager.getLeafId();
		if (leafId) {
			previousTasks.push({
				sessionId: ctx.sessionManager.getSessionId(),
				leafId,
				classification: lastDecision.classification,
				toolTurns: taskState.toolTurns,
				failedTurns: taskState.failedTurns,
			});
			if (previousTasks.length > 4) previousTasks.shift();
		}
	});

	pi.registerCommand("router", {
		description: "Smart model router: /router [status|scene [auto|" + TASK_DOMAINS.join("|") + "]|quota|on|off|pin|unpin|scan|models|log [days]|dryrun <prompt>|aa]",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const [sub = "status", ...rest] = trimmed.split(/\s+/);
			const cmd = sub.toLowerCase();
			const sessionId = ctx.sessionManager.getSessionId();

			config = loadConfig();
			lastScanAt = 0;
			if (config.loadError) {
				warnedConfigError = undefined; // an explicit command always repeats the warning
				checkConfig(ctx);
				return;
			}
			if (cmd !== "on" && cmd !== "off") canSwitch(ctx);

			if (cmd === "scene") {
				const requested = rest.join(" ").toLowerCase();
				if (requested) {
					const domain = TASK_DOMAINS.find(d => d === requested);
					if (!domain && requested !== "auto") {
						ctx.ui.notify(`Usage: /router scene auto|${TASK_DOMAINS.join("|")}`, "warning");
						return;
					}
					scene = { manual: domain, modelOff: scene.modelOff };
					saveScene(ctx);
					routedPrompt = undefined;
					updateStatus(ctx, `router: ${sceneLabel(scene)} · model auto`);
				}
				const mode = !config.enabled || scene.modelOff ? "off" : pinnedSessions.has(sessionId) ? "pinned" : "auto";
				ctx.ui.notify(`Scene: ${sceneLabel(scene)} · model: ${mode}. Choices: auto, ${TASK_DOMAINS.join(", ")}`, "info");
				return;
			}

			if (cmd === "on") {
				if (!config.enabled) config = patchConfig({ enabled: true });
				if (scene.modelOff) {
					scene.modelOff = false;
					saveScene(ctx);
				}
				lastApplied = { session: sessionId, ...activeSetting(ctx) };
				routedPrompt = undefined;
				pinnedSessions.delete(sessionId);
				updateStatus(ctx, `router: ${sceneLabel(scene)} · model auto`);
				ctx.ui.notify("Smart router enabled.", "info");
				return;
			}

			if (cmd === "off") {
				config = patchConfig({ enabled: false });
				updateStatus(ctx);
				ctx.ui.notify("Smart router disabled.", "info");
				return;
			}

			if (cmd === "pin") {
				pinnedSessions.add(sessionId);
				updateStatus(ctx);
				ctx.ui.notify(
					`Pinned session to ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "current model"}.`,
					"info",
				);
				return;
			}

			if (cmd === "unpin") {
				pinnedSessions.delete(sessionId);
				updateStatus(ctx);
				ctx.ui.notify(canSwitch(ctx) ? "Unpinned session; automatic routing resumed." : "Unpinned; router is off. Use /router on to resume.", "info");
				return;
			}

			if (cmd === "aa") {
				if (!aaSnapshotUrl() && !aaApiKey()) {
					ctx.ui.notify("No AA source configured: set aa.snapshotUrl / AA_SNAPSHOT_URL, or set AA_API_KEY / aa.apiKey in smart-router.json.", "warning");
					return;
				}
				const refreshed = await triggerAaRefresh(true);
				const scanned = refreshCatalog(ctx, true);
				if (!refreshed) {
					ctx.ui.notify("AA fetch failed; keeping the previous snapshot (if any). Check the key/network.", "warning");
					return;
				}
				const index = buildAaIndex(aaSnapshot);
				const matched = scanned.filter((m) => matchAaCapabilities(index, m.model.id, m.model.name)).length;
				ctx.ui.notify(
					`AA scores: ${Object.keys(aaSnapshot.models).length} API models, ${aaSnapshot.webMatches} with derived public benchmark scores, ${matched}/${scanned.length} catalog matches. ${aaSnapshot.webMatches ? "" : "No web supplement; using API only."}`,
					"info",
				);
				return;
			}

			if (cmd === "quota") {
				await triggerQuotaRefresh();
				const scanned = refreshCatalog(ctx, true);
				const q = quotaWithCooldowns();
				ctx.ui.notify(formatQuotaReport(q, reportProviders(config, scanned, q), Date.now(), config.lowUsageHours), "info");
				return;
			}

			if (cmd === "scan") {
				await triggerQuotaRefresh();
				const scanned = refreshCatalog(ctx, true);
				const freeKeys = scanned.filter((m) => m.isFree && !m.quotaExhausted).map((m) => m.key);
				ctx.ui.notify(
					`Scanned ${scanned.length} models. Free/promo with quota (${freeKeys.length}): ${freeKeys.join(", ") || "none"}`,
					"info",
				);
				const current = activeSetting(ctx).model;
				if (current && ctx.model && canSwitch(ctx) && ctx.isIdle()) {
					const now = Date.now();
					const currentEntry = scanned.find((m) => m.key === current);
					if ((telemetry[current]?.blockedUntil ?? 0) > now ||
						(!currentEntry?.isFree && (currentEntry?.quotaExhausted || exhaustedProviders(now).has(ctx.model.provider)))) {
						await recover(ctx, scanned, current, "current model unavailable after scan");
					}
				}
				return;
			}

			if (cmd === "log") {
				const days = Math.max(1, Math.round(Number(rest[0])) || 7);
				ctx.ui.notify(formatDecisionLog(readDecisions(Date.now() - days * 86_400_000), days), "info");
				return;
			}

			if (cmd === "models") {
				const scanned = refreshCatalog(ctx);
				ctx.ui.notify(formatModelsTable(scanned), "info");
				return;
			}

			if (cmd === "dryrun") {
				const sample = rest.join(" ").trim();
				if (!sample) {
					ctx.ui.notify("Usage: /router dryrun <prompt>", "warning");
					return;
				}
				const { input, nextScene } = await routePrompt(sample, false, ctx);
				const decision = chooseRoute(input);
				if (!decision) {
					ctx.ui.notify("No eligible models found.", "warning");
					return;
				}
				const { classification } = decision;
				ctx.ui.notify(
					[
						formatDecisionSummary(decision, nextScene),
						`INT: ${decision.chosen.intelligence} (${decision.chosen.intelligenceSource})`,
						`Estimated success (prior): ${Math.round(decision.chosen.successPrior * 100)}% | failure penalty: ${decision.chosen.failurePenalty.toFixed(2)}`,
						...(decision.chosen.forecast ? [formatForecast(decision.chosen.forecast)] : []),
						`Dry run (${classification.source}, ${classification.classifierMs}ms):`,
						decision.reason,
						`re-prefill: ${decision.chosen.estimatedPrefillTokens} tok | est thinking: ${decision.chosen.estimatedThinkingTokens} tok | est latency: ${decision.chosen.estimatedLatencySec.toFixed(1)}s`,
					].join("\n"),
					"info",
				);
				return;
			}

			const scanned = refreshCatalog(ctx);
			ctx.ui.notify(
				formatStatusReport(
					config,
					scene,
					pinnedSessions.has(sessionId),
					scanned,
					quotaWithCooldowns(),
					lastDecision,
					agyContext.getLastStats(sessionId),
				),
				"info",
			);
		},
	});
}
