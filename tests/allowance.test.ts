import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { allowancePriceFactor, allowanceQuotaWeight, parseGoModels } from "../src/allowance.ts";
import { scanAvailableModels } from "../src/catalog.ts";
import { DEFAULT_CONFIG } from "../src/storage.ts";
import type { GoAllowanceTable, QuotaSnapshot } from "../src/types.ts";

const PEAK = {
	when: {
		utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
		any: [
			{ all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
			{ all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
		],
	},
	factor: 2,
};

function listing(): string {
	const chat = (id: string, input: number, cacheRead: number, output: number, go: number, extra = {}) => ({
		id,
		type: "chat",
		cost: { text: { input: { price: input, cache: { read: cacheRead } }, output: { price: output } }, ...extra },
		go: { monthly_usage: { go, "go-plus": go * 2 } },
	});
	return JSON.stringify({
		data: [
			chat("deepseek-v4.1-flash", 0.15, 0.003, 0.6, 100, { multipliers: [PEAK] }),
			chat("glm-5.3", 1.4, 0.26, 4.4, 200),
			chat("kimi-k3", 3, 0.3, 15, 15),
			{ id: "muse-ember-1.1-free", type: "chat", cost: { text: { input: { price: 0 }, output: { price: 0 } } }, go: { monthly_usage: null } },
			{ id: "text-embedding-3-small", type: "embedding", cost: { text: { input: { price: 0.02 }, output: { price: 0 } } } },
		],
	});
}

// Monday 02:00 UTC is inside the first peak window; Saturday 02:00 and Monday 05:00 are not.
const MON_PEAK = Date.UTC(2026, 11, 14, 2, 0);
const MON_GAP = Date.UTC(2026, 11, 14, 5, 0);
const MON_PEAK_2 = Date.UTC(2026, 11, 14, 9, 59);
const MON_PEAK_END = Date.UTC(2026, 11, 14, 10, 0);
const SAT_PEAK_HOUR = Date.UTC(2026, 11, 19, 2, 0);

describe("OpenCode Go allowance", () => {
	const table = parseGoModels(listing())!;

	test("keeps only paid chat models with a plan allowance", () => {
		expect(Object.keys(table.models).sort()).toEqual(["deepseek-v4.1-flash", "glm-5.3", "kimi-k3"]);
	});

	test("peak multiplier applies only inside weekday UTC windows", () => {
		const flash = table.models["deepseek-v4.1-flash"]!;
		expect(allowancePriceFactor(flash, MON_PEAK)).toBe(2);
		expect(allowancePriceFactor(flash, MON_PEAK_2)).toBe(2);
		expect(allowancePriceFactor(flash, MON_GAP)).toBe(1);
		expect(allowancePriceFactor(flash, MON_PEAK_END)).toBe(1);
		expect(allowancePriceFactor(flash, SAT_PEAK_HOUR)).toBe(1);
		expect(allowancePriceFactor(table.models["glm-5.3"]!, MON_PEAK)).toBe(1);
	});

	test("cheaper allowance per turn means lower quota weight, and peak raises it", () => {
		const w = (id: string, now: number) => allowanceQuotaWeight(table.models[id]!, "go", now)!;
		expect(w("deepseek-v4.1-flash", MON_GAP)).toBeLessThan(w("glm-5.3", MON_GAP));
		expect(w("glm-5.3", MON_GAP)).toBeLessThan(w("kimi-k3", MON_GAP));
		expect(w("deepseek-v4.1-flash", MON_PEAK)).toBeGreaterThan(w("deepseek-v4.1-flash", MON_GAP));
	});

	test("a larger plan allowance lowers the weight", () => {
		const kimi = table.models["kimi-k3"]!;
		expect(allowanceQuotaWeight(kimi, "go-plus", MON_GAP)!).toBeLessThan(allowanceQuotaWeight(kimi, "go", MON_GAP)!);
		expect(allowanceQuotaWeight(kimi, "go-teams", MON_GAP)).toBeUndefined();
	});

	test("rejects non-listing payloads", () => {
		expect(parseGoModels("not json")).toBeUndefined();
		expect(parseGoModels(JSON.stringify({ data: [] }))).toBeUndefined();
	});

	describe("catalog integration", () => {
		const model = (id: string, input: number, output: number) =>
			({
				id, name: id, api: "openai-completions", provider: "opencode-go", baseUrl: "http://x",
				reasoning: true, input: ["text"], cost: { input, output, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000, maxTokens: 16_384,
			}) as unknown as Model<Api>;
		const models = [model("deepseek-v4.1-flash", 0.15, 0.6), model("kimi-k3", 3, 15)];
		const snapshot = (allowances: GoAllowanceTable): QuotaSnapshot => ({ updatedAt: 0, providers: {}, allowances });

		test("allowance replaces the name-based quotaWeight; manual override wins", () => {
			const scan = (config = DEFAULT_CONFIG) => scanAvailableModels(models, config, {}, snapshot(table), MON_GAP);
			const [flash, kimi] = scan();
			expect(flash!.profile.quotaWeight).toBe(allowanceQuotaWeight(table.models["deepseek-v4.1-flash"]!, "go", MON_GAP)!);
			expect(kimi!.profile.quotaWeight).toBe(allowanceQuotaWeight(table.models["kimi-k3"]!, "go", MON_GAP)!);

			const pinned = scan({ ...DEFAULT_CONFIG, modelOverrides: { "opencode-go/kimi-k3": { quotaWeight: 0.33 } } });
			expect(pinned[1]!.profile.quotaWeight).toBe(0.33);
		});
	});
});
