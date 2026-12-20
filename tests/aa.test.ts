import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import {
	buildAaIndex,
	fetchAaSnapshot,
	fetchAaSnapshotFromUrl,
	matchAaCapabilities,
	parseAaPage,
} from "../src/aa.ts";
import { createMirrorHandler, parseBind } from "../src/aa-mirror.ts";
import { loadRates } from "../src/rates.ts";
import { scanAvailableModels } from "../src/catalog.ts";
import { DEFAULT_CONFIG } from "../src/storage.ts";
import type { AaSnapshot } from "../src/types.ts";

const page1 = {
	data: [
		{
			slug: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			evaluations: {
				artificial_analysis_intelligence_index: 55,
				artificial_analysis_coding_index: 62,
				artificial_analysis_agentic_index: null,
				artificial_analysis_legal_index: 58,
			},
		},
		{ slug: "no-scores", name: "No Scores", evaluations: { artificial_analysis_coding_index: null } },
	],
	pagination: { page: 1, page_size: 2, total_pages: 2 },
};
const page2Bare = [
	{
		slug: "glm-5-3",
		name: "GLM 5.3",
		evaluations: { artificial_analysis_intelligence_index: 32, artificial_analysis_engineering_index: 38 },
	},
];
const page2 = { data: page2Bare, pagination: { page: 2, page_size: 2, total_pages: 2 } };

