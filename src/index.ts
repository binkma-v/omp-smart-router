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
import { fetchQuotaSnapshot, formatQuotaReport, trackQuotaUsage } from "./quota.ts";
import { chooseRoute, evaluateMidTaskEscalation } from "./scorer.ts";
import {
	CONFIG_PATH,
	loadConfig,
	loadQuotaSnapshot,
	loadTelemetry,
	patchConfig,
	recordJudgeTelemetry,
	recordTurnTelemetry,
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
	let turnModelKey: string | undefined;
	const pinnedSessions = new Set<string>();
	const agyContext = new AntigravityContextManager();
	// What the router last put in place, to notice changes made outside it (usually /model).
	let lastApplied: { session: string; model?: string; effort?: string } | undefined;

	const activeSetting = (ctx: ExtensionContext) => ({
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

		quotaRefreshInFlight = fetchQuotaSnapshot(undefined, config.lowUsageHours)
			.then((next) => {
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

	const refreshCatalog = (ctx: ExtensionContext, force = false): DiscoveredModel[] => {
		const now = Date.now();
		if (!force && catalog.length > 0 && now - lastScanAt < config.scanIntervalMs) {
			updateQuotaPressure(catalog, config, quota, now);
			return catalog;
		}
		config = loadConfig();
		telemetry = loadTelemetry();
		catalog = scanAvailableModels(ctx.modelRegistry.getAvailable(), config, telemetry, quota, now);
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

	const resetReplayState = (ctx: ExtensionContext) => {
		agyContext.resetSession(ctx.sessionManager.getSessionId());
	};

	pi.on("session_start", async (_event, ctx) => {
		if ((ctx.mode as string) === "subagent") return;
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
			if ((ctx.mode as string) === "subagent") return;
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
		if (models.length === 0) return;
		const classification = await classifyPrompt(prompt, hasImages, models, config, ctx, previousTasks);
		const attempt = classification.judgeAttempt;
		if (attempt) {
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

		return chooseRoute({
			catalog: lastScanAt ? models : refreshCatalog(ctx),
			classification,
			currentModelKey: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			currentEffort,
			contextTokens: ctx.getContextUsage()?.tokens ?? 0,
			requiresImages: hasImages,
			config,
		});
	};

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.reason !== "prompt") return;
		if ((ctx.mode as string) === "subagent") return;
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

		const decision = await routePrompt(event.prompt, Boolean(event.images?.length), ctx);
		if (!decision) return;
		const { classification, contextTokens } = decision;

		if (decision.switchedModel) {
			const ok = await pi.setModel(decision.chosen.model);
			if (!ok) {
				log(routeRecord(sessionId, event.prompt, decision, before, false));
				updateStatus(ctx, `router: switch failed -> stayed on ${ctx.model?.id ?? "current"}`);
				return;
			}
		}

		if (decision.chosen.model.reasoning) {
			pi.setThinkingLevel(decision.chosen.effort);
		}
		noteApplied(ctx, decision.chosen);
		routedPrompt = { session: sessionId, prompt: event.prompt, at: Date.now() };
		log(routeRecord(sessionId, event.prompt, decision, before, true));

		lastDecision = decision;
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
		if ((ctx.mode as string) === "subagent") return;
		turnStartedAt = Date.now();
		firstTokenAt = undefined;
		routedPrompt = undefined;
		turnModelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	});

	pi.on("turn_end", async (event, ctx) => {
		if ((ctx.mode as string) === "subagent") return;
		const msg = event.message;
		if (msg.role !== "assistant") return;

		const assistant = msg as AssistantMessage;
		if (taskState?.active) taskState.lastStopReason = assistant.stopReason;
		const key =
			turnModelKey ??
			(assistant.provider && assistant.model ? `${assistant.provider}/${assistant.model}` : undefined);

		const sessionIdForReplay = ctx.sessionManager.getSessionId();
		const turnModel = ctx.model ?? (assistant.provider ? { provider: assistant.provider, api: assistant.api } : undefined);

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
				if (consecutiveErrors >= 2 && config.enabled && !pinnedSessions.has(sessionIdForReplay)) {
					const healthy = refreshCatalog(ctx, true).filter((m) => !isAntigravityModel(m.model));
					const fallback = chooseRoute({
						catalog: healthy,
						classification: {
							difficulty: taskState?.currentDifficulty ?? 3,
							kind: taskState?.kind ?? "qa",
							outputScale: "m",
							expectedOutputTokens: OUTPUT_SCALE_TOKENS.m,
							classifierMs: 0,
							source: "heuristic",
						},
						contextTokens: ctx.getContextUsage()?.tokens ?? 0,
						requiresImages: taskState?.requiresImages,
						config: { ...config, switchHysteresis: 0 },
					});
					if (fallback) {
						await pi.setModel(fallback.chosen.model);
						if (fallback.chosen.model.reasoning) pi.setThinkingLevel(fallback.chosen.effort);
						noteApplied(ctx, fallback.chosen);
						log({
							t: "recover",
							session: sessionIdForReplay,
							from: key,
							to: describeCandidate(fallback.chosen),
							reason: `repeated antigravity replay limit (${replayErr.actualBytes}B > ${replayErr.limitBytes}B)`,
						});
						updateStatus(ctx, `router: recovered -> ${fallback.chosen.model.id}:${fallback.chosen.effort}`);
						if (ctx.hasUI) {
							ctx.ui.notify(
								`Antigravity replay exceeded ${Math.round(replayErr.limitBytes / 1000)}KB twice; switched to ${fallback.chosen.model.id}.`,
								"warning",
							);
						}
						return;
					}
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
			const isRateLimit =
				status === 429 || /rate limit|quota reached|too many requests/i.test(errMsg);

			let quarantineReason: string | undefined;
			let quarantineMs: number | undefined;

			if (isPolicyBlock) {
				quarantineReason = errMsg.slice(0, 140) || `HTTP ${status}`;
				quarantineMs = 24 * 60 * 60 * 1000;
			} else if (isRateLimit) {
				quarantineReason = errMsg.slice(0, 140) || "rate limited";
				// Parse e.g. "Resets in 36m44s" or "Resets in 1h20m" if present, else default 20m.
				const resetMatch = errMsg.match(/resets?\s+in\s+(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i);
				const parsedMs = resetMatch
					? (Number(resetMatch[1] ?? 0) * 3600 +
							Number(resetMatch[2] ?? 0) * 60 +
							Number(resetMatch[3] ?? 0)) *
						1000
					: 0;
				quarantineMs =
					parsedMs > 0 ? Math.min(6 * 3600_000, Math.max(5 * 60_000, parsedMs)) : 20 * 60_000;
			}

			recordTurnTelemetry(telemetry, key, {
				isError: true,
				quarantineReason,
				quarantineMs,
			});
			saveTelemetry(telemetry);
			lastScanAt = 0;

			// Immediately recover the session off the broken/rate-limited model so the next message won't stay stuck.
			if (quarantineReason) {
				const healthy = refreshCatalog(ctx, true);
				const fallback = chooseRoute({
					catalog: healthy,
					classification: {
						difficulty: taskState?.currentDifficulty ?? 3,
						kind: taskState?.kind ?? "qa",
						outputScale: "m",
						expectedOutputTokens: OUTPUT_SCALE_TOKENS.m,
						classifierMs: 0,
						source: "heuristic",
					},
					contextTokens: ctx.getContextUsage()?.tokens ?? 0,
					requiresImages: taskState?.requiresImages,
					config: { ...config, switchHysteresis: 0 },
				});
				if (fallback) {
					await pi.setModel(fallback.chosen.model);
					if (fallback.chosen.model.reasoning) {
						pi.setThinkingLevel(fallback.chosen.effort);
					}
					noteApplied(ctx, fallback.chosen);
					log({
						t: "recover", session: ctx.sessionManager.getSessionId(), from: key,
						to: describeCandidate(fallback.chosen), reason: quarantineReason,
					});
					updateStatus(ctx, `router: recovered -> ${fallback.chosen.model.id}:${fallback.chosen.effort}`);
				}
				if (ctx.hasUI) {
					const mins = Math.round((quarantineMs ?? 0) / 60_000);
					const durLabel = mins >= 120 ? `${Math.round(mins / 60)}h` : `${mins}m`;
					ctx.ui.notify(
						`Smart router quarantined ${key} for ${durLabel} and switched to ${fallback?.chosen.model.id ?? "fallback"}.`,
						"warning",
					);
				}
			}

			void triggerQuotaRefresh();
			return;
		}

		agyContext.noteTurnCompleted(sessionIdForReplay, turnModel, assistant.stopReason !== "aborted");

		const now = Date.now();
		const outputTokens = assistant.usage?.output ?? 0;
		// Time to first token, then throughput over the streaming part only.
		const ttftMs = turnStartedAt && firstTokenAt ? firstTokenAt - turnStartedAt : undefined;
		const streamMs = turnStartedAt ? now - (firstTokenAt ?? turnStartedAt) : 0;
		if (key && outputTokens >= 25 && streamMs > 300) {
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
		const escalatedDecision = chooseRoute({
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
		});

		if (!escalatedDecision) return;

		const changed = escalatedDecision.switchedModel ||
			(escalatedDecision.chosen.model.reasoning && pi.getThinkingLevel() !== escalatedDecision.chosen.effort);
		if (escalatedDecision.switchedModel) {
			const ok = await pi.setModel(escalatedDecision.chosen.model);
			if (!ok) return;
		}
		if (changed && escalatedDecision.chosen.model.reasoning) {
			pi.setThinkingLevel(escalatedDecision.chosen.effort);
		}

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
		if ((ctx.mode as string) === "subagent") return;
		if (turnStartedAt && firstTokenAt === undefined) firstTokenAt = Date.now();
	});

	// Subagents spawned during an easy turn take the cheap route; hard turns, configured roles
	// (smol, plan, ...) and explicitly requested models are left to OMP.
	pi.on("before_subagent_spawn", async (event, ctx) => {
		if (!config.enabled || !taskState?.active || !lastDecision) return;
		const spawn = event as { patterns?: string[]; modelRole?: string; agent?: string };
		if (spawn.patterns?.length) return;
		if (spawn.modelRole !== undefined && spawn.modelRole !== "default" && spawn.modelRole !== "task") return;
		const classification = lastDecision.classification;
		if (classification.difficulty > FREE_MAX_DIFFICULTY) return;
		const route = chooseRoute({
			catalog: refreshCatalog(ctx),
			classification: { ...classification, holdCurrent: false, continued: false, stepDown: false },
			contextTokens: 0,
			config,
		});
		if (!route) return;
		const { chosen } = route;
		log({
			t: "subagent", session: ctx.sessionManager.getSessionId(), agent: spawn.agent, role: spawn.modelRole,
			d: classification.difficulty, to: describeCandidate(chosen),
		});
		return {
			model: chosen.model.reasoning ? `${chosen.modelKey}:${chosen.effort}` : chosen.modelKey,
			note: `router: easy turn d${classification.difficulty}`,
		};
	});

	pi.on("agent_end", async (_event, ctx) => {
		if ((ctx.mode as string) === "subagent" || !taskState?.active || !lastDecision) return;
		taskState.active = false;
		log({
			t: "outcome",
			session: ctx.sessionManager.getSessionId(),
			...activeSetting(ctx),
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
				ctx.ui.notify(formatQuotaReport(quota, config.allowedProviders, Date.now(), config.lowUsageHours), "info");
				return;
			}

			if (cmd === "scan") {
				await triggerQuotaRefresh();
				const scanned = refreshCatalog(ctx, true);
				const freeKeys = scanned.filter((m) => m.isFree).map((m) => m.key);
				ctx.ui.notify(
					`Scanned ${scanned.length} models across ${config.allowedProviders.length} providers. Free/promo (${freeKeys.length}): ${freeKeys.join(", ") || "none"}`,
					"info",
				);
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
				const decision = await routePrompt(sample, false, ctx);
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
					quota,
					lastDecision,
					agyContext.getLastStats(sessionId),
				),
				"info",
			);
		},
	});
}
