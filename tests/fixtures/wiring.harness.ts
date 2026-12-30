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
		? Response.json({
			data: [
				{ id: "opencode-go/muse-ember-1.1-free" },
				{ id: "anthropic/claude-opus-5-5" },
				{ id: "antigravity-cli/gemini-4-neon" },
				{ id: "antigravity-cli/gemini-4-hydrogen" },
			],
		})
		: Response.json({ reports: [] }),
});
fs.mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
fs.writeFileSync(path.join(home, ".omp", "agent", "models.yml"),
	`providers:\n  gateway:\n    baseUrl: http://127.0.0.1:${gateway.port}\n    transport: pi-native\n    apiKey: test\n`);

let judgeReply = "";
let judgeCalls = 0;
mock.module("@oh-my-pi/pi-ai", () => ({
	// pi-ai only resolves inside omp; this stands in for its overflow detection.
	isContextOverflow: (message: { errorMessage?: string }) =>
		/prompt is too long|context_length_exceeded/.test(message.errorMessage ?? ""),
	completeSimple: async () => {
		judgeCalls++;
		return { content: [{ type: "text", text: judgeReply }] };
	},
}));
mock.module("@oh-my-pi/pi-coding-agent/config/registry", () => ({
	lookup: () => undefined,
}));

function model(provider: string, id: string, int: number, free = false) {
	return {
		provider, id, int, name: id, reasoning: true, api: "openai-completions", input: ["text"],
		thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh", "max"] },
		cost: { input: free ? 0 : 4, output: free ? 0 : 20, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000, maxTokens: 16_384,
	};
}

const saved: unknown[] = [];

describe("extension wiring", () => {
	test("logs routes, outcomes and a manual model change", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const muse = model("opencode-go", "muse-ember-1.1-free", 40.8, true);
		const opus = model("anthropic", "claude-opus-5-5", 59.1);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
		let thinking = "medium";
		const ctx = {
			mode: "interactive", agent: { kind: "main" }, hasUI: true, model: opus as unknown,
			ui: { setStatus() {}, notify() {} },
			sessionManager: { getSessionId: () => "s1", getBranch: () => [], getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => [muse, opus], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 2_000 }),
		};
		const pi = {
			pi: { settings: {} },
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => handlers.set(name, fn),
			registerCommand() {},
			appendEntry: (type: string, data: unknown) => saved.push({ type: "custom", customType: type, data }),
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

		// The next prompt must not undo a manual choice, even for a trivial task.
		ctx.model = opus;
		thinking = "high";
		judgeReply = '{"d":5,"k":"research","phase":"design","out":"l","follow":false,"goal":"derive recovery invariants","reasoning":0.95,"novelty":0.9,"complexity":0.9,"uncertainty":0.8,"execution":0.1,"confidence":0.9}';
		await fire("before_agent_start", { reason: "prompt", prompt: "推导状态迁移中断后的恢复不变量" });

		const file = path.join(home, ".omp", "agent", "smart-router-decisions.jsonl");
		const records = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(records.map((r) => r.t)).toEqual(["route", "outcome", "override"]);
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
		expect(ctx.model).toBe(opus);
		expect(thinking).toBe("high");
	});

	test("classifies once per prompt, routes easy-turn subagents cheaply, and measures first-token latency", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const muse = model("opencode-go", "muse-ember-1.1-free", 40.8, true);
		const opus = model("anthropic", "claude-opus-5-5", 59.1);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		let thinking = "high";
		const ctx = {
			mode: "interactive", agent: { kind: "main" }, hasUI: true, model: opus as unknown,
			ui: { setStatus() {}, notify() {} },
			sessionManager: { getSessionId: () => "s2", getBranch: () => [], getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => [muse, opus], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 2_000 }),
		};
		smartRouter({
			pi: { settings: {} },
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
			registerCommand() {},
			appendEntry: (type: string, data: unknown) => saved.push({ type: "custom", customType: type, data }),
			setModel: async (next: unknown) => { ctx.model = next; return true; },
			setThinkingLevel: (level: string) => { thinking = level; },
			getThinkingLevel: () => thinking,
		} as never);
		const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);
		const easy = '{"d":1,"k":"qa","phase":"analysis","out":"s","follow":false,"goal":"explain a protocol","reasoning":0.1,"novelty":0,"complexity":0,"uncertainty":0,"execution":0.5,"confidence":0.9}';

		await fire("session_start");
		judgeReply = easy;
		const calls = judgeCalls;
		await fire("before_agent_start", { reason: "prompt", prompt: "SMTP 是啥" });
		expect(ctx.model).toBe(muse);
		// OMP re-runs the hook after our model switch: no second judge call, no second route.
		await fire("before_agent_start", { reason: "prompt", prompt: "SMTP 是啥" });
		expect(judgeCalls).toBe(calls + 1);

		expect(await fire("before_subagent_spawn", { agent: "task", modelRole: "task", patterns: [] }))
			.toMatchObject({ model: ["opencode-go/muse-ember-1.1-free:max", "anthropic/claude-opus-5-5:low"] });
		expect(await fire("before_subagent_spawn", { agent: "explore", modelRole: "smol", patterns: ["anthropic/*"] }))
			.toMatchObject({ model: ["anthropic/*", "opencode-go/muse-ember-1.1-free:max"] });

		await fire("turn_start");
		await Bun.sleep(80);
		await fire("message_update");
		await Bun.sleep(350);
		await fire("turn_end", { message: { role: "assistant", stopReason: "stop", content: [], usage: { output: 120 } }, toolResults: [] });
		await fire("agent_end");
		const telemetry = JSON.parse(fs.readFileSync(path.join(home, ".omp", "agent", "smart-router-telemetry.json"), "utf8"));
		const museStats = telemetry["opencode-go/muse-ember-1.1-free"];
		expect(museStats.emaTtftMs).toBeGreaterThanOrEqual(80);
		expect(museStats.emaTtftMs).toBeLessThan(400);
		expect(museStats.judgeSamples).toBeGreaterThanOrEqual(1);

		// The same text after its turn started is a new prompt.
		await fire("before_agent_start", { reason: "prompt", prompt: "SMTP 是啥" });
		expect(judgeCalls).toBe(calls + 2);

		judgeReply = '{"d":5,"k":"research","phase":"design","out":"l","follow":false,"goal":"derive invariants","reasoning":0.95,"novelty":0.9,"complexity":0.9,"uncertainty":0.8,"execution":0.1,"confidence":0.9}';
		await fire("turn_start");
		await fire("before_agent_start", { reason: "prompt", prompt: "推导状态迁移中断后的恢复不变量" });
		expect(ctx.model).toBe(opus);
		expect(await fire("before_subagent_spawn", { agent: "task", modelRole: "task", patterns: [] }))
			.toMatchObject({ model: ["anthropic/claude-opus-5-5", "opencode-go/muse-ember-1.1-free:max"] });

		// OMP delivers queued and steering inputs through before_agent_start
		// without ending the active task or publishing a completed branch entry.
		const effort = thinking;
		const followUps = ["只改第二节", "还有，别动实验数据"];
		for (const prompt of followUps) {
			judgeReply = '{"d":1,"k":"code","dom":"code","phase":"execution","follow":false}';
			await fire("turn_start");
			await fire("before_agent_start", { reason: "prompt", prompt });
			expect(ctx.model).toBe(opus);
			expect(thinking).toBe(effort);
		}

		const file = path.join(home, ".omp", "agent", "smart-router-decisions.jsonl");
		const records = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((r) => r.session === "s2");
		const routes = records.filter((r) => r.t === "route");
		expect(routes.slice(0, 3).map(r => r.prompt.excerpt)).toEqual(["SMTP 是啥", "SMTP 是啥", "推导状态迁移中断后的恢复不变量"]);
		expect(routes.slice(3).map(r => [r.prompt.excerpt, r.cls.d, r.cls.domain, r.switched])).toEqual(
			followUps.map(prompt => [prompt, 5, "research", false]),
		);
		expect(records.filter((r) => r.t === "subagent").map((r) => r.to.model)).toEqual([
			"opencode-go/muse-ember-1.1-free", "anthropic/*", "anthropic/claude-opus-5-5",
		]);
	});

	test("a broken config pauses routing, is never overwritten, and resumes once fixed", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const muse = model("opencode-go", "muse-ember-1.1-free", 40.8, true);
		const opus = model("anthropic", "claude-opus-5-5", 59.1);
		const file = path.join(home, ".omp", "agent", "smart-router.json");
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		let command!: (args: string, ctx: unknown) => Promise<void>;
		const statuses: string[] = [];
		const notices: string[] = [];
		const ctx = {
			mode: "interactive", agent: { kind: "main" }, hasUI: true, model: opus as unknown,
			ui: { setStatus: (_key: string, text: string) => statuses.push(text), notify: (text: string) => notices.push(text) },
			sessionManager: { getSessionId: () => "s-config", getBranch: () => [], getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => [muse, opus], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 2_000 }),
		};
		const broken = '{"allowedProviders":["anthropic"],}';
		fs.writeFileSync(file, broken);
		try {
			smartRouter({
				pi: { settings: {} },
				on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
				registerCommand: (_name: string, spec: { handler: typeof command }) => { command = spec.handler; },
				appendEntry() {},
				setModel: async (next: unknown) => { ctx.model = next; return true; },
				setThinkingLevel() {},
				getThinkingLevel: () => "medium",
			} as never);
			const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);
			judgeReply = '{"d":1,"k":"qa","phase":"analysis","out":"s","follow":false,"reasoning":0.1,"novelty":0,"complexity":0,"uncertainty":0,"execution":0.5,"confidence":0.9}';
			const calls = judgeCalls;

			await fire("session_start");
			await fire("before_agent_start", { reason: "prompt", prompt: "SMTP 是啥" });
			expect(await fire("before_subagent_spawn", { agent: "task", modelRole: "task", patterns: [] })).toBeUndefined();
			expect(ctx.model).toBe(opus);
			expect(judgeCalls).toBe(calls);
			expect(statuses.at(-1)).toBe("router: off · config error");
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("Smart router is paused");

			for (const content of [broken, "[]", "null", ""]) {
				fs.writeFileSync(file, content);
				for (const args of ["off", "on"]) await command(args, ctx);
				expect(fs.readFileSync(file, "utf8")).toBe(content);
			}
			expect(notices.join("\n")).not.toContain("enabled");

			fs.writeFileSync(file, "{}");
			await fire("before_agent_start", { reason: "prompt", prompt: "SMTP 是啥" });
			expect(ctx.model).toBe(muse);

			// A missing file is not an error: commands still create it.
			fs.rmSync(file);
			await command("off", ctx);
			expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ enabled: false });
		} finally {
			fs.rmSync(file, { force: true });
		}
	});

	test("only an unavailable model is quarantined for a day; a bad or oversized request is not", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const ctx = {
			mode: "interactive", agent: { kind: "main" }, hasUI: false, model: undefined,
			ui: { setStatus() {}, notify() {} },
			sessionManager: { getSessionId: () => "s-errors", getBranch: () => [], getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => [], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 2_000 }),
		};
		smartRouter({
			pi: { settings: {} },
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
			registerCommand() {}, appendEntry() {}, setThinkingLevel() {},
			setModel: async () => true,
			getThinkingLevel: () => "medium",
		} as never);
		const file = path.join(home, ".omp", "agent", "smart-router-telemetry.json");
		const hoursBlocked = async (id: string, errorStatus: number | undefined, errorMessage: string) => {
			await handlers.get("turn_end")!({
				message: { role: "assistant", provider: "errors", model: id, stopReason: "error", errorStatus, errorMessage, content: [] },
				toolResults: [],
			}, ctx);
			const until = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8"))[`errors/${id}`]?.blockedUntil : undefined;
			return until === undefined ? 0 : (until - Date.now()) / 3_600_000;
		};

		const cases: [string, number | undefined, string, number][] = [
			["overflow", 400, '{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}', 0],
			["overflow-code", 400, "This model's maximum context length is 128000 tokens. (context_length_exceeded)", 0],
			["bad-request", 400, '{"type":"invalid_request_error","message":"tools.3.input_schema: invalid"}', 1 / 6],
			["bad-param", 400, "Unsupported parameter: temperature", 1 / 6],
			["missing", 404, "not found", 24],
			["forbidden", 403, "forbidden", 24],
			["unsupported", 400, "The model `x` is not supported with this account.", 24],
			["privacy", 400, "Provider trains on request data; blocked by your privacy settings", 24],
			["server", 500, "internal error", 0],
		];
		for (const [id, status, message, hours] of cases) {
			expect([id, Math.round((await hoursBlocked(id, status, message)) * 100) / 100])
				.toEqual([id, Math.round(hours * 100) / 100]);
		}
	});

	test("session scenes are automatic by default, sticky, and independent of model overrides", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const muse = model("opencode-go", "muse-ember-1.1-free", 40.8, true);
		const opus = model("anthropic", "claude-opus-5-5", 59.1);
		let session = "scenes";
		const entries: { type: string; customType?: string; data?: unknown; role?: string; model?: string }[] = [];
		const notices: string[] = [];
		const statuses: string[] = [];
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const ctx = {
			agent: { kind: "main" }, hasUI: true, model: opus,
			ui: { setStatus(_key: string, text?: string) { if (text) statuses.push(text); }, notify(text: string) { notices.push(text); } },
			sessionManager: { getSessionId: () => session, getBranch: () => entries, getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => [muse, opus], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 2_000 }),
		};
		let command!: (args: string, ctx: unknown) => Promise<void>;
		let thinking = "medium";
		smartRouter({
			pi: { settings: {} },
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
			registerCommand: (_: string, { handler }: { handler: typeof command }) => { command = handler; },
			appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
			getThinkingLevel: () => thinking,
			setThinkingLevel: (level: string) => { thinking = level; },
			setModel: async (next: typeof opus) => { ctx.model = next; return true; },
		} as never);
		const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);
		const status = async () => { await command("scene", ctx); return notices.at(-1); };
		const prompt = async (dom: string, d: number) => {
			judgeReply = JSON.stringify({ dom, d, k: dom === "code" ? "code" : "research", out: "m" });
			await fire("before_agent_start", { reason: "prompt", prompt: `work on ${dom} at d${d}` });
			await fire("turn_start");
			await fire("agent_end");
		};
		await fire("session_start");
		expect(await status()).toContain("auto/general · model: auto");
		await prompt("writing", 5);
		await prompt("code", 2);
		expect(await status()).toContain("auto/writing");
		expect(ctx.model).toBe(opus);
		await prompt("code", 2);
		expect(await status()).toContain("auto/code");
		expect(ctx.model).toBe(muse);
		await command("scene science", ctx);
		await fire("session_tree");
		expect(await status()).toContain("manual/science");
		await prompt("writing", 5);
		expect(ctx.model).toBe(opus);
		expect(await status()).toContain("manual/science · model: auto");
		await command("scene auto", ctx);
		await command("dryrun pretend to switch", ctx);
		expect(await status()).toContain("auto/general");
		await prompt("agentic", 2);
		expect(await status()).toContain("auto/agentic · model: auto");
		expect(ctx.model).toBe(muse);
		thinking = "high";
		expect(await status()).toContain("model: auto");
		ctx.model = opus;
		entries.push({ type: "model_change", role: "fallback", model: "anthropic/claude-opus-5-5" });
		expect(await status()).toContain("model: auto");
		ctx.model = muse;
		entries.push({ type: "model_change", role: "default", model: "opencode-go/muse-ember-1.1-free" });
		const calls = judgeCalls;
		await fire("input");
		await prompt("code", 5);
		expect(judgeCalls).toBe(calls);
		expect(ctx.model).toBe(muse);
		expect(await status()).toContain("model: off");
		expect(await fire("before_subagent_spawn", { patterns: [] })).toBeUndefined();
		session = "other";
		await fire("session_switch");
		expect(await status()).toContain("auto/general · model: auto");
		session = "scenes";
		await fire("session_switch");
		expect(await status()).toContain("model: off");
		await command("on", ctx);
		await prompt("code", 5);
		expect(ctx.model).toBe(opus);
		await command("off", ctx);
		await command("scene writing", ctx);
		expect(await status()).toContain("manual/writing · model: off");
		await command("on", ctx);
		expect(await status()).toContain("manual/writing · model: auto");

		// Mid-task escalation preserves difficulty and scene in the status bar instead of overwriting them.
		judgeReply = JSON.stringify({ dom: "code", d: 1, k: "code", phase: "execution", out: "s" });
		await fire("before_agent_start", { reason: "prompt", prompt: "quick edit" });
		expect(statuses.at(-1)).toContain("d1 · manual/writing/execution");
		for (let i = 0; i < 3; i++) {
			await fire("turn_start");
			await fire("turn_end", {
				message: { role: "assistant", provider: "opencode-go", model: "muse-ember-1.1-free", stopReason: "toolUse", content: [], usage: { output: 10 } },
				toolResults: [{ toolCallId: `t${i}`, isError: false }],
			});
		}
		expect(statuses.at(-1)).toMatch(/router: d3 · manual\/writing\/execution ↪ · opencode-go\/muse-ember-1\.1-free:max \(free\)/);
		for (let i = 0; i < 2; i++) {
			await fire("turn_start");
			await fire("turn_end", {
				message: { role: "assistant", provider: "opencode-go", model: "muse-ember-1.1-free", stopReason: "toolUse", content: [], usage: { output: 10 } },
				toolResults: [{ toolCallId: `e${i}`, isError: true }],
			});
		}
		expect(statuses.at(-1)).toMatch(/router: d4 · manual\/writing\/analysis ↪ · escalated \(tool_errors\) · anthropic\/claude-opus-5-5:/);
	});

	test("only clear predictions confirm or cancel a pending scene switch", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const muse = model("opencode-go", "muse-ember-1.1-free", 40.8, true);
		const opus = model("anthropic", "claude-opus-5-5", 59.1);
		let session = "";
		let entries: Record<string, unknown>[] = [];
		let notice = "";
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const ctx = {
			agent: { kind: "main" }, hasUI: true, model: opus as unknown,
			ui: { setStatus() {}, notify(text: string) { notice = text; } },
			sessionManager: { getSessionId: () => session, getBranch: () => entries, getLeafId: () => entries.at(-1)?.id },
			modelRegistry: { getAvailable: () => [muse, opus], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 2_000 }),
		};
		let command!: (args: string, ctx: unknown) => Promise<void>;
		let thinking = "medium";
		smartRouter({
			pi: { settings: {} },
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
			registerCommand: (_: string, { handler }: { handler: typeof command }) => { command = handler; },
			appendEntry() {},
			getThinkingLevel: () => thinking,
			setThinkingLevel: (level: string) => { thinking = level; },
			setModel: async (next: unknown) => { ctx.model = next; return true; },
		} as never);
		const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);

		const code = { dom: "code", d: 3, k: "code" };
		const writing = { dom: "writing", d: 3, k: "research" };
		const hardCode = { ...code, d: 5 };
		const hardWriting = { ...writing, d: 5 };
		const cases: [name: string, turns: (string | Record<string, unknown>)[], scene: string][] = [
			["two in a row", [code, writing, writing], "writing"],
			["continuation in between", [code, writing, "继续", writing], "writing"],
			["continuations are not a second vote", [code, writing, "继续", "继续"], "code"],
			["general question in between", [code, writing, { dom: "general", d: 2, k: "qa" }, writing], "writing"],
			["uncertain rating in between", [code, writing, { ...writing, uncertain: true }, writing], "writing"],
			["rating without a domain in between", [code, writing, { d: 1, k: "code", follow: true }, writing], "writing"],
			["short addition to a hard task in between", [hardCode, hardWriting, { ...code, d: 2, follow: true }, hardWriting], "writing"],
			["independent edit in the current scene", [hardCode, hardWriting, { ...code, d: 2 }, hardWriting], "code"],
			["current scene in between", [code, writing, code, writing], "code"],
		];
		for (const [name, turns, scene] of cases) {
			session = name;
			entries = [];
			await fire("session_switch");
			for (const [i, turn] of turns.entries()) {
				const prompt = typeof turn === "string" ? turn : `step ${i}`;
				judgeReply = typeof turn === "string" ? "not json" : JSON.stringify({ out: "m", ...turn });
				await fire("before_agent_start", { reason: "prompt", prompt });
				entries.push(
					{ type: "message", id: `u${i}`, message: { role: "user", content: prompt } },
					{ type: "message", id: `a${i}`, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } },
				);
				await fire("turn_start");
				await fire("agent_end");
			}
			await command("scene", ctx);
			expect([name, notice.match(/auto\/(\w+)/)?.[1]]).toEqual([name, scene]);
		}
	});

	test("antigravity context hook trims/summarizes >150KB replays, locks prefix, and recovers without 24h quarantine", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const { measureAntigravityReplayBytes } = await import("../../src/antigravity-context.ts");
		const muse = model("opencode-go", "muse-ember-1.1-free", 40.8, true);
		const opus = model("anthropic", "claude-opus-5-5", 59.1);
		const gemini = {
			...model("antigravity-cli", "gemini-4-neon", 57.5),
			api: "antigravity-acp",
		};
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const notifications: string[] = [];
		let thinking = "high";
		const ctx = {
			mode: "interactive", agent: { kind: "main" }, hasUI: true, model: gemini as unknown,
			ui: { setStatus() {}, notify(msg: string) { notifications.push(msg); } },
			sessionManager: { getSessionId: () => "s3", getBranch: () => [], getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => [muse, opus, gemini], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 60_000 }),
		};
		smartRouter({
			pi: { settings: {} },
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
			registerCommand() {},
			appendEntry: (type: string, data: unknown) => saved.push({ type: "custom", customType: type, data }),
			setModel: async (next: unknown) => { ctx.model = next; return true; },
			setThinkingLevel: (level: string) => { thinking = level; },
			getThinkingLevel: () => thinking,
		} as never);
		const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);

		await fire("session_start");

		// Build a 220KB history from Claude turns (pure dialogue so Stage 2 LLM summary triggers).
		const bigMessages: Record<string, unknown>[] = [];
		for (let i = 1; i <= 18; i++) {
			bigMessages.push({ role: "user", content: `Prompt ${i}: ${"A".repeat(4_000)}`, timestamp: 1000 + i * 10 });
			bigMessages.push({
				role: "assistant",
				provider: "anthropic",
				content: [{ type: "text", text: `Reply ${i}: ${"B".repeat(8_000)}` }],
				timestamp: 1005 + i * 10,
			});
		}
		bigMessages.push({ role: "user", content: "Final task on Gemini", timestamp: 5000 });
		expect(measureAntigravityReplayBytes(bigMessages as never)).toBeGreaterThan(200_000);

		// 1. On Claude, context hook is a no-op (100% lossless).
		ctx.model = opus;
		expect(await fire("context", { type: "context", messages: bigMessages })).toBeUndefined();

		// 2. Switching to Gemini triggers Stage 2 summarization via non-Antigravity fast model and fits <135KB.
		ctx.model = gemini;
		judgeReply = "Condensed summary: requirements 1..12 and key file paths preserved.";
		const trimmed = (await fire("context", { type: "context", messages: bigMessages })) as { messages: unknown[] } | undefined;
		expect(trimmed?.messages).toBeDefined();
		expect(measureAntigravityReplayBytes(trimmed!.messages as never)).toBeLessThanOrEqual(135_000);
		expect(notifications.some((n) => n.includes("Antigravity replay summarized"))).toBe(true);

		// 3. After successful Gemini turn, subsequent Gemini turns reuse locked prefix without re-summarizing.
		await fire("turn_start");
		await fire("turn_end", {
			message: { role: "assistant", provider: "antigravity-cli", api: "antigravity-acp", stopReason: "stop", content: [], usage: { output: 50 } },
			toolResults: [],
		});
		const nextMessages = [
			...bigMessages,
			{ role: "assistant", provider: "antigravity-cli", api: "antigravity-acp", content: [{ type: "text", text: "G".repeat(160_000) }], timestamp: 5001 },
			{ role: "user", content: "follow-up on gemini", timestamp: 5002 },
		];
		const resumed = (await fire("context", { type: "context", messages: nextMessages })) as { messages: unknown[] } | undefined;
		expect(resumed?.messages).toBeDefined();
		expect(resumed!.messages.slice(0, trimmed!.messages.length)).toEqual(trimmed!.messages);

		// 4. First unexpected replay-limit error does NOT globally quarantine Gemini; it tightens budget for retry.
		await fire("turn_start");
		await fire("turn_end", {
			message: {
				role: "assistant",
				provider: "antigravity-cli",
				api: "antigravity-acp",
				stopReason: "error",
				errorMessage: "Antigravity CLI conversation replay is 196749 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
				content: [],
			},
			toolResults: [],
		});
		expect(ctx.model).toBe(gemini);
		const telemetry = JSON.parse(fs.readFileSync(path.join(home, ".omp", "agent", "smart-router-telemetry.json"), "utf8"));
		// Short per-model quarantine (not the old 24h provider block) stops the
		// next route from rotating to a sibling sharing the same replay wall.
		const blockedUntil = telemetry["antigravity-cli/gemini-4-neon"]?.blockedUntil;
		expect(typeof blockedUntil).toBe("number");
		expect(blockedUntil).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 5_000);

		// Retry after 1st error re-trims cleanly under the tightened budget (<120KB).
		const retried = (await fire("context", { type: "context", messages: nextMessages })) as { messages: unknown[] } | undefined;
		expect(retried?.messages).toBeDefined();
		expect(measureAntigravityReplayBytes(retried!.messages as never)).toBeLessThanOrEqual(120_000);

		// 5. A second replay-limit error falls back to the qualifying free non-Antigravity model.
		await fire("turn_start");
		await fire("turn_end", {
			message: {
				role: "assistant",
				provider: "antigravity-cli",
				api: "antigravity-acp",
				stopReason: "error",
				errorMessage: "Antigravity CLI conversation replay is 160000 bytes, above the 150000-byte limit.",
				content: [],
			},
			toolResults: [],
		});
		expect(ctx.model).toBe(muse);

		// 6. Compaction resets replay state cleanly.
		await fire("session_compact");

		const file = path.join(home, ".omp", "agent", "smart-router-decisions.jsonl");
		const records = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((r) => r.session === "s3");
		expect(records.some((r) => r.t === "context_trim" && r.mode === "summarized")).toBe(true);
		expect(records.filter((r) => r.t === "recover").length).toBe(2);
	});

	test("antigravity content-safety notices quarantine the model and switch providers", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const agyClaude = { ...model("antigravity-cli", "claude-opus-5-5", 59.1), api: "antigravity-acp" };
		const codex = model("openai-codex", "gpt-6.3-astra", 65);
		const opus = model("anthropic", "claude-opus-5-5", 60);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
		const notices: string[] = [];
		let session = "safety";
		let thinking = "high";
		const ctx = {
			mode: "interactive", agent: { kind: "main" }, hasUI: true, model: agyClaude as unknown,
			ui: { setStatus() {}, notify(msg: string) { notices.push(msg); } },
			sessionManager: { getSessionId: () => session, getBranch: () => [], getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => [agyClaude, codex, opus], getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 2_000 }),
		};
		smartRouter({
			pi: { settings: {} },
			on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, fn),
			registerCommand() {},
			appendEntry() {},
			setModel: async (next: unknown) => { ctx.model = next; return true; },
			setThinkingLevel: (level: string) => { thinking = level; },
			getThinkingLevel: () => thinking,
		} as never);
		const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);
		const notice = "agent executor error: generating and executing: A response attempt was blocked by content safety filters\nOutput retries exhausted after 4 attempts";

		await fire("session_start");
		await fire("turn_start");
		await fire("turn_end", {
			message: {
				role: "assistant", provider: "antigravity-cli", api: "antigravity-acp", model: "claude-opus-5-5",
				stopReason: "error", errorMessage: notice, content: [],
			},
			toolResults: [],
		});
		expect((ctx.model as typeof agyClaude).provider).not.toBe("antigravity-cli");
		expect(notices.at(-1)).toContain("switched to");

		// Antigravity also finishes the ACP turn normally with its warning as text.
		session = "safety-text";
		ctx.model = agyClaude;
		await fire("session_start");
		await fire("turn_start");
		await fire("turn_end", {
			message: {
				role: "assistant", provider: "antigravity-cli", api: "antigravity-acp", model: "claude-opus-5-5",
				stopReason: "stop", content: [{ type: "text", text: `I'm settling on a plan.\n⚠ ${notice}` }],
				usage: { output: 120 },
			},
			toolResults: [],
		});
		expect((ctx.model as typeof agyClaude).provider).not.toBe("antigravity-cli");
		expect(notices.at(-1)).toContain("switched to");

		const telemetry = JSON.parse(fs.readFileSync(path.join(home, ".omp", "agent", "smart-router-telemetry.json"), "utf8"));
		const blockedUntil = telemetry["antigravity-cli/claude-opus-5-5"]?.blockedUntil;
		expect(typeof blockedUntil).toBe("number");
		expect(blockedUntil).toBeLessThanOrEqual(Date.now() + 10 * 60_000 + 5_000);

		const file = path.join(home, ".omp", "agent", "smart-router-decisions.jsonl");
		const records = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(records.filter((r) => r.t === "recover" && r.session === "safety")).toHaveLength(1);
		expect(records.filter((r) => r.t === "recover" && r.session === "safety-text")).toHaveLength(1);
	});

	test("account limits survive a scan and skip sibling models; declined switches try the next route", async () => {
		// Load only after the test judge has replaced the provider module.
		const { default: smartRouter } = await import("../../src/index.ts");
		const neon = model("antigravity-cli", "gemini-4-neon", 60);
		const hydrogen = model("antigravity-cli", "gemini-4-hydrogen", 59);
		const codex = model("openai-codex", "gpt-6.3-astra", 65);
		const opus = model("anthropic", "claude-opus-5-5", 60);
		const attempts: string[] = [];
		const notices: string[] = [];
		let available = [neon, hydrogen, codex, opus];
		let reject = 1;
		let idle = true;
		const ctx = {
			mode: "interactive", agent: { kind: "main" }, hasUI: true, model: neon,
			ui: { setStatus() {}, notify(msg: string) { notices.push(msg); } },
			sessionManager: { getSessionId: () => "quota", getBranch: () => [], getLeafId: () => "leaf" },
			modelRegistry: { getAvailable: () => available, getApiKey: async () => "key" },
			getContextUsage: () => ({ tokens: 45_000 }),
			isIdle: () => idle,
		};
		const install = () => {
			const handlers = new Map<string, (event: unknown, context: unknown) => Promise<unknown>>();
			let command!: (args: string, context: unknown) => Promise<unknown>;
			smartRouter({
				pi: { settings: {} },
				on: (name: string, fn: (event: unknown, context: unknown) => Promise<unknown>) => handlers.set(name, fn),
				registerCommand: (_: string, { handler }: { handler: typeof command }) => { command = handler; },
				setModel: async (next: typeof neon) => {
					attempts.push(next.id);
					if (reject > 0) { reject--; return false; }
					ctx.model = next;
					return true;
				},
				getThinkingLevel: () => "high",
				setThinkingLevel() {},
			} as never);
			return {
				fire: (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx),
				scan: (args = "scan") => command(args, ctx),
			};
		};
		const rateLimit = (active: typeof neon, message: string, status = 429) => ({
			message: { role: "assistant", provider: active.provider, model: active.id, content: [],
				stopReason: "error", errorStatus: status, errorMessage: message },
			toolResults: [],
		});

		let router = install();
		await router.fire("session_start");
		await router.fire("turn_start");
		await router.fire("turn_end", rateLimit(neon, "Individual quota reached. Resets in 1h16m44s.", 403));
		expect([...attempts].sort()).toEqual([opus.id, codex.id].sort());
		expect(ctx.model.id).toBe(attempts[1]!);

		// Re-open the extension in a separate session and scan an active sibling of the exhausted model.
		router = install();
		ctx.model = hydrogen;
		idle = false;
		const count = attempts.length;
		await router.scan();
		expect(attempts).toHaveLength(count);
		idle = true;
		await router.scan("pin");
		await router.scan();
		expect(attempts).toHaveLength(count);
		await router.scan("unpin");
		// A selected model can disappear from the registry without clearing the account's cooldown.
		available = [neon, codex];
		reject = 1;
		await router.scan();
		expect(ctx.model).toBe(hydrogen);
		expect(notices.at(-1)).toContain("active model was not changed");
		await router.scan();
		expect(ctx.model).toBe(codex);

		// An unscoped 429 is model-local; it doesn't blacklist an entire provider.
		const codexSibling = model("openai-codex", "gpt-6.1-terra", 56);
		available.push(codexSibling);
		await router.fire("turn_start");
		await router.fire("turn_end", rateLimit(codex, "Too many requests."));
		expect(ctx.model).toBe(codexSibling);

		// A child reports a shared limit without switching its parent. The existing
		// child's retry consumes the chain and the next spawn skips the exhausted provider.
		const spawn = { agent: "explore", modelRole: "smol", patterns: [
			"openai-codex/gpt-6.1-terra:low", "antigravity-cli/*",
		] };
		available.push(opus);
		expect(await router.fire("before_subagent_spawn", spawn)).toMatchObject({
			model: ["openai-codex/gpt-6.1-terra:low", expect.stringMatching(/^anthropic\//)],
		});
		ctx.agent.kind = "sub";
		const beforeChildFailure = attempts.length;
		await router.fire("turn_start");
		await router.fire("turn_end", rateLimit(codexSibling, "Account quota exhausted. Resets in 3m."));
		expect(attempts).toHaveLength(beforeChildFailure);
		ctx.agent.kind = "main";
		expect(await router.fire("before_subagent_spawn", spawn)).toMatchObject({
			model: [expect.stringMatching(/^anthropic\//)],
		});
		available = available.filter((item) => item !== opus);
		expect(await router.fire("before_subagent_spawn", spawn)).toMatchObject({ block: true, reason: expect.stringContaining("no usable") });
		gateway.stop(true);
	});
});
