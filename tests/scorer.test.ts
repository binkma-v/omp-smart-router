import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { scanAvailableModels } from "../src/catalog.ts";
import { computeProviderQuotaState, detectGateway, parseAntigravityUsage, parseUsageReports, quotaKeyForModel, trackQuotaUsage } from "../src/quota.ts";
import { capabilityDelta, chooseRoute, evaluateMidTaskEscalation, type RouteInput } from "../src/scorer.ts";
import { DEFAULT_CONFIG } from "../src/storage.ts";
import type { Classification, QuotaSnapshot, TelemetryStore } from "../src/types.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function fakeModel(
	provider: string,
	id: string,
	opts: {
		int?: number;
		tps?: number;
		input?: number;
		output?: number;
		cacheWrite?: number;
		ctx?: number | null;
		reasoning?: boolean;
		efforts?: string[];
		inputTypes?: ("text" | "image")[];
	} = {},
): Model<Api> {
	return {
		id,
		int: opts.int,
		tps: opts.tps,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "http://127.0.0.1:4000",
		reasoning: opts.reasoning ?? true,
		thinking: opts.efforts ? { mode: "effort", efforts: opts.efforts } : undefined,
		input: opts.inputTypes ?? ["text"],
		cost: {
			input: opts.input ?? 2,
			output: opts.output ?? 10,
			cacheRead: (opts.input ?? 2) * 0.1,
			cacheWrite: opts.cacheWrite ?? 0,
		},
		contextWindow: (opts.ctx === undefined ? 1_000_000 : opts.ctx) as number,
		maxTokens: 16_384,
	} as unknown as Model<Api>;
}

const SAMPLE_MODELS: Model<Api>[] = [
	fakeModel("opencode-go", "muse-ember-1.1-free", {
		int: 40.8,
		tps: 275.9,
		input: 0,
		output: 0,
		ctx: 262_144,
		efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
	}),
	fakeModel("opencode-go", "subq-savant-1.4-free", {
		input: 0,
		output: 0,
		ctx: 4_194_304,
		efforts: ["low", "high", "max"],
	}),
	fakeModel("opencode-go", "beam-contributor", {
		input: 0,
		output: 0,
		ctx: 1_048_576,
		efforts: ["minimal", "low", "medium", "high", "xhigh"],
	}),
	fakeModel("opencode-go", "gemini-embedding-2", { input: 0, output: 0, ctx: null }),
	fakeModel("antigravity-cli", "gemini-3.8-flash", { input: 0.75, output: 3.75 }),
	fakeModel("antigravity-cli", "gemini-4-hydrogen", { input: 1.5, output: 7.5 }),
	fakeModel("antigravity-cli", "gemini-4-neon", {
		int: 61.5,
		input: 3,
		output: 15,
		efforts: ["low", "medium", "high", "xhigh", "max"],
	}),
	fakeModel("openai-codex", "gpt-6.2-sol", { int: 57.3, input: 2, output: 10, ctx: 500_000 }),
	fakeModel("anthropic", "claude-opus-5-5", { int: 59.1, input: 4, output: 20, cacheWrite: 5 }),
];

const easyTurn: Classification = {
	difficulty: 2,
	kind: "qa",
	outputScale: "s",
	expectedOutputTokens: 220,
	classifierMs: 120,
	source: "llm",
};

const moderateTurn: Classification = {
	difficulty: 3,
	kind: "code",
	outputScale: "m",
	expectedOutputTokens: 750,
	classifierMs: 150,
	source: "llm",
};

const hardResearchTurn: Classification = {
	difficulty: 5,
	kind: "research",
	outputScale: "l",
	expectedOutputTokens: 2200,
	classifierMs: 180,
	source: "llm",
};

