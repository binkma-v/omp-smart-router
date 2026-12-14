// Run only through tests/index.test.ts, which starts this file with HOME set to a throwaway
// directory so the extension's config, telemetry, quota and decision files stay out of ~/.omp.
import { describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const home = os.homedir();
if (!path.basename(home).startsWith("router-home-")) throw new Error(`refusing to run with HOME=${home}`);

// A stand-in auth-gateway, so quota refresh never shells out to the real omp.
const gateway = Bun.serve({
	port: 0,
	fetch: (req) => new URL(req.url).pathname === "/v1/models"
		? Response.json({ data: [{ id: "opencode-go/muse-ember-1.1-free" }, { id: "anthropic/claude-opus-5-5" }] })
		: Response.json({ reports: [] }),
});
fs.mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
fs.writeFileSync(path.join(home, ".omp", "agent", "models.yml"),
	`providers:\n  gateway:\n    baseUrl: http://127.0.0.1:${gateway.port}\n    transport: pi-native\n    apiKey: test\n`);

let judgeReply = "";
mock.module("@oh-my-pi/pi-ai", () => ({
	completeSimple: async () => ({ content: [{ type: "text", text: judgeReply }] }),
}));

function model(provider: string, id: string, int: number, free = false) {
	return {
		provider, id, int, name: id, reasoning: true, api: "openai-completions", input: ["text"],
		thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh", "max"] },
		cost: { input: free ? 0 : 4, output: free ? 0 : 20, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000, maxTokens: 16_384,
	};
}

describe("extension wiring", () => {
	test("logs routes, outcomes and a manual model change", async () => {
		const { default: smartRouter } = await import("../../src/index.ts");
		const muse = model("opencode-go", "muse-ember-1.1-free", 40.8, true);
		const opus = model("anthropic", "claude-opus-5-5", 59.1);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
		let thinking = "medium";
		const ctx = {
			mode: "interactive", hasUI: true, model: opus as unknown,
			ui: { setStatus() {}, notify() {} },
			sessionManager: { getSessionId: () => "s1", getBranch: () => [], getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => [muse, opus], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 2_000 }),
		};
		const pi = {
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => handlers.set(name, fn),
			registerCommand() {},
			setModel: async (next: unknown) => { ctx.model = next; return true; },
			setThinkingLevel: (level: string) => { thinking = level; },
			getThinkingLevel: () => thinking,
		};
		smartRouter(pi as never);
		const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);

		await fire("session_start");
		judgeReply = '{"d":1,"k":"code","phase":"execution","out":"s","follow":false,"goal":"rename a heading","reasoning":0.1,"novelty":0,"complexity":0.1,"uncertainty":0,"execution":0.9,"confidence":0.9}';
		await fire("before_agent_start", { reason: "prompt", prompt: "把标题里的 CUDA 改成大写" });
		expect(ctx.model).toBe(muse);
		await fire("turn_end", { message: { role: "assistant", stopReason: "stop", content: [], usage: { output: 0 } }, toolResults: [] });
		await fire("agent_end");

		// The user switches to Opus by hand; the next prompt records that before re-routing.
		ctx.model = opus;
		thinking = "high";
		judgeReply = '{"d":5,"k":"research","phase":"design","out":"l","follow":false,"goal":"derive recovery invariants","reasoning":0.95,"novelty":0.9,"complexity":0.9,"uncertainty":0.8,"execution":0.1,"confidence":0.9}';
		await fire("before_agent_start", { reason: "prompt", prompt: "推导状态迁移中断后的恢复不变量" });

		const file = path.join(home, ".omp", "agent", "smart-router-decisions.jsonl");
		const records = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(records.map((r) => r.t)).toEqual(["route", "outcome", "override", "route"]);
		expect(records[0]).toMatchObject({
			session: "s1", applied: true, switched: true,
			prompt: { excerpt: "把标题里的 CUDA 改成大写" },
			cls: { d: 1, source: "llm", goal: "rename a heading" },
			before: { model: "anthropic/claude-opus-5-5", effort: "medium" },
			chosen: { model: "opencode-go/muse-ember-1.1-free", effort: "max", billing: "free" },
		});
		expect(records[1]).toMatchObject({ model: "opencode-go/muse-ember-1.1-free", d: 1, stop: "stop", toolTurns: 0 });
		expect(records[2]).toMatchObject({
			from: { model: "opencode-go/muse-ember-1.1-free", effort: "max" },
			to: { model: "anthropic/claude-opus-5-5", effort: "high" }, direction: 1,
		});
		expect(records[3]).toMatchObject({ cls: { d: 5 }, chosen: { model: "anthropic/claude-opus-5-5", billing: "subscription" } });
		gateway.stop(true);
	});
});
