import { expect, mock, test } from "bun:test";
import { scanAvailableModels } from "../src/catalog.ts";
import { DEFAULT_CONFIG, recordJudgeTelemetry, recordTurnTelemetry } from "../src/storage.ts";
import type { TelemetryStore } from "../src/types.ts";

mock.module("@oh-my-pi/pi-ai", () => ({ completeSimple: async () => ({ content: [] }) }));
const { rankJudges } = await import("../src/classifier.ts");

const model = (provider: string, id: string, int: number | undefined, tps: number, price: number) => ({
	provider, id, int, tps, name: id, reasoning: true, api: "openai-completions", input: ["text"],
	cost: { input: price, output: price * 5, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 16_384,
}) as unknown as Parameters<typeof scanAvailableModels>[0][number];

const MODELS = [
	model("anthropic", "big", 62, 100, 5),
	model("opencode-go", "quick", 40, 250, 0.1),
	model("opencode-go", "muse-free", 40.8, 90, 0),
	model("opencode-go", "unrated", undefined, 300, 0.1),
	model("opencode-go", "weak", 20, 300, 0.1),
];

test("ranks rated judges by expected wait plus quota cost, unrated and weak ones last", () => {
	const keys = rankJudges(scanAvailableModels(MODELS, DEFAULT_CONFIG, {}), DEFAULT_CONFIG).map((m) => m.key);
	expect(keys.slice(0, 3)).toEqual(["opencode-go/quick", "opencode-go/muse-free", "anthropic/big"]);
	expect(keys.slice(3).sort()).toEqual(["opencode-go/unrated", "opencode-go/weak"]);
	const manual = { ...DEFAULT_CONFIG, classifierModels: ["opencode-go/unrated", "missing/model"] };
	expect(rankJudges(scanAvailableModels(MODELS, manual, {}), manual)[0]!.key).toBe("opencode-go/unrated");
});

test("a failed judge cools down at once and backs off; success and measured speed re-rank it", () => {
	const store: TelemetryStore = {};
	const t0 = Date.now();
	recordJudgeTelemetry(store, "opencode-go/quick", { ms: 4500, ok: false }, t0);
	expect(store["opencode-go/quick"]!.judgeBlockedUntil).toBe(t0 + 600_000);
	let keys = rankJudges(scanAvailableModels(MODELS, DEFAULT_CONFIG, store), DEFAULT_CONFIG).map((m) => m.key);
	expect(keys).not.toContain("opencode-go/quick");
	recordJudgeTelemetry(store, "opencode-go/quick", { ms: 4500, ok: false }, t0);
	expect(store["opencode-go/quick"]!.judgeBlockedUntil).toBe(t0 + 1_200_000);
	for (const ms of [6000, 6000]) recordJudgeTelemetry(store, "opencode-go/quick", { ms, ok: true }, t0);
	expect(store["opencode-go/quick"]).toMatchObject({ judgeFails: 0, judgeSamples: 2, judgeMs: 6000, judgeBlockedUntil: undefined });
	keys = rankJudges(scanAvailableModels(MODELS, DEFAULT_CONFIG, store), DEFAULT_CONFIG).map((m) => m.key);
	expect(keys.indexOf("opencode-go/quick")).toBeGreaterThan(keys.indexOf("anthropic/big"));
	recordTurnTelemetry(store, "opencode-go/quick", { tps: 80, ttftMs: 700 });
	expect(store["opencode-go/quick"]).toMatchObject({ judgeMs: 6000, judgeSamples: 2, emaTtftMs: 700 });
});