describe("omp-smart-router catalog, quota & scorer", () => {
	test("GPT-6 Astra minor releases use the Astra profile instead of the price fallback", () => {
		const models = ["gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.10-astra"]
			.map(id => fakeModel("openai-codex", id, { input: 8, output: 40 }));
		const catalog = scanAvailableModels(models, DEFAULT_CONFIG, {});
		for (const item of catalog) {
			expect(item.profile.prefillTps).toBe(30_000);
			expect(item.profile.quotaWeight).toBeCloseTo((0.15 * 8 + 0.8 * 0.8 + 0.05 * 40) ** 0.75);
		}
	});

	test("prefers newer eligible versions only within the same provider, family and prices", () => {
		const old = fakeModel("openai-codex", "gpt-6.2-astra", { int: 62, input: 8, output: 40 });
		const newer = fakeModel("openai-codex", "gpt-6.3-astra", { int: 59, input: 8, output: 40 });
		const sol = fakeModel("openai-codex", "gpt-6.2-sol", { int: 62, input: 8, output: 40 });
		const route = (models: Model<Api>[]) => chooseRoute({
			catalog: scanAvailableModels(models, DEFAULT_CONFIG, {}),
			classification: hardResearchTurn, contextTokens: 0, config: DEFAULT_CONFIG,
		});
		expect(route([old, newer])?.chosen.model.id).toBe("gpt-6.3-astra");
		expect(route([old, { ...newer, cost: { ...newer.cost, output: 41 } }])?.chosen.model.id).toBe("gpt-6.2-astra");
		expect(route([old, { ...newer, provider: "other" }])?.chosen.model.id).toBe("gpt-6.2-astra");
		expect(route([old, { ...newer, contextWindow: 1000 }])?.chosen.model.id).toBe("gpt-6.2-astra");
		expect(route([sol, newer])?.chosen.model.id).toBe("gpt-6.2-sol");
		const oldSol = fakeModel("openai-codex", "gpt-6.1-sol", { int: 62, input: 2, output: 10 });
		const newSol = fakeModel("openai-codex", "gpt-6.2-sol", { int: 59, input: 2, output: 10 });
		expect(route([oldSol, newSol])?.chosen.model.id).toBe("gpt-6.2-sol");
	});

	test.each([
		["claude-opus-5-5", "claude-opus-5-6", true],
		["claude-opus-5", "claude-opus-5-6", true],
		["claude-opus-4-8", "claude-opus-5", true],
		["claude-opus-4-5-20251101", "claude-opus-5-6", true],
		["claude-opus-5-9", "claude-opus-5-10", true],
		["kimi-k3-pro", "kimi-k3.1-pro", true],
		["glm-5.3", "glm-5.4", true],
		["claude-sonnet-5-5", "claude-opus-5-6", false],
		["glm-5.3", "glm-5.4-flash", false],
		["claude-opus-20b", "claude-opus-120b", false],
	])("version preference: %s -> %s superseded=%p", (oldId, newId, superseded) => {
		// The older model scores higher, so only the version rule can select the newer one.
		const older = fakeModel("anthropic", oldId, { int: 62, input: 5, output: 25 });
		const newer = fakeModel("anthropic", newId, { int: 59, input: 5, output: 25 });
		const route = (models: Model<Api>[]) => chooseRoute({
			catalog: scanAvailableModels(models, DEFAULT_CONFIG, {}),
			classification: hardResearchTurn, contextTokens: 0, config: DEFAULT_CONFIG,
		})?.chosen.model.id;
		expect(route([older, newer])).toBe(superseded ? newId : oldId);
		expect(route([newer, older])).toBe(superseded ? newId : oldId);
	});

	test("an unrated new version inherits its predecessor's rating and is not dropped as an estimate", () => {
		const catalog = scanAvailableModels([
			fakeModel("anthropic", "claude-opus-5-5", { int: 59, input: 4, output: 20 }),
			fakeModel("anthropic", "claude-opus-5-6", { input: 4, output: 20 }),
			fakeModel("openai-codex", "gpt-6.3-astra", { int: 61, input: 40, output: 200 }),
		], DEFAULT_CONFIG, {});
		expect(chooseRoute({ catalog, classification: hardResearchTurn, contextTokens: 0, config: DEFAULT_CONFIG })?.chosen)
			.toMatchObject({ modelKey: "anthropic/claude-opus-5-6", intelligence: 59, intelligenceSource: "omp" });
	});

	test("models without an OMP int use the higher of AA general and their older versions", () => {
		const entry = (general: number) => ({ capabilities: { general } });
		const catalog = scanAvailableModels([
			fakeModel("anthropic", "claude-opus-5-5", { int: 59 }),
			fakeModel("anthropic", "claude-opus-5-6"),
			fakeModel("anthropic", "claude-opus-5-7"),
			fakeModel("anthropic", "claude-sonnet-5-5", { int: 55 }),
			fakeModel("anthropic", "claude-sonnet-5-6"),
			fakeModel("opencode-go", "glm-5.4"),
			fakeModel("opencode-go", "mystery-pro"),
		], DEFAULT_CONFIG, {}, undefined, Date.now(), {
			fetchedAt: Date.now(),
			models: {
				"claude-opus-5-5": entry(70), "claude-opus-5-6": entry(65),
				"claude-sonnet-5-6": entry(50), "glm-5.4": entry(48),
			},
		});
		const ratings = Object.fromEntries(catalog.map((m) => [m.model.id, [m.intelligence, m.intelligenceSource]]));
		expect(ratings).toMatchObject({
			"claude-opus-5-5": [59, "omp"],
			"claude-opus-5-6": [65, "aa"],
			"claude-opus-5-7": [65, "aa"],
			"claude-sonnet-5-6": [55, "omp"],
			"glm-5.4": [48, "aa"],
		});
		expect(ratings["mystery-pro"]![1]).toBe("estimate");
	});

	test("a cheaper newer version supersedes, a pricier one competes on score", () => {
		const route = (input: number, output: number) => chooseRoute({
			catalog: scanAvailableModels([
				fakeModel("anthropic", "claude-opus-5", { int: 62, input: 5, output: 25 }),
				fakeModel("anthropic", "claude-opus-5-6", { int: 59, input, output }),
			], DEFAULT_CONFIG, {}),
			classification: hardResearchTurn, contextTokens: 0, config: DEFAULT_CONFIG,
		})?.chosen.model.id;
		expect(route(4, 20)).toBe("claude-opus-5-6");
		expect(route(10, 50)).toBe("claude-opus-5");
	});
	test("a d3 reading task outgrows Muse on the third tool turn despite the warm cache", () => {
		const state = {
			active: true, initialDifficulty: 3, currentDifficulty: 3, kind: "research",
			toolTurns: 0, consecutiveToolErrors: 0, escalations: 0, startContextTokens: 115_165,
		} as const;
		const assess = (toolTurns: number, contextTokens: number) =>
			evaluateMidTaskEscalation({ ...state, toolTurns }, contextTokens, DEFAULT_CONFIG.midTaskEscalation);
		expect(assess(1, 116_257)).toBeUndefined();
		expect(assess(2, 117_915)).toBeUndefined();
		const signal = assess(3, 130_352);
		expect(signal).toMatchObject({ trigger: "context_growth", nextDifficulty: 4 });
		const route = chooseRoute({
			catalog: scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}),
			classification: { ...hardResearchTurn, difficulty: signal!.nextDifficulty, continued: true },
			currentModelKey: "opencode-go/muse-ember-1.1-free",
			currentEffort: "max",
			contextTokens: 130_352,
			config: DEFAULT_CONFIG,
		});
		expect(route?.switchedModel).toBe(true);
		expect(route?.chosen.intelligence).toBeGreaterThanOrEqual(50);
	});

	test("OMP scores stay independent of effort, and live throughput replaces native TPS", () => {
		const haiku = fakeModel("opencode-go", "claude-haiku-5-5", { int: 36.5, tps: 257 });
		const models = [haiku, SAMPLE_MODELS[0]!];
		const catalog = scanAvailableModels(models, DEFAULT_CONFIG, {});
		expect(catalog[0]).toMatchObject({ intelligence: 36.5, intelligenceSource: "omp", effectiveTps: 257 });
		expect(catalog[1]).toMatchObject({ intelligence: 40.8, intelligenceSource: "omp", effectiveTps: 275.9 });
		const warmed = scanAvailableModels(models, DEFAULT_CONFIG, {
			[catalog[1]!.key]: { samples: 5, emaTps: 60, emaTtftMs: 900, lastUsedAt: Date.now(), consecutiveErrors: 0 },
		});
		expect(warmed[1]!.effectiveTps).toBe(60);
		for (const difficulty of [1, 2, 3] as const) {
			const decision = chooseRoute({
				catalog: warmed, classification: { ...easyTurn, difficulty }, currentModelKey: catalog[0]!.key,
				contextTokens: 1_500, config: DEFAULT_CONFIG,
			});
			expect(decision?.chosen).toMatchObject({ isFree: true, intelligence: 40.8, effort: "max" });
		}
		const paid = chooseRoute({ catalog: [catalog[0]!], classification: easyTurn, contextTokens: 0, config: DEFAULT_CONFIG });
		expect(paid?.alternatives.every((candidate) => candidate.intelligence === 36.5)).toBe(true);
	});

	test("d4–d5 prefer a qualifying paid model; a free one serves only when none is available", () => {
		const strong = fakeModel("opencode-go", "new-free", { int: 65, input: 0, output: 0 });
		const catalog = scanAvailableModels([strong, fakeModel("anthropic", "other", { int: 59 })], DEFAULT_CONFIG, {});
		const input = { catalog, classification: hardResearchTurn, contextTokens: 0, config: DEFAULT_CONFIG };
		expect(chooseRoute(input)?.chosen).toMatchObject({ isFree: false, intelligence: 59 });
		catalog[1]!.quotaExhausted = true;
		expect(chooseRoute(input)?.chosen.intelligence).toBe(65);
		catalog[0]!.quotaExhausted = true;
		catalog[1]!.quotaExhausted = false;
		expect(chooseRoute({ ...input, classification: easyTurn })?.chosen.isFree).toBe(false);
	});

	test("stable scenes retain a qualified incumbent, not an exhausted or underpowered one", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
		const current = catalog.find(m => m.model.id === "claude-opus-5-5")!;
		const input = { catalog, config: DEFAULT_CONFIG, classification: easyTurn, currentModelKey: current.key, stableScene: true, contextTokens: 22_000 };
		expect(chooseRoute(input)?.chosen.modelKey).toBe(current.key);
		current.quotaExhausted = true;
		expect(chooseRoute(input)?.chosen.isFree).toBe(true);
		expect(chooseRoute({ ...input, currentModelKey: catalog[0]!.key, classification: hardResearchTurn })?.chosen.intelligence).toBeGreaterThanOrEqual(58);
	});

	test("labels missing scores and honors per-effort overrides without changing the OMP catalog", () => {
		const missing = fakeModel("opencode-go", "unknown-free", { int: NaN, tps: 0 });
		const catalog = scanAvailableModels([missing, SAMPLE_MODELS[0]!], DEFAULT_CONFIG, {});
		expect(catalog[0]!.intelligenceSource).toBe("estimate");
		expect(catalog[0]!.effectiveTps).toBeGreaterThan(0);
		const config = { ...DEFAULT_CONFIG, modelOverrides: { [catalog[1]!.key]: { intelligence: { max: 48 } } } };
		const decision = chooseRoute({ catalog, classification: easyTurn, contextTokens: 0, config });
		expect(decision?.chosen).toMatchObject({ intelligence: 48, intelligenceSource: "override" });
		expect(catalog[1]!.intelligence).toBe(40.8);
	});
	test("holds a healthy model on the first easier turn, then allows a cheaper replacement", () => {
		const input = {
			catalog: scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}),
			currentModelKey: "antigravity-cli/gemini-4-neon",
			currentEffort: "high" as const,
			contextTokens: 500,
			config: DEFAULT_CONFIG,
		};
		const classification = { ...easyTurn, continued: true, taskDifficulty: 4 as const };
		const first = chooseRoute({ ...input, classification });
		expect(first?.chosen.effort).toBe("high");
		expect(first?.switchedModel).toBe(false);
		const second = chooseRoute({ ...input, classification: { ...classification, stepDown: true } });
		expect(second?.chosen.isFree).toBe(true);
	});

	test("weights risk more heavily for original reasoning than mechanical work at the same difficulty", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS.filter((model) => model.id === "gemini-4-neon"), DEFAULT_CONFIG, {});
		const demand = { reasoning: 0.3, novelty: 0, complexity: 0.5, uncertainty: 0, execution: 1, confidence: 1 };
		const input = { catalog, contextTokens: 0, config: DEFAULT_CONFIG };
		const routine = chooseRoute({ ...input, classification: { ...moderateTurn, demand } });
		const novel = chooseRoute({ ...input, classification: {
			...moderateTurn, demand: { ...demand, novelty: 1, execution: 0, reasoning: 1 },
		} });
		expect(novel!.chosen.failurePenalty).toBeGreaterThan(routine!.chosen.failurePenalty);
	});

	test("failed verification restores the full task budget on the first error", () => {
		const signal = evaluateMidTaskEscalation({
			active: true, initialDifficulty: 2, currentDifficulty: 2, taskDifficulty: 4,
			verificationFailed: true, kind: "code", toolTurns: 1, consecutiveToolErrors: 1,
			escalations: 0, startContextTokens: 1000,
		}, 1500, DEFAULT_CONFIG.midTaskEscalation);
		expect(signal).toMatchObject({ trigger: "verification_failed", nextDifficulty: 4 });
	});

	test("reduces effort by at most one step when verifying a complex task", () => {
		const decision = chooseRoute({
			catalog: scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}),
			classification: { ...moderateTurn, difficulty: 4, continued: true, phase: "verification", stepDown: true },
			currentModelKey: "antigravity-cli/gemini-4-neon",
			currentEffort: "xhigh", contextTokens: 110_000, config: DEFAULT_CONFIG,
		});
		expect(decision?.chosen.effort).toBe("high");
	});
	test("uses progressively stronger effort on Neon with a long context", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS.filter((m) => m.id === "gemini-4-neon"), DEFAULT_CONFIG, {});
		const levels = ([1, 2, 3, 4, 5] as const).map((difficulty) => {
			const decision = chooseRoute({
				catalog,
				classification: { ...hardResearchTurn, difficulty },
				currentModelKey: "antigravity-cli/gemini-4-neon",
				currentEffort: "low",
				contextTokens: 110_000,
				config: DEFAULT_CONFIG,
			});
			expect(decision?.switchedModel).toBe(false);
			return decision?.chosen.effort;
		});
		expect(levels).toEqual(["low", "low", "medium", "high", "xhigh"]);
	});

	test("holds stronger effort on follow-ups and clamps to supported levels", () => {
		const currentModelKey = "antigravity-cli/gemini-4-neon";
		const route = (efforts: string[], continued: boolean) => chooseRoute({
			catalog: scanAvailableModels([fakeModel("antigravity-cli", "gemini-4-neon", { efforts })], DEFAULT_CONFIG, {}),
			classification: { ...moderateTurn, continued },
			currentModelKey,
			currentEffort: "xhigh",
			contextTokens: 110_000,
			config: DEFAULT_CONFIG,
		})?.chosen.effort;
		expect(route(["low", "medium", "high", "xhigh"], true)).toBe("xhigh");
		expect(route(["low", "medium", "high", "xhigh"], false)).toBe("medium");
		expect(route(["low", "high"], true)).toBe("high");
		expect(route(["low", "high"], false)).toBe("high");
	});

	test("list prices predict subscription burn without reporting a dollar bill", () => {
		const route = (output: number, config = DEFAULT_CONFIG) => chooseRoute({
			catalog: scanAvailableModels([fakeModel("anthropic", "claude-opus-5-5", { int: 59.1, input: output / 5, output })], config, {}),
			classification: hardResearchTurn, contextTokens: 20_000, config,
		})!.chosen;
		expect(route(20)).toMatchObject({ billing: "subscription", estimatedTokenCost: 0 });
		expect(route(200).totalScore).toBeGreaterThan(route(20).totalScore);
		expect(route(200).forecast!.listUsd).toBeCloseTo(route(20).forecast!.listUsd * 10);
		const metered = { ...DEFAULT_CONFIG, subscriptionProviders: [] };
		expect(route(20, metered).billing).toBe("metered");
		expect(route(20, metered).forecast?.requests).toBe(route(20).forecast!.requests);
		expect(route(20, metered).estimatedTokenCost).toBe(route(20).forecast!.listUsd);
		expect(route(200, metered).totalScore).toBeGreaterThan(route(20, metered).totalScore);
	});

	test("a cold long-context switch accounts for cached tool rounds and learned headroom", () => {
		const now = 1_800_000_000_000;
		const model = fakeModel("openai-codex", "gpt-6.3-astra", { int: 62, input: 8, output: 40, reasoning: false });
		model.cost.cacheRead = 0.4;
		const key = "openai-codex/gpt-6.3-astra";
		const snapshot: QuotaSnapshot = {
			updatedAt: now,
			providers: { "openai-codex": computeProviderQuotaState("openai-codex", [
				{ id: "5h", durationMs: 5 * HOUR_MS, usedFraction: 0.2, resetsAt: now + HOUR_MS },
			], now, now) },
			calibration: { source: "local", fetchedAt: now, models: { [key]: {
				short: { fractionPerUsd: 0.08, samples: 5 }, weekly: { fractionPerUsd: 0.01, samples: 6 },
			} } },
		};
		const catalog = scanAvailableModels([model], DEFAULT_CONFIG, {}, snapshot, now);
		const input: RouteInput = {
			catalog, config: DEFAULT_CONFIG, contextTokens: 166_000,
			classification: { ...hardResearchTurn, expectedOutputTokens: 500 }, workload: { "research:5": 30 },
		};
		const cold = chooseRoute(input)!.chosen.forecast!;
		const warm = chooseRoute({ ...input, currentModelKey: key })!.chosen.forecast!;
		expect(cold.requests).toBe(30);
		expect(cold.listUsd).toBeCloseTo((166000 * 8 + 29 * (166000 * 0.4 + 4000 * 8) + 30 * 500 * 40) / 1e6);
		expect(cold.listUsd - warm.listUsd).toBeCloseTo(166000 * (8 - 0.4) / 1e6);
		expect(cold.short).toBeCloseTo(cold.listUsd * 0.08);
		expect(cold.shareOfRemaining).toBeCloseTo(cold.short! / 0.8);
		expect(cold.weekly).toBeCloseTo(cold.listUsd * 0.01);
		expect(chooseRoute({ ...input, completedTurns: 24 })!.chosen.forecast!.requests).toBe(6);
		expect(chooseRoute({ ...input, config: { ...DEFAULT_CONFIG, maxTaskQuotaFraction: 0.3 } })).toBeUndefined();
		const fallback = fakeModel("openai-codex", "gpt-6.2-sol", { int: 59, input: 2, output: 10 });
		input.catalog = scanAvailableModels([model, fallback], DEFAULT_CONFIG, {}, snapshot, now);
		expect(chooseRoute({ ...input, currentModelKey: key, stableScene: true })?.chosen.model.id).toBe(fallback.id);
		snapshot.providers["openai-codex"]!.windows[0]!.usedFraction = 0.8;
		input.catalog = scanAvailableModels([model], DEFAULT_CONFIG, {}, snapshot, now);
		expect(chooseRoute(input)).toBeUndefined();
		expect(chooseRoute({ ...input, contextTokens: 100, workload: { "research:5": 1 } })?.chosen.modelKey).toBe(key);
	});

	test("scarcity learns per model, without overriding manual weights or reusing stale rates", () => {
		const now = 1_800_000_000_000;
		const known = fakeModel("openai-codex", "gpt-6.2-sol", { int: 57 });
		const next = fakeModel("openai-codex", "another", { int: 57 });
		const key = "openai-codex/gpt-6.2-sol";
		const snapshot: QuotaSnapshot = { updatedAt: now, providers: {}, calibration: {
			fetchedAt: now, source: "local", models: { [key]: { short: { fractionPerUsd: 0.3, samples: 6 } } },
		} };
		const [learned, prior] = scanAvailableModels([known, next], DEFAULT_CONFIG, {}, snapshot, now);
		expect(learned!.profile.quotaWeight).toBeGreaterThan(prior!.profile.quotaWeight);
		const config = { ...DEFAULT_CONFIG, modelOverrides: { [key]: { quotaWeight: 0.7 } } };
		expect(scanAvailableModels([known], config, {}, snapshot, now)[0]!.profile.quotaWeight).toBe(0.7);
		for (const item of [
			scanAvailableModels([known], DEFAULT_CONFIG, {}, snapshot, now + 2 * DAY_MS)[0]!,
			scanAvailableModels([known], { ...DEFAULT_CONFIG, quotaCalibrationUrl: "http://other/" }, {}, snapshot, now)[0]!,
		]) {
			expect(item.profile.quotaWeight).toBe(prior!.profile.quotaWeight);
			expect(item.budget).toBeUndefined();
		}
	});

	test("subscription token cost scales with live quota pressure and output size", () => {
		const catalog = scanAvailableModels([fakeModel("anthropic", "claude-opus-5-5", { int: 59.1 })], DEFAULT_CONFIG, {});
		const score = (pressure: number, classification: Classification) => {
			catalog[0]!.quotaPressure = pressure;
			return chooseRoute({ catalog, classification, contextTokens: 0, config: DEFAULT_CONFIG })!.chosen.totalScore;
		};
		const short = { ...hardResearchTurn, outputScale: "s" as const, expectedOutputTokens: 220 };
		const shortDelta = score(2, short) - score(1, short);
		const longDelta = score(2, hardResearchTurn) - score(1, hardResearchTurn);
		expect(shortDelta).toBeGreaterThan(0);
		expect(longDelta).toBeGreaterThan(shortDelta);
	});

	test("waiting longer for a stronger model is acceptable on hard turns but not easy ones", () => {
		const catalog = scanAvailableModels([
			fakeModel("anthropic", "quick", { int: 60, tps: 300 }),
			fakeModel("anthropic", "deep", { int: 72, tps: 30 }),
		], DEFAULT_CONFIG, {});
		const demand = { reasoning: 0.9, novelty: 0.8, complexity: 0.9, uncertainty: 0.7, execution: 0.1, confidence: 0.9 };
		const pick = (difficulty: 1 | 5) => chooseRoute({
			catalog, contextTokens: 0, config: DEFAULT_CONFIG,
			classification: difficulty === 5 ? { ...hardResearchTurn, demand } : { ...easyTurn, difficulty },
		})!.chosen.modelKey;
		expect(pick(1)).toBe("anthropic/quick");
		expect(pick(5)).toBe("anthropic/deep");
	});

	test("harder tasks discount switch latency and prefill waste but not actual quota burn", () => {
		const catalog = scanAvailableModels([
			fakeModel("anthropic", "current", { int: 60, efforts: ["xhigh"] }),
			fakeModel("anthropic", "twin", { int: 60, efforts: ["xhigh"] }),
		], DEFAULT_CONFIG, {});
		const gap = (difficulty: 1 | 4, config = DEFAULT_CONFIG) => {
			const decision = chooseRoute({
				catalog, classification: { ...hardResearchTurn, difficulty }, currentModelKey: "anthropic/current",
				contextTokens: 300_000, config,
			})!;
			const twin = decision.alternatives.find((c) => c.modelKey === "anthropic/twin")!;
			return twin.totalScore - decision.chosen.totalScore;
		};
		const prefillOnly = { ...DEFAULT_CONFIG, weights: { ...DEFAULT_CONFIG.weights, outputToken: 0 } };
		expect(gap(1)).toBeGreaterThan(10);
		expect(gap(4, prefillOnly)).toBeLessThan(gap(1, prefillOnly) * 0.2);
		expect(gap(4) - gap(4, prefillOnly)).toBeCloseTo(gap(1) - gap(1, prefillOnly));
		expect(gap(4)).toBeGreaterThan(gap(4, prefillOnly));
	});

	test("quota that would expire unused buys one difficulty level more on that provider", () => {
		const catalog = scanAvailableModels([
			fakeModel("anthropic", "strong", { int: 55 }),
			fakeModel("anthropic", "light", { int: 45 }),
		], DEFAULT_CONFIG, {});
		const route = (pressure: number) => {
			for (const item of catalog) item.quotaPressure = pressure;
			return chooseRoute({ catalog, classification: moderateTurn, contextTokens: 0, config: DEFAULT_CONFIG })!;
		};
		expect(route(1).chosen).toMatchObject({ greedy: false, effort: "medium", requiredIntelligence: 38 });
		const greedy = route(0.6);
		expect(greedy.chosen).toMatchObject({ greedy: true, effort: "high", requiredIntelligence: 50, intelligence: 55 });
		expect(greedy.classification.difficulty).toBe(3);
	});

	test("an easy aside inside a hard task keeps the current model and effort", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
		const input = {
			catalog, currentModelKey: "anthropic/claude-opus-5-5", currentEffort: "xhigh" as const,
			contextTokens: 3_000, config: DEFAULT_CONFIG,
		};
		expect(chooseRoute({ ...input, classification: easyTurn })!.chosen.isFree).toBe(true);
		const held = chooseRoute({ ...input, classification: { ...easyTurn, holdCurrent: true } })!;
		expect(held).toMatchObject({ switchedModel: false, keptCache: true });
		expect(held.chosen).toMatchObject({ modelKey: "anthropic/claude-opus-5-5", effort: "xhigh" });
	});

	test("excludes contributor training-opt-in models by default and filters embeddings", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
		const keys = catalog.map((m) => m.key);
		expect(keys).toContain("opencode-go/muse-ember-1.1-free");
		expect(keys).toContain("opencode-go/subq-savant-1.4-free");
		expect(keys).not.toContain("opencode-go/beam-contributor");
		expect(keys).not.toContain("opencode-go/gemini-embedding-2");

		const withTraining = scanAvailableModels(
			SAMPLE_MODELS,
			{ ...DEFAULT_CONFIG, allowTrainingModels: true },
			{},
		);
		expect(withTraining.map((m) => m.key)).toContain("opencode-go/beam-contributor");
	});

	test("routes short-context easy turn to a free model at its highest supported effort (max)", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
		const decision = chooseRoute({
			catalog,
			classification: easyTurn,
			currentModelKey: "antigravity-cli/gemini-4-neon",
			currentEffort: "high",
			contextTokens: 1_500,
			config: DEFAULT_CONFIG,
		});
		expect(decision).toBeDefined();
		expect(decision!.chosen.isFree).toBe(true);
		expect(decision!.chosen.effort).toBe("max");
		expect(decision!.switchedModel).toBe(true);
	});

	test("clamps free model effort to xhigh when model does not support max", () => {
		const xhighFree = fakeModel("opencode-go", "fast-preview-free", {
			input: 0,
			output: 0,
			ctx: 262_144,
			efforts: ["low", "medium", "high", "xhigh"],
		});
		const pool = [xhighFree, ...SAMPLE_MODELS.filter((m) => !m.id.endsWith("-free"))];
		const catalog = scanAvailableModels(pool, DEFAULT_CONFIG, {});
		const decision = chooseRoute({
			catalog,
			classification: easyTurn,
			currentModelKey: "antigravity-cli/gemini-4-neon",
			contextTokens: 1_000,
			config: DEFAULT_CONFIG,
		});
		expect(decision).toBeDefined();
		expect(decision!.chosen.modelKey).toBe("opencode-go/fast-preview-free");
		expect(decision!.chosen.effort).toBe("xhigh");
	});

	test("d1–d3 choose a qualifying free model over warm paid cache, even on long continuations", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
		for (const difficulty of [1, 2, 3] as const) {
			for (const contextTokens of [3_000, 120_000, 260_000]) {
				const decision = chooseRoute({
					catalog,
					classification: { ...moderateTurn, difficulty, continued: true, taskDifficulty: difficulty },
					currentModelKey: "antigravity-cli/gemini-4-neon",
					currentEffort: "high",
					contextTokens,
					config: DEFAULT_CONFIG,
				});
				expect(decision!.chosen.modelKey).toBe("opencode-go/muse-ember-1.1-free");
			}
		}
	});

	test("a free model must meet capability, context capacity, input support and health requirements", () => {
		const ember = fakeModel("meta", "muse-ember-1.1", { int: 40.8, ctx: 128_000 });
		const weak = fakeModel("opencode-go", "weak-free", { int: 30 });
		const paid = fakeModel("openai-codex", "vision", { int: 52, inputTypes: ["text", "image"] });
		const config = {
			...DEFAULT_CONFIG,
			modelOverrides: { "meta/muse-ember-1.1": { free: true, freeWeight: 1.5 } },
		};
		const catalog = scanAvailableModels([weak, ember, paid], config, {});
		const input = { catalog, config, classification: moderateTurn, contextTokens: 120_000 };
		expect(chooseRoute(input)?.chosen.modelKey).toBe("meta/muse-ember-1.1");
		expect(chooseRoute({ ...input, contextTokens: 127_251 })?.chosen.modelKey).toBe("openai-codex/vision");
		expect(chooseRoute({ ...input, requiresImages: true })?.chosen.modelKey).toBe("openai-codex/vision");
		catalog[1]!.recentErrorPenalty = 1;
		expect(chooseRoute(input)?.chosen.modelKey).toBe("openai-codex/vision");
		expect(chooseRoute({ ...input, contextTokens: 1_000_000 })).toBeUndefined();
	});

	test("Ember weight breaks a close free-tier race and exhaustion still takes precedence", () => {
		const other = fakeModel("opencode-go", "other-free", { int: 40.8, tps: 125 });
		const ember = fakeModel("meta", "muse-ember-1.1", { int: 40.8, tps: 120 });
		const paid = fakeModel("openai-codex", "backup", { int: 50 });
		const config = {
			...DEFAULT_CONFIG,
			modelOverrides: { "meta/muse-ember-1.1": { free: true } },
		};
		const catalog = scanAvailableModels([other, ember, paid], config, {});
		const input = { catalog, config, classification: moderateTurn, contextTokens: 50_000 };
		expect(chooseRoute(input)?.chosen.modelKey).toBe("opencode-go/other-free");
		const preferred = { ...input, config: {
			...config, modelOverrides: { "meta/muse-ember-1.1": { free: true, freeWeight: 1.5 } },
		} };
		expect(chooseRoute(preferred)?.chosen.modelKey).toBe("meta/muse-ember-1.1");
		catalog[0]!.quotaExhausted = catalog[2]!.quotaExhausted = true;
		expect(chooseRoute(preferred)?.chosen.modelKey).toBe("meta/muse-ember-1.1");
		catalog[1]!.quotaExhausted = true;
		catalog[2]!.quotaExhausted = false;
		expect(chooseRoute(preferred)?.chosen.modelKey).toBe("openai-codex/backup");
	});

	test("when no free model fits, preserves KV cache on an easy turn by downgrading thinking", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
		for (const item of catalog) if (item.isFree) item.quotaExhausted = true;
		const decision = chooseRoute({
			catalog,
			classification: easyTurn,
			currentModelKey: "antigravity-cli/gemini-4-neon",
			currentEffort: "high",
			contextTokens: 45_000,
			config: DEFAULT_CONFIG,
		});
		expect(decision).toBeDefined();
		expect(decision!.switchedModel).toBe(false);
		expect(decision!.keptCache).toBe(true);
		expect(decision!.chosen.modelKey).toBe("antigravity-cli/gemini-4-neon");
		expect(decision!.chosen.effort).toBe("low");
		expect(decision!.chosen.estimatedPrefillTokens).toBe(0);
	});

	test("escalates from free model to frontier high/xhigh/max on d5 research turn", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
		const decision = chooseRoute({
			catalog,
			classification: hardResearchTurn,
			currentModelKey: "opencode-go/muse-ember-1.1-free",
			currentEffort: "max",
			contextTokens: 8_000,
			config: DEFAULT_CONFIG,
		});
		expect(decision).toBeDefined();
		expect(decision!.switchedModel).toBe(true);
		expect(decision!.chosen.tier).toBe("frontier");
		expect(decision!.chosen.intelligence).toBeGreaterThanOrEqual(58);
		expect(["high", "xhigh", "max"]).toContain(decision!.chosen.effort);
	});

	test("skips quarantined models (e.g. HTTP 400 privacy/policy error) completely", () => {
		const now = Date.now();
		const telemetry: TelemetryStore = {
			"opencode-go/muse-ember-1.1-free": {
				emaTps: 120,
				emaTtftMs: 800,
				samples: 1,
				consecutiveErrors: 1,
				lastErrorAt: now - 10_000,
				blockedUntil: now + 24 * HOUR_MS,
				blockReason: "HTTP 400 privacy policy",
				lastUsedAt: now - 10_000,
			},
		};
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, telemetry, undefined, now);
		expect(catalog.map((m) => m.key)).not.toContain("opencode-go/muse-ember-1.1-free");
		expect(catalog.map((m) => m.key)).toContain("opencode-go/subq-savant-1.4-free");
	});

	test("filters out stale bundled models not served by auth-gateway /v1/models", () => {
		const now = Date.now();
		const snapshot: QuotaSnapshot = {
			updatedAt: now,
			providers: {},
			gatewayModelIds: [
				"opencode-go/muse-ember-1.1-free",
				"antigravity-cli/gemini-4-neon",
				"anthropic/claude-opus-5-5",
				"openai-codex/gpt-6.2-sol",
			],
		};
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}, snapshot, now);
		expect(catalog.map((m) => m.key).sort()).toEqual([
			"anthropic/claude-opus-5-5",
			"antigravity-cli/gemini-4-neon",
			"openai-codex/gpt-6.2-sol",
			"opencode-go/muse-ember-1.1-free",
		]);
	});

	test("keeps models of a provider configured directly, outside the auth-gateway", () => {
		const now = Date.now();
		const snapshot: QuotaSnapshot = {
			updatedAt: now,
			providers: {},
			gatewayModelIds: ["anthropic/claude-opus-5-5", "opencode-go/muse-ember-1.1-free", "antigravity-cli/gemini-4-hydrogen"],
		};
		const direct = fakeModel("meta", "muse-ember-1.1", { int: 40.8, input: 0.07, output: 0.35 });
		const keys = scanAvailableModels([...SAMPLE_MODELS, direct], DEFAULT_CONFIG, {}, snapshot, now).map((m) => m.key);
		expect(keys).toContain("meta/muse-ember-1.1");
		expect(keys).toContain("anthropic/claude-opus-5-5");
		expect(keys).not.toContain("antigravity-cli/gemini-4-neon"); // still dropped: gateway serves antigravity-cli without it
	});

	test("default empty allowedProviders accepts every available provider; explicit list narrows it", () => {
		const openai = fakeModel("openai", "gpt-5.4", { int: 52, input: 2.5, output: 10 });
		const openrouter = fakeModel("openrouter", "deepseek-r1", { int: 46, input: 0.5, output: 2 });
		const anthropic = fakeModel("anthropic", "claude-opus-5-5", { int: 59 });
		const all = scanAvailableModels([openai, openrouter, anthropic], DEFAULT_CONFIG, {}).map((m) => m.key);
		expect(all).toEqual(["openai/gpt-5.4", "openrouter/deepseek-r1", "anthropic/claude-opus-5-5"]);
		const narrow = scanAvailableModels(
			[openai, openrouter, anthropic],
			{ ...DEFAULT_CONFIG, allowedProviders: ["anthropic"] },
			{},
		).map((m) => m.key);
		expect(narrow).toEqual(["anthropic/claude-opus-5-5"]);
	});

	test("a zero price omp could not determine is not treated as free", () => {
		const isFree = (pricingStatus: string | undefined) => {
			const model = { ...fakeModel("cursor", "claude-opus-5-6", { int: 65, input: 0, output: 0 }), pricingStatus };
			return scanAvailableModels([model], DEFAULT_CONFIG, {})[0]!.isFree;
		};
		for (const status of ["unknown", "variable", "included"]) expect(isFree(status)).toBe(false);
		for (const status of ["free", undefined]) expect(isFree(status)).toBe(true);
	});

	describe("Cursor third-party models", () => {
		const config = { ...DEFAULT_CONFIG, subscriptionProviders: ["anthropic", "cursor"] };
		const opus = (provider: string, price = 5) =>
			fakeModel(provider, "claude-opus-5-6", { int: 65, input: price, output: price * 5 });
		const hard: Classification = { ...easyTurn, difficulty: 4 };
		const route = (models: Model<Api>[], currentModelKey?: string) => chooseRoute({
			catalog: scanAvailableModels(models, config, {}), config, classification: hard,
			contextTokens: 1_000, currentModelKey,
		})!.chosen;

		test("yield to a qualifying subscription model, even as the incumbent", () => {
			const models = [opus("cursor"), opus("anthropic")];
			expect(route(models).model.provider).toBe("anthropic");
			expect(route(models, "cursor/claude-opus-5-6").model.provider).toBe("anthropic");
		});

		test("do not replace a subscription model that only misses the raised surplus-quota bar", () => {
			const sol = fakeModel("openai-codex", "gpt-6.2-sol", { int: 54 });
			const catalog = scanAvailableModels([opus("cursor"), sol],
				{ ...config, subscriptionProviders: ["openai-codex", "cursor"] }, {});
			catalog.find((m) => m.model.provider === "openai-codex")!.quotaPressure = 0.5;
			const decision = chooseRoute({ catalog, config, classification: hard, contextTokens: 1_000 });
			expect(decision?.chosen.model.provider).toBe("openai-codex");
		});

		test("back up an exhausted subscription", () => {
			const catalog = scanAvailableModels([opus("cursor"), opus("anthropic")], config, {});
			catalog.find((m) => m.model.provider === "anthropic")!.quotaExhausted = true;
			const decision = chooseRoute({ catalog, config, classification: hard, contextTokens: 1_000 });
			expect(decision?.chosen.model.provider).toBe("cursor");
		});

		test("serve when nothing included qualifies, billed as metered", () => {
			const weak = fakeModel("anthropic", "claude-haiku-5-5", { int: 34 });
			expect(route([weak, opus("cursor")])).toMatchObject({ billing: "metered", modelKey: "cursor/claude-opus-5-6" });
		});

		test("borrow a price when omp has none; first-party models stay included", () => {
			const unpriced = (id: string) => ({ ...fakeModel("cursor", id, { input: 0, output: 0 }), pricingStatus: "unknown" });
			const catalog = scanAvailableModels(
				[unpriced("claude-opus-5-6-1m-fast"), unpriced("mystery"), unpriced("grok-4.7"), opus("anthropic")],
				{ ...config, modelOverrides: { "cursor/grok-4.7": { free: false } } }, {},
			);
			const byId = (id: string) => catalog.find((m) => m.model.id === id && m.model.provider === "cursor")!;
			expect(byId("claude-opus-5-6-1m-fast").cost.input).toBe(5);
			expect(byId("mystery").cost.input).toBeGreaterThan(0);
			expect(byId("grok-4.7").payPerUse).toBe(false);
		});

		test("track the two usage pools separately", () => {
			const limit = (id: string, usedFraction: number) =>
				({ id: `cursor:usd:individual-${id}`, window: { id: "monthly" }, amount: { usedFraction } });
			const next = parseUsageReports(JSON.stringify({
				reports: [{ provider: "cursor", limits: [limit("auto", 0), limit("api", 1)] }],
			}))!;
			const stale = { updatedAt: 0, providers: { cursor: computeProviderQuotaState("cursor", [], 0) } };
			const { providers } = trackQuotaUsage(stale, next);
			const state = (id: string) => providers[quotaKeyForModel("cursor", id, Object.keys(providers))];
			expect(state("grok-4.7")?.exhausted).toBe(false);
			expect(state("claude-opus-5-6")?.exhausted).toBe(true);
			expect(providers.cursor).toBeUndefined();
		});
	});

	test("a free override makes a priced promo model count as free", () => {
		const promo = fakeModel("meta", "muse-ember-1.1", { int: 40.8, input: 0.07, output: 0.35 });
		const base = { ...DEFAULT_CONFIG, allowedProviders: ["meta"] };
		expect(scanAvailableModels([promo], base, {})[0]!.isFree).toBe(false);
		const config = { ...base, modelOverrides: { "meta/muse-ember-1.1": { free: true } } };
		expect(scanAvailableModels([promo], config, {})[0]!.isFree).toBe(true);
	});

	const quiet = { timeZone: "America/Los_Angeles", startHour: 0, endHour: 7, weight: 0.2 };
	const reset = Date.parse("2026-12-15T15:00Z");
	const week = { id: "7d", usedFraction: 0.75, durationMs: 7 * DAY_MS, resetsAt: reset };

	test("counts every Pacific night at reduced demand, including short and long DST nights", () => {
		for (const [date, hours, expected] of [
			["2026-12-15T15:00Z", 40, 28.8], ["2026-12-15T15:00Z", 19, 13.4],
			["2026-12-15T15:00Z", 7, 1.4], ["2026-03-08T14:00Z", 6, 1.2], ["2026-11-01T15:00Z", 8, 1.6],
		] as const) {
			const resetsAt = Date.parse(date);
			const now = resetsAt - hours * HOUR_MS;
			const state = computeProviderQuotaState("anthropic", [{ ...week, resetsAt }], now, now, quiet);
			expect(state.summary).toContain(expected + "h equivalent");
			expect(state.pressureMultiplier).toBeLessThan(1);
		}
	});

	test("protects short windows, explicit limits and missing resets even near weekly renewal", () => {
		const now = reset - 7 * HOUR_MS;
		const short = { id: "5h", durationMs: 5 * HOUR_MS, resetsAt: now + 5 * HOUR_MS };
		const pressure = (usedFraction: number) => computeProviderQuotaState("anthropic",
			[week, { ...short, usedFraction }], now, now, quiet);
		expect(pressure(0.91).pressureMultiplier).toBeGreaterThan(1);
		expect(pressure(0.96).exhausted).toBe(true);
		const blocked = [{ ...week, status: "rate_limited" }];
		expect(computeProviderQuotaState("anthropic", blocked, now, now, quiet).exhausted).toBe(true);
		expect(computeProviderQuotaState("anthropic", blocked, now, reset, quiet).exhausted).toBe(false);
		expect(computeProviderQuotaState("anthropic", [{ ...week, resetsAt: undefined }], now, now, quiet)
			.pressureMultiplier).toBeGreaterThanOrEqual(1);
	});

	test("equal usage and reset can yield different pressure by provider, without carrying history past reset", () => {
		const now = reset - 19 * HOUR_MS;
		function snapshot(at: number, a: number, b: number, resetsAt = reset) {
			const state = (name: string, usedFraction: number) => computeProviderQuotaState(name,
				[{ ...week, usedFraction, resetsAt }], at, at, quiet);
			return { updatedAt: at, providers: { a: state("a", a), b: state("b", b) } };
		}
		const tracked = trackQuotaUsage(snapshot(now - 6 * HOUR_MS, 0.45, 0.74), snapshot(now, 0.75, 0.75), quiet);
		const pressure = (id: string) => computeProviderQuotaState(id, tracked.providers[id]!.windows, now, now, quiet);
		expect(pressure("a").pressureMultiplier).toBeGreaterThan(1);
		expect(pressure("b").pressureMultiplier).toBeLessThan(1);
		const fresh = trackQuotaUsage(tracked, snapshot(reset, 0.8, 0.8, reset + 7 * DAY_MS), quiet);
		expect(fresh.providers.a!.windows[0]!.samples).toBeUndefined();
	});

	test("upgrade between equally rated models depends on remaining demand before reset", () => {
		const config = { ...DEFAULT_CONFIG, lowUsageHours: quiet };
		const models = ["antigravity-cli", "anthropic"].map(p => fakeModel(p, "claude-opus-5-5", { int: 60 }));
		function upgrade(hours: number) {
			const now = reset - hours * HOUR_MS;
			const anthropic = computeProviderQuotaState("anthropic", [week], now, now);
			const catalog = scanAvailableModels(models, config, {}, { updatedAt: now, providers: { anthropic } }, now);
			return chooseRoute({ catalog, config, classification: hardResearchTurn, contextTokens: 50_000,
				currentModelKey: "opencode-go/muse-ember-1.1-free" })?.chosen.model.provider;
		}
		expect(upgrade(120)).toBe("antigravity-cli");
		expect(upgrade(19)).toBe("anthropic");
	});

	test("computes 5h spike pressure, 7d pacing pressure, and expiring surplus discount", () => {
		const now = Date.now();

		const hot5h = computeProviderQuotaState(
			"openai-codex",
			[{ id: "5h", usedFraction: 0.88, durationMs: 5 * HOUR_MS, resetsAt: now + 3.5 * HOUR_MS }],
			now,
			now,
		);
		expect(hot5h.exhausted).toBe(false);
		expect(hot5h.pressureMultiplier).toBeGreaterThan(2.0);

		const hot7d = computeProviderQuotaState(
			"anthropic",
			[{ id: "7d", usedFraction: 0.85, durationMs: 7 * DAY_MS, resetsAt: now + 5 * DAY_MS }],
			now,
			now,
		);
		expect(hot7d.pressureMultiplier).toBeGreaterThan(2.2);

		const surplus = computeProviderQuotaState(
			"opencode-go",
			[{ id: "7d", usedFraction: 0.4, durationMs: 7 * DAY_MS, resetsAt: now + 3 * HOUR_MS }],
			now,
			now,
		);
		expect(surplus.pressureMultiplier).toBeLessThan(0.8);
	});

	test("routes away from exhausted 5h/7d provider to healthy provider (including neutral Google)", () => {
		const now = Date.now();
		const quota: QuotaSnapshot = {
			updatedAt: now,
			providers: {
				"openai-codex": computeProviderQuotaState(
					"openai-codex",
					[{ id: "5h", usedFraction: 0.98, durationMs: 5 * HOUR_MS, resetsAt: now + 3 * HOUR_MS }],
					now,
					now,
				),
				anthropic: computeProviderQuotaState(
					"anthropic",
					[{ id: "7d", usedFraction: 0.97, durationMs: 7 * DAY_MS, resetsAt: now + 2 * DAY_MS }],
					now,
					now,
				),
			},
		};

		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}, quota, now);
		const neon = catalog.find((m) => m.key === "antigravity-cli/gemini-4-neon")!;
		expect(neon.quotaPressure).toBe(1.0);
		expect(neon.quotaExhausted).toBe(false);

		const decision = chooseRoute({
			catalog,
			classification: hardResearchTurn,
			currentModelKey: "openai-codex/gpt-6.2-sol",
			contextTokens: 20_000,
			config: DEFAULT_CONFIG,
		});
		expect(decision).toBeDefined();
		expect(decision!.chosen.model.provider).toBe("antigravity-cli");
		expect(decision!.switchedModel).toBe(true);
	});

	test("an exhausted Antigravity model group blocks only its own models", () => {
		const now = Date.now();
		const bucket = (window: string, remaining: number, resetMs?: number, disabled?: boolean) => ({
			window,
			remaining_fraction: remaining,
			...(resetMs === undefined ? {} : { reset_time: new Date(now + resetMs).toISOString() }),
			...(disabled ? { disabled } : {}),
		});
		const usage = JSON.stringify({
			status: "SUCCESS",
			command: { data: { groups: [
				{ name: "Gemini Models", buckets: [bucket("weekly", 0, 22 * HOUR_MS), bucket("5h", 1, undefined, true)] },
				{ name: "Claude and GPT models", buckets: [bucket("weekly", 0.49, 2 * DAY_MS), bucket("5h", 1)] },
			] } },
		});
		const quota = parseAntigravityUsage(usage, now)!;
		expect(Object.keys(quota.providers).sort()).toEqual(["antigravity-cli:claude+gpt", "antigravity-cli:gemini"]);

		const catalog = scanAvailableModels([
			...SAMPLE_MODELS,
			fakeModel("antigravity-cli", "claude-opus-5-5", { int: 70, input: 5, output: 25 }),
		], DEFAULT_CONFIG, {}, quota, now);
		const byKey = (key: string) => catalog.find((m) => m.key === key)!;
		expect(byKey("antigravity-cli/gemini-4-neon").quotaExhausted).toBe(true);
		expect(byKey("antigravity-cli/gemini-4-hydrogen").quotaExhausted).toBe(true);
		expect(byKey("antigravity-cli/claude-opus-5-5").quotaExhausted).toBe(false);
		expect(byKey("anthropic/claude-opus-5-5").quotaExhausted).toBe(false);

		const decision = chooseRoute({
			catalog,
			classification: hardResearchTurn,
			currentModelKey: "antigravity-cli/gemini-4-neon",
			contextTokens: 20_000,
			config: DEFAULT_CONFIG,
		});
		expect(decision!.chosen.modelKey).not.toStartWith("antigravity-cli/gemini");

		// After the weekly reset the stored snapshot stops blocking the group.
		const later = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}, quota, now + DAY_MS);
		expect(later.find((m) => m.key === "antigravity-cli/gemini-4-neon")!.quotaExhausted).toBe(false);
	});

	test("rejects agy usage output that is not a successful report", () => {
		expect(parseAntigravityUsage(JSON.stringify({ status: "ERROR" }))).toBeUndefined();
		expect(parseAntigravityUsage("Please log in")).toBeUndefined();
	});

	test("never falls back to exhausted models even when other candidates recently errored", () => {
		const catalog = scanAvailableModels([
			fakeModel("anthropic", "exhausted", { int: 64 }),
			fakeModel("openai-codex", "available", { int: 42 }),
		], DEFAULT_CONFIG, {});
		const input = { catalog, config: DEFAULT_CONFIG, classification: hardResearchTurn, contextTokens: 0 };
		catalog[0]!.quotaExhausted = true;
		catalog[1]!.recentErrorPenalty = 30;
		expect(chooseRoute(input)?.chosen.modelKey).toBe("openai-codex/available");
		catalog[1]!.quotaExhausted = true;
		expect(chooseRoute(input)).toBeUndefined();
	});

	test("detects gateway endpoint and providers from both YAML and JSON models.yml", () => {
		const yaml = `
providers:
  anthropic:
    baseUrl: http://127.0.0.1:4000/
    transport: pi-native
    apiKey: demo-token-123
  openai:
    baseUrl: http://127.0.0.1:4000
    transport: pi-native
    apiKey: demo-token-123
  direct:
    baseUrl: http://127.0.0.1:5000
    transport: pi-native
    apiKey: demo-token-999
`;
		expect(detectGateway(yaml)).toEqual({
			endpoint: { baseUrl: "http://127.0.0.1:4000", apiKey: "demo-token-123" },
			providers: ["anthropic", "openai"],
		});

		const json = JSON.stringify({
			providers: {
				anthropic: {
					baseUrl: "http://127.0.0.1:4000",
					transport: "pi-native",
					apiKey: "demo-token-456",
				},
			},
		});
		expect(detectGateway(json)).toEqual({
			endpoint: { baseUrl: "http://127.0.0.1:4000", apiKey: "demo-token-456" },
			providers: ["anthropic"],
		});
	});

	test("mid-task escalation triggers on easy turn overflow, consecutive tool errors, and context growth (max 1/task)", () => {
		const cfg = DEFAULT_CONFIG.midTaskEscalation;

		// 1. Easy d2 task hitting 3 tool turns -> escalates to d3
		const stepSig = evaluateMidTaskEscalation(
			{
				active: true,
				initialDifficulty: 2,
				currentDifficulty: 2,
				kind: "code",
				toolTurns: 3,
				consecutiveToolErrors: 0,
				escalations: 0,
				startContextTokens: 2_000,
			},
			6_000,
			cfg,
		);
		expect(stepSig?.trigger).toBe("step_overflow");
		expect(stepSig?.nextDifficulty).toBe(3);

		// 2. Consecutive tool errors on d3 task -> escalates to d4
		const errSig = evaluateMidTaskEscalation(
			{
				active: true,
				initialDifficulty: 3,
				currentDifficulty: 3,
				kind: "debug",
				toolTurns: 2,
				consecutiveToolErrors: 2,
				escalations: 0,
				startContextTokens: 5_000,
			},
			8_000,
			cfg,
		);
		expect(errSig?.trigger).toBe("tool_errors");
		expect(errSig?.nextDifficulty).toBe(4);

		// 3. Sudden +16k context growth after two tool turns -> d4.
		const ctxSig = evaluateMidTaskEscalation(
			{
				active: true,
				initialDifficulty: 2,
				currentDifficulty: 2,
				kind: "qa",
				toolTurns: 2,
				consecutiveToolErrors: 0,
				escalations: 0,
				startContextTokens: 2_000,
			},
			18_500,
			cfg,
		);
		expect(ctxSig?.trigger).toBe("context_growth");
		expect(ctxSig?.nextDifficulty).toBe(4);

		// 4. Respects maxEscalationsPerTask cap (no thrashing)
		const capped = evaluateMidTaskEscalation(
			{
				active: true,
				initialDifficulty: 2,
				currentDifficulty: 3,
				kind: "code",
				toolTurns: 5,
				consecutiveToolErrors: 3,
				escalations: 1,
				startContextTokens: 2_000,
			},
			25_000,
			cfg,
		);
		expect(capped).toBeUndefined();
	});

	test("free models ignore provider quota exhaustion and pressure", () => {
		const now = Date.now();
		const quota: QuotaSnapshot = {
			updatedAt: now,
			providers: {
				"opencode-go": computeProviderQuotaState(
					"opencode-go",
					[{ id: "5h", usedFraction: 0.99, durationMs: 5 * HOUR_MS, resetsAt: now + 3 * HOUR_MS }],
					now,
					now,
				),
			},
		};
		expect(quota.providers["opencode-go"]!.exhausted).toBe(true);

		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}, quota, now);
		const freeModel = catalog.find((m) => m.isFree && m.model.provider === "opencode-go")!;
		expect(freeModel).toBeDefined();
		expect(freeModel.quotaExhausted).toBe(false);
		expect(freeModel.quotaPressure).toBe(1);
	});
});

