import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { scanAvailableModels } from "../src/catalog.ts";
import { computeProviderQuotaState, detectGatewayEndpoint } from "../src/quota.ts";
import { chooseRoute, evaluateMidTaskEscalation } from "../src/scorer.ts";
import { DEFAULT_CONFIG } from "../src/storage.ts";
import type { Classification, QuotaSnapshot, TelemetryStore } from "../src/types.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function fakeModel(
	provider: string,
	id: string,
	opts: {
		input?: number;
		output?: number;
		cacheWrite?: number;
		ctx?: number | null;
		reasoning?: boolean;
		efforts?: string[];
	} = {},
): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "http://127.0.0.1:4000",
		reasoning: opts.reasoning ?? true,
		thinking: opts.efforts ? { mode: "effort", efforts: opts.efforts } : undefined,
		input: ["text"],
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
		input: 3,
		output: 15,
		efforts: ["low", "medium", "high", "xhigh", "max"],
	}),
	fakeModel("openai-codex", "gpt-6.2-sol", { input: 2, output: 10, ctx: 500_000 }),
	fakeModel("anthropic", "claude-opus-5-5", { input: 4, output: 20, cacheWrite: 5 }),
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
	test("holds a healthy model on the first easier turn, then allows a cheaper replacement", () => {
		const input = {
			catalog: scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}),
			currentModelKey: "antigravity-cli/gemini-4-neon",
			currentEffort: "high" as const,
			contextTokens: 500,
			config: DEFAULT_CONFIG,
		};
		const classification = { ...easyTurn, continued: true };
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
			classification: { ...moderateTurn, continued: true, phase: "verification", stepDown: true },
			currentModelKey: "antigravity-cli/gemini-4-neon",
			currentEffort: "xhigh", contextTokens: 110_000, config: DEFAULT_CONFIG,
		});
		expect(decision?.chosen.effort).toBe("high");
	});
	test("uses progressively stronger effort on Neon with a long context", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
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

	test("uses paid workhorse (not free model) for moderate d3 coding/research turns", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
		const decision = chooseRoute({
			catalog,
			classification: moderateTurn,
			currentModelKey: "opencode-go/muse-ember-1.1-free",
			contextTokens: 3_000,
			config: DEFAULT_CONFIG,
		});
		expect(decision).toBeDefined();
		expect(decision!.chosen.isFree).toBe(false);
		expect(decision!.chosen.intelligence).toBeGreaterThanOrEqual(76);
	});

	test("preserves KV cache on long-context easy turn by downgrading thinking instead of switching", () => {
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {});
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
		expect(decision!.chosen.intelligence).toBeGreaterThanOrEqual(92);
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
			gatewayModelIds: ["opencode-go/muse-ember-1.1-free", "antigravity-cli/gemini-4-neon"],
		};
		const catalog = scanAvailableModels(SAMPLE_MODELS, DEFAULT_CONFIG, {}, snapshot, now);
		expect(catalog.map((m) => m.key).sort()).toEqual([
			"antigravity-cli/gemini-4-neon",
			"opencode-go/muse-ember-1.1-free",
		]);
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

	test("parses gateway endpoint from both YAML and JSON models.yml", () => {
		const yaml = `
providers:
  anthropic:
    baseUrl: http://127.0.0.1:4000/
    transport: pi-native
    apiKey: demo-token-123
`;
		expect(detectGatewayEndpoint(yaml)).toEqual({
			baseUrl: "http://127.0.0.1:4000",
			apiKey: "demo-token-123",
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
		expect(detectGatewayEndpoint(json)).toEqual({
			baseUrl: "http://127.0.0.1:4000",
			apiKey: "demo-token-456",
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

		// 3. Sudden +16k context growth on easy d2 task -> escalates to d3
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
		expect(ctxSig?.nextDifficulty).toBe(3);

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
});

