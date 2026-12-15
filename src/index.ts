import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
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
import { computeProviderQuotaState, fetchQuotaSnapshot, formatQuotaReport, trackQuotaUsage } from "./quota.ts";
import { chooseRoute, evaluateMidTaskEscalation, type RouteInput } from "./scorer.ts";
import {
	CONFIG_PATH,
	loadConfig,
	loadProviderCooldown,
	loadQuotaSnapshot,
	loadTelemetry,
	patchConfig,
	recordJudgeTelemetry,
	recordTurnTelemetry,
	saveProviderCooldown,
	saveQuotaSnapshot,
	saveTelemetry,
} from "./storage.ts";
import {
	type DiscoveredModel,
	type Difficulty,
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

interface ActiveSetting {
	model?: string;
	effort?: string;
}

const ACCOUNT_LIMIT = /\b(?:individual|account|subscription|plan|organization)(?:'s)? (?:usage |rate )?(?:quota|limit)\b|\binsufficient_quota\b/i;
const RATE_LIMIT = /rate[ _-]limit|too many requests|(?:usage limit|quota) (?:reached|exceeded|exhausted)|\binsufficient_quota\b/i;
const SELECTOR_EFFORT = /:(?:off|minimal|low|medium|high|xhigh|max|persistent|auto|inherit)$/;

function selectorProvider(selector: string): string | undefined {
	const slash = selector.indexOf("/");
	return slash > 0 ? selector.slice(0, slash) : undefined;
}

function quotaResetDelay(message: string): number {
	const reset = message.match(/\bresets?\s+in\s+(?=\d)(?:(\d+)\s*d\s*)?(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+)\s*s)?/i);
	const seconds = reset ? Number(reset[1] ?? 0) * 86400 + Number(reset[2] ?? 0) * 3600 +
		Number(reset[3] ?? 0) * 60 + Number(reset[4] ?? 0) : 0;
	return seconds > 0 ? seconds * 1000 : 20 * 60_000;
}

function formatDecisionSummary(decision: RouteDecision): string {
	const { chosen, classification, contextTokens, switchedModel, keptCache } = decision;
	const cacheTag = !switchedModel && keptCache && contextTokens >= 16_000 ? "keep-cache · " : "";
	const tierTag = chosen.isFree ? "free" : chosen.tier;
	const phase = classification.phase ? "/" + classification.phase : "";
	const task = classification.kind + phase + (classification.continued ? " ↪" : "");
	return `router: d${classification.difficulty} · ${task} · ${cacheTag}${chosen.model.id}:${chosen.effort} (${tierTag})`;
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

function formatStatusReport(
	config: RouterConfig,
	pinned: boolean,
	catalog: readonly DiscoveredModel[],
	quota: QuotaSnapshot,
	lastDecision: RouteDecision | undefined,
	lastTrim?: TrimStats,
): string {
	const freeList = catalog.filter((m) => m.isFree).map((m) => m.key);
	const lines = [
		`Smart Router: ${config.enabled ? "ON" : "OFF"}${pinned ? " (PINNED for this session)" : ""}`,
		`Providers: ${config.allowedProviders.join(", ")}`,
		`Models scanned: ${catalog.length} (${freeList.length} free: ${freeList.join(", ") || "none"})`,
		`Config: ${CONFIG_PATH}`,
		"",
		formatQuotaReport(quota, config.allowedProviders, Date.now(), config.lowUsageHours),
	];

	if (lastDecision) {
		const { chosen, classification, contextTokens, switchedModel, keptCache, alternatives } = lastDecision;
		lines.push(
			"",
			`Last turn: d${classification.difficulty} (${classification.kind}, out=${classification.outputScale}, ${classification.source} ${classification.classifierMs}ms)`,
			`Chosen: ${chosen.modelKey}:${chosen.effort} | switched=${switchedModel} | keptCache=${keptCache} | ctx=${contextTokens} tok | re-prefill=${chosen.estimatedPrefillTokens} tok`,
			"Task: " + formatDecisionSummary(lastDecision) + (classification.uncertain ? " | uncertain" : ""),
			`INT: ${chosen.intelligence} (${chosen.intelligenceSource})`,
			`Easier turns: ${classification.easierTurns ?? 0}/2 | step down: ${Boolean(classification.stepDown)} | failure penalty: ${chosen.failurePenalty.toFixed(2)}`,
			`Reason: ${lastDecision.reason}`,
		);
		if (alternatives.length > 0) {
			lines.push(
				"Alternatives: " +
					alternatives
						.map((a) => `${a.model.id}:${a.effort}(Q${a.intelligence},s=${a.totalScore.toFixed(2)})`)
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
	let quotaRefreshInFlight: Promise<void> | undefined;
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
	// What the router last put in place, to notice changes made outside it (usually /model).
	let lastApplied: { session: string; model?: string; effort?: string } | undefined;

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

		const allowancesDue = config.allowedProviders.includes(ALLOWANCE_PROVIDER) &&
			Date.now() - (quota.allowances?.fetchedAt ?? 0) >= ALLOWANCE_TTL_MS;
		quotaRefreshInFlight = Promise.all([
			fetchQuotaSnapshot(undefined, config.lowUsageHours),
			allowancesDue ? fetchGoAllowances() : undefined,
		])
			.then(([next, allowances]) => {
				if (allowances) {
					quota = { ...quota, allowances };
					saveQuotaSnapshot(quota);
					lastScanAt = 0;
				}
				if (
					next &&
					(Object.keys(next.providers).length > 0 || (next.gatewayModelIds?.length ?? 0) > 0)
				) {
					quota = trackQuotaUsage(quota, next, config.lowUsageHours);
					saveQuotaSnapshot(quota);
					// Force catalog rebuild on next turn so updated 5h/7d pressures & gateway models apply immediately.
					lastScanAt = 0;
				}
			})
			.finally(() => {
				quotaRefreshInFlight = undefined;
			});

		return quotaRefreshInFlight;
	};

	const refreshForRouting = async () => {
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

	const quotaWithCooldowns = (now = Date.now()): QuotaSnapshot => {
		let providers = quota.providers;
		const observed = new Map<string, number>();
		for (const [model, stats] of Object.entries(telemetry)) {
			const provider = selectorProvider(model);
			if (provider && (stats.blockedUntil ?? 0) > now && ACCOUNT_LIMIT.test(stats.blockReason ?? "")) {
				observed.set(provider, Math.max(observed.get(provider) ?? 0, stats.blockedUntil!));
			}
		}
		for (const provider of config.allowedProviders) {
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
		catalog = scanAvailableModels(ctx.modelRegistry.getAvailable(), config, telemetry, quotaWithCooldowns(now), now);
		lastScanAt = now;
		return catalog;
	};

	const updateStatus = (ctx: ExtensionContext, text?: string): void => {
		if (!ctx.hasUI) return;
		if (!config.enabled) {
			ctx.ui.setStatus(STATUS_KEY, "router: off");
			return;
		}
		const sessionId = ctx.sessionManager.getSessionId();
		if (pinnedSessions.has(sessionId)) {
			ctx.ui.setStatus(STATUS_KEY, "router: pinned");
			return;
		}
		ctx.ui.setStatus(STATUS_KEY, text ?? (lastDecision ? formatDecisionSummary(lastDecision) : "router: ready"));
	};

	const canSwitch = (ctx: ExtensionContext) =>
		config.enabled && !pinnedSessions.has(ctx.sessionManager.getSessionId());

	const applyRoute = async (input: RouteInput, onDeclined: (decision: RouteDecision) => void) => {
		let pool = input.catalog;
		for (;;) {
			const decision = chooseRoute({ ...input, catalog: pool });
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

	const recover = async (ctx: ExtensionContext, models: readonly DiscoveredModel[], from: string, reason: string) => {
		const session = ctx.sessionManager.getSessionId();
		const prior = lastDecision?.classification;
		const fallback = await applyRoute({
			catalog: models.filter((item) => item.key !== from),
			classification: {
				...prior,
				difficulty: taskState?.currentDifficulty ?? prior?.difficulty ?? 3,
				kind: prior?.kind ?? "qa",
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
		updateStatus(ctx, fallback ? `router: recovered -> ${fallback.chosen.model.id}:${fallback.chosen.effort}` : "router: no usable fallback");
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

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind === "sub") return;
		resetReplayState(ctx);
		lastDecision = undefined;
		taskState = undefined;
		previousTasks.length = 0;
		refreshCatalog(ctx, true);
		// Non-blocking background refresh of 5h/7d quotas.
		void triggerQuotaRefresh();
		updateStatus(ctx);
	});

	for (const resetEvent of ["session_switch", "session_clear", "session_compact", "session_branch", "session_tree"] as const) {
		pi.on(resetEvent, async (_event, ctx) => {
			if (ctx.agent.kind === "sub") return;
			resetReplayState(ctx);
		});
	}

	// Non-destructively adapt context sent to Antigravity CLI when replaying >150KB
	// (Stage 1: strip thinking + fold old tool outputs; Stage 2: summarize far history + keep recent turns;
	// Stage 3: hard byte ceiling + prefix lock so subsequent Antigravity turns stay in 1M live `resume` mode).
	pi.on("context", async (event, ctx) => {
		if (!config.antigravityReplay.enabled) return;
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
		const classification = await classifyPrompt(prompt, hasImages, models, config, ctx, previousTasks);
		const attempt = classification.judgeAttempt;
		if (attempt) {
			telemetry = loadTelemetry();
			recordJudgeTelemetry(telemetry, attempt.model, attempt);
			saveTelemetry(telemetry);
			if (!attempt.ok) lastScanAt = 0; // let the next prompt see the cooldown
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

		return {
			catalog: refreshCatalog(ctx),
			classification,
			currentModelKey: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			currentEffort,
			contextTokens: ctx.getContextUsage()?.tokens ?? 0,
			requiresImages: hasImages,
			config,
		} satisfies RouteInput;
	};

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.reason !== "prompt") return;
		if (ctx.agent.kind === "sub") return;
		if (!config.enabled) return;

		const sessionId = ctx.sessionManager.getSessionId();
		if (pinnedSessions.has(sessionId)) {
			updateStatus(ctx);
			return;
		}

		if (routedPrompt?.session === sessionId && routedPrompt.prompt === event.prompt &&
			Date.now() - routedPrompt.at < 120_000) {
			return; // same prompt, retried by OMP after our model switch: already routed
		}

		const before = activeSetting(ctx);
		if (lastApplied?.session === sessionId && (lastApplied.model !== before.model ||
			(lastApplied.effort !== undefined && before.effort !== undefined && lastApplied.effort !== before.effort))) {
			const { session: _, ...from } = lastApplied;
			log({ t: "override", session: sessionId, from, to: before, direction: overrideDirection(catalog, from, before) });
		}

		const input = await routePrompt(event.prompt, Boolean(event.images?.length), ctx);
		const decision = await applyRoute(input, (declined) => log(routeRecord(sessionId, event.prompt, declined, before, false)));
		if (!decision) {
			updateStatus(ctx, "router: no usable model");
			if (ctx.hasUI) ctx.ui.notify("Smart router found no usable model; the active model was not changed. Use /router quota or /model.", "warning");
			return;
		}
		const { classification, contextTokens } = decision;
		noteApplied(ctx, decision.chosen);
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

		updateStatus(ctx, formatDecisionSummary(decision));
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

		if (key && assistant.stopReason === "error") {
			const errMsg = assistant.errorMessage ?? "";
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

			const isPolicyBlock =
				status === 400 ||
				status === 403 ||
				status === 404 ||
				/unknown model|trains on request data|privacy|invalid_request_error|not enabled|model_not_found|permission|unsupported/i.test(
					errMsg,
				);
			const isRateLimit = status === 429 || RATE_LIMIT.test(errMsg);
			const accountLimit = isRateLimit && ACCOUNT_LIMIT.test(errMsg);
			const quarantineReason = isRateLimit || isPolicyBlock
				? errMsg.slice(0, 140) || (isRateLimit ? "rate limited" : `HTTP ${status}`)
				: undefined;
			const quarantineMs = isRateLimit ? quotaResetDelay(errMsg) : undefined;
			if (accountLimit && quarantineMs !== undefined && turnModel?.provider) {
				saveProviderCooldown(turnModel.provider, Date.now() + quarantineMs);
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
				if (quarantineReason) {
					const models = refreshCatalog(ctx, true);
					if (canSwitch(ctx)) await recover(ctx, models, key, quarantineReason);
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
		if (!taskState?.active || event.toolResults.length === 0 || !config.enabled) return;
		const sessionId = ctx.sessionManager.getSessionId();
		if (pinnedSessions.has(sessionId)) return;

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
		const effortBefore = pi.getThinkingLevel();
		const escalatedDecision = await applyRoute({
			catalog: models,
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
			reason: `mid-task escalation (${signal.detail}) -> ${escalatedDecision.chosen.model.id}:${escalatedDecision.chosen.effort}`,
		};

		const tag = `router: escalated (${signal.trigger}) · ${escalatedDecision.chosen.model.id}:${escalatedDecision.chosen.effort}`;
		updateStatus(ctx, tag);
		if (ctx.hasUI) {
			ctx.ui.notify(`Smart router escalated mid-task: ${lastDecision.reason}`, "info");
		}
	});

	pi.on("message_update", async (_event, ctx) => {
		if (ctx.agent.kind === "sub") return;
		if (turnStartedAt && firstTokenAt === undefined) firstTokenAt = Date.now();
	});

	pi.on("before_subagent_spawn", async (event, ctx) => {
		if (!config.enabled) return;
		await refreshForRouting();
		const models = refreshCatalog(ctx, true);
		if (!config.enabled) return;

		const spawn = event as { patterns?: string[]; modelRole?: string; agent?: string };
		const prior = taskState?.active ? lastDecision?.classification : undefined;
		const difficulty = prior?.difficulty ?? 3;
		const now = Date.now();
		const exhausted = exhaustedProviders(now);

		// Preserve the configured selectors and their effort when healthy. Only append
		// one fallback per other provider: another model on a full account won't help.
		const selectors = spawn.patterns ?? [];
		const active = activeSetting(ctx).model;
		const prefersCheap = prior && difficulty <= FREE_MAX_DIFFICULTY &&
			(!spawn.modelRole || spawn.modelRole === "default" || spawn.modelRole === "task");
		const preferred = selectors.length || prefersCheap || !active ? selectors : [active];
		const usable = preferred.filter((selector) => {
			const key = selector.replace(SELECTOR_EFFORT, "");
			const provider = selectorProvider(key);
			const free = models.find((m) => m.key === key)?.isFree ?? false;
			return (!provider || free || (!exhausted.has(provider) && loadProviderCooldown(provider) <= now)) &&
				(telemetry[key]?.blockedUntil ?? 0) <= now;
		});
		const represented = new Set(usable.map(selectorProvider));
		let pool = models.filter((item) => !represented.has(item.model.provider));
		const first = usable[0];
		let firstFallback: RouteDecision["chosen"] | undefined;
		for (;;) {
			const route = chooseRoute({
				catalog: pool,
				classification: {
					difficulty, kind: prior?.kind ?? "code", outputScale: "m",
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
		description: "Smart model router: /router [status|quota|on|off|pin|unpin|scan|models|log [days]|dryrun <prompt>]",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const [sub = "status", ...rest] = trimmed.split(/\s+/);
			const cmd = sub.toLowerCase();
			const sessionId = ctx.sessionManager.getSessionId();

			if (cmd === "on") {
				config = patchConfig({ enabled: true });
				updateStatus(ctx);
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
				ctx.ui.notify("Unpinned session; automatic routing resumed.", "info");
				return;
			}

			if (cmd === "quota") {
				await triggerQuotaRefresh();
				refreshCatalog(ctx, true);
				ctx.ui.notify(formatQuotaReport(quotaWithCooldowns(), config.allowedProviders, Date.now(), config.lowUsageHours), "info");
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
						(!currentEntry?.isFree && exhaustedProviders(now).has(ctx.model.provider))) {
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
				const decision = chooseRoute(await routePrompt(sample, false, ctx));
				if (!decision) {
					ctx.ui.notify("No eligible models found.", "warning");
					return;
				}
				const { classification } = decision;
				ctx.ui.notify(
					[
						formatDecisionSummary(decision),
						`INT: ${decision.chosen.intelligence} (${decision.chosen.intelligenceSource})`,
						`Estimated success (prior): ${Math.round(decision.chosen.successPrior * 100)}% | failure penalty: ${decision.chosen.failurePenalty.toFixed(2)}`,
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