describe("AA capability blend", () => {
	const coderCaps = { general: 50, coding: 90, agentic: 80, engineering: 40, legal: 30 };
	const writerCaps = { general: 50, coding: 40, engineering: 70, legal: 90, strategy: 80 };
	const setup = (extraOverrides: Record<string, unknown> = {}) => {
		const config = {
			...DEFAULT_CONFIG,
			modelOverrides: {
				"opencode-go/coder": { capabilities: coderCaps },
				"opencode-go/writer": { capabilities: writerCaps },
				...extraOverrides,
			},
		};
		const models = [fakeModel("opencode-go", "coder", { int: 50 }), fakeModel("opencode-go", "writer", { int: 52 })];
		return { config, catalog: scanAvailableModels(models, config, {}) };
	};
	const d5 = (over: Partial<Classification>): Classification => ({
		difficulty: 5, kind: "qa", outputScale: "l", expectedOutputTokens: 2200,
		classifierMs: 0, source: "heuristic", ...over,
	});

	test("writing tasks reward the legal/strategy-strong model despite a lower coding profile", () => {
		const { config, catalog } = setup();
		const route = chooseRoute({ catalog, config, contextTokens: 0, classification: d5({ domain: "writing" }) });
		expect(route?.chosen.modelKey).toBe("opencode-go/writer");
		expect(route?.chosen.baseIntelligence).toBe(52);
		expect(route?.chosen.capabilityDelta).toBeCloseTo(8.05);
		expect(route?.chosen.intelligence).toBeCloseTo(60.05);
		expect(route?.chosen.intelligenceSource).toBe("aa");
	});

	test("code tasks reward the coding/agentic-strong model, with kind as the domain fallback", () => {
		const { config, catalog } = setup();
		const route = chooseRoute({ catalog, config, contextTokens: 0, classification: d5({ kind: "code" }) });
		expect(route?.chosen.modelKey).toBe("opencode-go/coder");
		expect(route?.chosen.capabilityDelta).toBeCloseTo(6.825);
		expect(route?.chosen.intelligence).toBeCloseTo(56.825);
	});

	test("code profile falls back to engineering when coding/agentic are absent (free API)", () => {
		const config = {
			...DEFAULT_CONFIG,
			modelOverrides: {
				"opencode-go/coder": { capabilities: { general: 50, engineering: 65 } },
				"opencode-go/writer": { capabilities: { general: 50, engineering: 45 } },
			},
		};
		const models = [fakeModel("opencode-go", "coder", { int: 50 }), fakeModel("opencode-go", "writer", { int: 52 })];
		const catalog = scanAvailableModels(models, config, {});
		const route = chooseRoute({ catalog, config, contextTokens: 0, classification: d5({ kind: "code" }) });
		expect(route?.chosen.modelKey).toBe("opencode-go/coder");
		expect(route?.chosen.capabilityDelta).toBeCloseTo(3.28125);
	});

	test("a scene pool excludes stronger models even when stable and never falls back outside it", () => {
		const { catalog, config } = setup();
		const input: RouteInput = {
			config: { ...config, sceneModels: { writing: ["opencode-go/coder"] } },
			catalog, classification: d5({ domain: "writing" }), contextTokens: 0,
			currentModelKey: "opencode-go/writer", stableScene: true,
		};
		expect(chooseRoute(input)?.chosen.modelKey).toBe("opencode-go/coder");
		catalog.find(m => m.key === "opencode-go/coder")!.quotaExhausted = true;
		expect(chooseRoute(input)).toBeUndefined();
	});

	test("general tasks and models without AA scores are unchanged", () => {
		const { config, catalog } = setup();
		const route = chooseRoute({ catalog, config, contextTokens: 0, classification: d5({}) });
		expect(route?.chosen.modelKey).toBe("opencode-go/writer");
		expect(route?.chosen.capabilityDelta).toBe(0);
		expect(route?.chosen.intelligence).toBe(52);
		const bare = scanAvailableModels([fakeModel("opencode-go", "coder", { int: 50 })], DEFAULT_CONFIG, {});
		expect(capabilityDelta(bare[0]!, "code", DEFAULT_CONFIG)).toBe(0);
	});

	test("explicit per-effort overrides stay authoritative over AA scores", () => {
		const all44 = { low: 44, medium: 44, high: 44, xhigh: 44, max: 44 };
		const { config, catalog } = setup({ "opencode-go/writer": { capabilities: writerCaps, intelligence: all44 } });
		const writerOnly = catalog.filter((m) => m.key === "opencode-go/writer");
		const route = chooseRoute({ catalog: writerOnly, config, contextTokens: 0, classification: d5({ domain: "writing" }) });
		expect(route?.chosen.intelligence).toBe(44);
		expect(route?.chosen.capabilityDelta).toBe(0);
		expect(route?.chosen.intelligenceSource).toBe("override");
	});

	test("delta is capped and requires a general reference score", () => {
		const config = {
			...DEFAULT_CONFIG,
			modelOverrides: { "opencode-go/x": { capabilities: { general: 0, coding: 500 } } },
		};
		const catalog = scanAvailableModels([fakeModel("opencode-go", "x", { int: 40 })], config, {});
		expect(capabilityDelta(catalog[0]!, "code", config)).toBe(12);
		const noRef = scanAvailableModels([fakeModel("opencode-go", "x", { int: 40 })], {
			...DEFAULT_CONFIG,
			modelOverrides: { "opencode-go/x": { capabilities: { coding: 90 } } },
		}, {});
		expect(capabilityDelta(noRef[0]!, "code", DEFAULT_CONFIG)).toBe(0);
	});
});