describe("AA snapshot fetch and matching", () => {
	test("parses both payload shapes, maps fields, and drops score-less entries", () => {
		expect(parseAaPage(page1)).toEqual([
			{
				slug: "claude-opus-5-5",
				name: "Claude Opus 5.5",
				capabilities: { general: 55, coding: 62, legal: 58 },
			},
		]);
		expect(parseAaPage(page2Bare).map((e) => e.slug)).toEqual(["glm-5-3"]);
		expect(parseAaPage(page2).map((e) => e.slug)).toEqual(["glm-5-3"]);
		expect(parseAaPage("nonsense")).toEqual([]);
	});

	test("fetchAaSnapshot paginates, sends the key header, and keys by slug", async () => {
		const seen: { url: string; key?: string }[] = [];
		const fakeFetch = async (url: string, init?: { headers?: Record<string, string> }) => {
			seen.push({ url, key: init?.headers?.["x-api-key"] });
			return {
				ok: true,
				status: 200,
				json: async () => (url.includes("page=2") ? page2 : page1),
			};
		};
		const snapshot = await fetchAaSnapshot("test-key", fakeFetch as never, 1234);
		expect(seen.map((s) => s.key)).toEqual(["test-key", "test-key"]);
		expect(snapshot.fetchedAt).toBe(1234);
		expect(Object.keys(snapshot.models).sort()).toEqual(["claude-opus-5-5", "glm-5-3"]);
		expect(snapshot.models["glm-5-3"]!.capabilities).toEqual({ general: 32, engineering: 38 });
	});

	test("free API plus split public frames: join by variant ID, preserve official values and skip incomplete cohorts", async () => {
		const rows = Array.from({ length: 21 }, (_, i) => ({
			id: `variant-${i}`, release: { slug: "shared" }, intelligenceIndex: 20 + i,
			scores: {
				"terminalbench-4-1": 20 - i, "frontiercode-2-0": 20 - i,
				"automationbench-aa": 20 - i, "aa-briefcase": 1800 - i * 20,
				"terminal-bench-science": i, "critpt-v2-hard": i, "hle-diamond": i || null,
			},
		}));
		const frame = `a7:${JSON.stringify(["$", { initialModels: rows }])}\n`;
		const html = [frame.slice(0, 70), frame.slice(70)].map(part =>
			`<script>self.__next_f.push([1,${JSON.stringify(part)}])</script>`).join("");
		const data = [
			{ id: "variant-0", slug: "shared-low", evaluations: { artificial_analysis_intelligence_index: 20 } },
			{ id: "variant-20", slug: "shared", evaluations: { artificial_analysis_intelligence_index: 40, artificial_analysis_coding_index: 61 } },
			{ id: "unrelated", slug: "shared-medium", evaluations: { artificial_analysis_intelligence_index: 32 } },
		];
		const snapshot = await fetchAaSnapshot("private", async (url, options) => {
			if (url.includes("/leaderboards/")) {
				expect(options?.headers).toBeUndefined();
				return new Response(html);
			}
			if (!url.includes("/free?")) return new Response(null, { status: 403 });
			return Response.json({ data });
		});
		expect(snapshot.models["shared-low"]?.capabilities).toEqual({ general: 20, coding: 40, agentic: 40 });
		expect(snapshot.models.shared?.capabilities).toEqual({ general: 40, coding: 61, agentic: 20, science: 40 });
		expect(snapshot.models.shared?.derived).toEqual(["agentic", "science"]);
		expect(snapshot.models["shared-medium"]?.capabilities).toEqual({ general: 32 });
		expect(snapshot.webMatches).toBe(2);
	});

	test("a changed public page still leaves API scores usable", async () => {
		const snapshot = await fetchAaSnapshot("test", async url => url.includes("/leaderboards/")
			? new Response("<html>changed</html>")
			: Response.json({ data: [{ ...page1.data[0], id: "variant" }] }));
		expect(snapshot.models["claude-opus-5-5"]?.capabilities.coding).toBe(62);
		expect(snapshot.webMatches).toBe(0);
	});

	test("fetchAaSnapshot surfaces HTTP status without leaking the key", async () => {
		const fakeFetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
		await expect(fetchAaSnapshot("secret-key", fakeFetch as never)).rejects.toThrowError("AA API HTTP 401");
	});

	test("matching is exact after normalization, with date-suffix stripping; codenames never match", () => {
		const snapshot: AaSnapshot = {
			fetchedAt: 1,
			models: {
				"claude-opus-5-5": { name: "Claude Opus 5.5", capabilities: { general: 55 } },
				"claude-haiku-4-5": { capabilities: { general: 40 } },
			},
		};
		const index = buildAaIndex(snapshot);
		expect(matchAaCapabilities(index, "claude-opus-5-5")?.capabilities.general).toBe(55);
		expect(matchAaCapabilities(index, "claude.opus.5.5")?.capabilities.general).toBe(55);
		expect(matchAaCapabilities(index, "whatever", "Claude Opus 5.5")?.capabilities.general).toBe(55);
		expect(matchAaCapabilities(index, "claude-haiku-4-5-20251001")?.capabilities.general).toBe(40);
		expect(matchAaCapabilities(index, "gemini-4-neon")).toBeUndefined();
	});

	test("catalog attaches AA snapshot capabilities, but manual overrides win", () => {
		const model = {
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			api: "openai-completions",
			provider: "opencode-go",
			baseUrl: "http://127.0.0.1:4000",
			reasoning: true,
			input: ["text"],
			cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 16_384,
			int: 59.1,
		} as unknown as Model<Api>;
		const snapshot: AaSnapshot = {
			fetchedAt: 1,
			models: { "claude-opus-5-5": { capabilities: { general: 55, coding: 62 } } },
		};
		const fromAa = scanAvailableModels([model], DEFAULT_CONFIG, {}, undefined, Date.now(), snapshot);
		expect(fromAa[0]!.capabilities).toEqual({ general: 55, coding: 62 });
		const manual = {
			...DEFAULT_CONFIG,
			modelOverrides: { "opencode-go/claude-opus-5-5": { capabilities: { general: 1 } } },
		};
		const fromManual = scanAvailableModels([model], manual, {}, undefined, Date.now(), snapshot);
		expect(fromManual[0]!.capabilities).toEqual({ general: 1 });
		const bare = scanAvailableModels([model], DEFAULT_CONFIG, {});
		expect(bare[0]!.capabilities).toBeUndefined();
	});

	test("fetchAaSnapshotFromUrl validates and imports a shared snapshot without credentials", async () => {
		const seen: Array<{ url: string; headers?: Record<string, string> }> = [];
		const fakeFetch = async (url: string, init?: { headers?: Record<string, string> }) => {
			seen.push({ url, headers: init?.headers });
			return {
				ok: true,
				status: 200,
				json: async () => ({
					fetchedAt: 999,
					webMatches: 1,
					models: {
						"claude-opus-5-5": {
							id: "v-1",
							name: "Claude Opus 5.5",
							capabilities: { general: 55, coding: 62, science: 58, ignored: 99, bad: -1 },
							derived: ["science", "not-a-key"],
						},
						"empty-model": { capabilities: {} },
					},
				}),
			};
		};
		const snap = await fetchAaSnapshotFromUrl("http://100.64.0.10:4001/smart-router-aa.json", fakeFetch as never, 5678);
		expect(seen).toEqual([{ url: "http://100.64.0.10:4001/smart-router-aa.json", headers: undefined }]);
		expect(snap.fetchedAt).toBe(5678);
		expect(snap.webMatches).toBe(1);
		expect(Object.keys(snap.models)).toEqual(["claude-opus-5-5"]);
		expect(snap.models["claude-opus-5-5"]).toEqual({
			id: "v-1",
			name: "Claude Opus 5.5",
			capabilities: { general: 55, coding: 62, science: 58 },
			derived: ["science"],
		});
		await expect(fetchAaSnapshotFromUrl("http://bad/snap.json", (async () => ({ ok: false, status: 503, json: async () => ({}) })) as never))
			.rejects.toThrow("AA snapshot HTTP 503");
		await expect(fetchAaSnapshotFromUrl("http://bad/snap.json", (async () => ({ ok: true, status: 200, json: async () => ({ models: {} }) })) as never))
			.rejects.toThrow("AA snapshot contained no valid models");
	});

	test("quota sharing is opt-in and imports only supported aggregate rates", async () => {
		const url = "http://mirror/smart-router-rates.json";
		const getSnapshot = () => ({ fetchedAt: 0, models: {} });
		expect((await createMirrorHandler({ getSnapshot })(new Request(url))).status).toBe(404);
		const short = { fractionPerUsd: 0.07, samples: 4 };
		const handler = createMirrorHandler({
			getSnapshot,
			getRates: async () => ({ fetchedAt: Date.now(), source: "local", models: {
				"provider/model": { short, weekly: { samples: 1, fractionPerUsd: -1 } },
			} }),
		});
		const result = await loadRates(url, (async (u: string) => handler(new Request(u))) as never);
		expect(result.models).toEqual({ "provider/model": { short } });
		expect((await handler(new Request(url, { method: "POST" }))).status).toBe(405);
		await expect(loadRates(url, (async () => Response.json({ fetchedAt: 0, models: {} })) as never))
			.rejects.toThrow("stale");
	});

	test("aa-mirror handler serves snapshot + health, enforces GET/HEAD, and round-trips into fetchAaSnapshotFromUrl", async () => {
		expect(parseBind("100.64.0.10:4001")).toEqual({ hostname: "100.64.0.10", port: 4001 });
		expect(parseBind("[::1]:4001")).toEqual({ hostname: "::1", port: 4001 });
		expect(() => parseBind("bad")).toThrow();

		let snap: AaSnapshot = { fetchedAt: 0, models: {} };
		const handler = createMirrorHandler({ getSnapshot: () => snap });

		expect((await handler(new Request("http://mirror/smart-router-aa.json", { method: "POST" }))).status).toBe(405);
		expect((await handler(new Request("http://mirror/other"))).status).toBe(404);
		expect((await handler(new Request("http://mirror/smart-router-aa.json"))).status).toBe(503);

		snap = {
			fetchedAt: 1000,
			webMatches: 1,
			models: {
				"claude-opus-5-5": {
					id: "v-1",
					name: "Claude Opus 5.5",
					capabilities: { general: 55, coding: 62 },
					derived: ["coding"],
				},
			},
		};
		const health = await handler(new Request("http://mirror/health"));
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ ok: true, models: 1, webMatches: 1, fetchedAt: 1000 });

		const imported = await fetchAaSnapshotFromUrl(
			"http://mirror/smart-router-aa.json",
			(async (url: string) => handler(new Request(url))) as never,
			2000,
		);
		expect(imported.fetchedAt).toBe(2000);
		expect(imported.webMatches).toBe(1);
		expect(imported.models["claude-opus-5-5"]!.capabilities).toEqual({ general: 55, coding: 62 });
	});
});
