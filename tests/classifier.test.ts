import { expect, mock, test, vi } from "bun:test";
import type { completeSimple } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { scanAvailableModels } from "../src/catalog.ts";
import { DEFAULT_CONFIG } from "../src/storage.ts";

let answer = "";
const judge = mock(async (..._args: Parameters<typeof completeSimple>) => ({ content: [{ type: "text", text: answer }] }));
mock.module("@oh-my-pi/pi-ai", () => ({ completeSimple: judge }));
const { classifyPrompt, classifyHeuristic } = await import("../src/classifier.ts");

test("cross-source planning requires more reasoning than lookup over the same material", async () => {
	answer = '{"d":2,"phase":"design","synthesis":true}';
	const plan = await classifyPrompt("整合所有章节，给出整体修订方案", false, catalog, DEFAULT_CONFIG, context());
	expect(plan.difficulty).toBe(4);
	answer = '{"d":1,"phase":"analysis","synthesis":false}';
	const lookup = await classifyPrompt("找第二章的标题", false, catalog, DEFAULT_CONFIG, context());
	expect(lookup.difficulty).toBe(1);
});

test("uses a bounded goal only with its original judge and restores the budget after wrapup", async () => {
	const ctx = context("private-project", "done");
	answer = '{"d":4,"k":"code","phase":"design","goal":"redesign scheduling"}';
	const design = await classifyPrompt("Design a scheduler", false, catalog, DEFAULT_CONFIG, ctx);
	const state = { sessionId: "current", leafId: "1", classification: design };
	answer = '{"d":1,"follow":true,"phase":"verification"}';
	const check = await classifyPrompt("run checks", false, catalog, DEFAULT_CONFIG, ctx, [state]);
	expect(check).toMatchObject({ difficulty: 4, taskDifficulty: 4, phase: "verification" });
	expect(JSON.stringify(judge.mock.calls.at(-1))).toContain("redesign scheduling");
	const other = catalog.map((model) => ({ ...model, key: "other" }));
	await classifyPrompt("run checks", false, other, DEFAULT_CONFIG, ctx, [state]);
	expect(JSON.stringify(judge.mock.calls.at(-1))).not.toContain("redesign scheduling");
	state.classification = check;
	answer = '{"d":1,"follow":true,"phase":"wrapup"}';
	state.classification = await classifyPrompt("summarize results", false, catalog, DEFAULT_CONFIG, ctx, [state]);
	expect(state.classification.difficulty).toBe(3);
	answer = '{"d":2,"follow":true,"phase":"execution"}';
	const resume = await classifyPrompt("finish it", false, catalog, DEFAULT_CONFIG, ctx, [state]);
	expect(resume.difficulty).toBe(4);
});

test("raises uncertain technical tasks once and does not compound on repeated requests", async () => {
	answer = '{"d":3,"phase":"analysis","follow":true,"uncertain":true}';
	const ctx = context("diagnose", "done");
	const first = await classifyPrompt("inspect the race", false, catalog, DEFAULT_CONFIG, ctx);
	expect(first.difficulty).toBe(4);
	const state = { sessionId: "current", leafId: "1", classification: first };
	expect((await classifyPrompt("check again", false, catalog, DEFAULT_CONFIG, ctx, [state])).difficulty).toBe(4);
});

test("an explicit new task is rated without earlier goals so a quick question can step down", async () => {
	const ctx = context("prove the bound", "done");
	const hard = {
		...classifyHeuristic("设计", false), difficulty: 5 as const, taskDifficulty: 5 as const,
		goal: "prove routing bound", classifierModel: catalog[0]!.key,
	};
	answer = '{"d":1,"k":"qa","dom":"general","phase":"analysis","follow":true}';
	const rating = await classifyPrompt("New task: what does git stash pop do?", false, catalog, DEFAULT_CONFIG, ctx,
		[{ sessionId: "current", leafId: "1", classification: hard }]);
	const request = (judge.mock.calls.at(-1) as unknown as [unknown, { messages: { content: string }[] }])[1];
	expect(request.messages[0]!.content).toContain('"recent":[]');
	expect(request.messages[0]!.content).not.toContain("prove routing bound");
	expect(rating).toMatchObject({ difficulty: 1, continued: false, holdCurrent: false });
});

test("a plain continuation interrupts the easier-turn streak and makes no judge call", async () => {
	const ctx = context("work", "done");
	const state = { sessionId: "current", leafId: "1", classification: classifyHeuristic("设计", false) };
	answer = '{"d":1,"follow":true,"phase":"verification"}';
	state.classification = await classifyPrompt("verify", false, catalog, DEFAULT_CONFIG, ctx, [state]);
	expect(state.classification.easierTurns).toBe(1);
	const calls = judge.mock.calls.length;
	state.classification = await classifyPrompt("继续", false, catalog, DEFAULT_CONFIG, ctx, [state]);
	expect(judge.mock.calls.length).toBe(calls);
	expect(state.classification.easierTurns).toBe(0);
	state.classification = await classifyPrompt("verify", false, catalog, DEFAULT_CONFIG, ctx, [state]);
	expect(state.classification.difficulty).toBe(4);
});

const pivot = "最重要的是改文字吧，改文字，改成general scratchpad 的，然后抽取硬件共性来做";
const execute = "好，先加到看板里，然后开始改 intro 和 background 吧";
const catalog = scanAvailableModels([{
	id: "gemini-4-neon", provider: "antigravity-cli", contextWindow: 1_000_000, reasoning: true,
} as Parameters<typeof scanAvailableModels>[0][number]], DEFAULT_CONFIG, {});

function context(...turns: string[]): ExtensionContext {
	return {
		modelRegistry: { getApiKey: async () => "test" },
		sessionManager: {
			getSessionId: () => "current",
			getBranch: () => turns.map((text, i) => ({
				id: String(i),
				type: "message",
				message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text }] },
			})),
		},
	} as unknown as ExtensionContext;
}

test("rates the action independently of domain vocabulary", async () => {
	answer = '{"d":1,"k":"qa","out":"s"}';
	for (const topic of [pivot, execute, "CUDA theorem architecture", "classical music"]) {
		const rating = await classifyPrompt("Count the words in " + topic, false, catalog, DEFAULT_CONFIG, context());
		expect(rating.difficulty).toBe(1);
	}
	answer = '{"d":2,"reasoning":0.98,"novelty":0.9,"complexity":0.95,"uncertainty":0.7,"execution":0.1,"confidence":0.92}';
	expect((await classifyPrompt("resolve the contradictions", false, catalog, DEFAULT_CONFIG, context())).difficulty).toBe(5);
});

test("continues on the active branch after resume and resets for independent work", async () => {
	const ctx = context("设计方案", "可以", "继续", "已完成第一步");
	for (const prompt of ["好", "继续", "按这个改", "go ahead"]) {
		expect(await classifyPrompt(prompt, false, [], DEFAULT_CONFIG, ctx))
			.toMatchObject({ difficulty: 4, continued: true });
	}
	const changed = context("设计方案", "完成", "只把看板改成浅色", "已修改");
	expect((await classifyPrompt("继续", false, [], DEFAULT_CONFIG, changed)).difficulty).toBeLessThan(3);
});

test("inherits a live escalation only from the same session and branch", async () => {
	const ctx = context("检查这里", "处理中");
	const previous = {
		sessionId: "current", leafId: "1",
		classification: { ...classifyHeuristic(pivot, false), difficulty: 5 as const },
	};
	const follow = (state: typeof previous) => classifyPrompt("继续", false, catalog, DEFAULT_CONFIG, ctx, [state]);
	expect((await follow(previous)).difficulty).toBe(5);
	expect((await follow({ ...previous, sessionId: "other" })).difficulty).toBe(2);
	expect((await follow({ ...previous, leafId: "other" })).difficulty).toBe(2);
});

test("shares recent goals and tool feedback without forwarding raw conversation", async () => {
	const ctx = context("private-project", "private-answer", "new", "done");
	answer = '{"d":2,"phase":"execution","follow":true}';
	const tasks = ["1", "3"].map((leafId) => ({
		sessionId: "current", leafId, toolTurns: 3, failedTurns: 1,
		classification: { ...classifyHeuristic("设计方案", false), goal: "goal"+leafId, classifierModel: catalog[0]!.key },
	}));
	const follow = await classifyPrompt("first step", false, catalog, DEFAULT_CONFIG, ctx, tasks);
	expect(follow).toMatchObject({ difficulty: 4, continued: true, source: "history" });
	const data = JSON.stringify(judge.mock.calls.at(-1));
	for (const key of ["goal1","goal3","failedTurns"]) expect(data).toContain(key);
	expect(data).not.toContain("private-");
});

test("an easy aside during a hard task holds the model, and 继续 returns to the hard task", async () => {
	answer = '{"d":4,"k":"code","phase":"design","goal":"design scheduler"}';
	const design = await classifyPrompt("Design a scheduler", false, catalog, DEFAULT_CONFIG, context("设计调度器", "方案如下"));
	const tasks = [{ sessionId: "current", leafId: "1", classification: design }];
	answer = '{"d":1,"k":"qa","phase":"analysis","follow":false}';
	const aside = await classifyPrompt("SMTP 是啥", false, catalog, DEFAULT_CONFIG, context("设计调度器", "方案如下"), tasks);
	expect(aside).toMatchObject({ difficulty: 1, holdCurrent: true, continued: false });
	tasks.push({ sessionId: "current", leafId: "3", classification: aside });
	const later = context("设计调度器", "方案如下", "SMTP 是啥", "邮件协议");
	const resume = await classifyPrompt("继续", false, catalog, DEFAULT_CONFIG, later, tasks);
	expect(resume).toMatchObject({ difficulty: 4, continued: true, holdCurrent: true });
	answer = '{"d":1,"k":"qa","phase":"analysis","follow":false}';
	const unrelated = await classifyPrompt("SMTP 是啥", false, catalog, DEFAULT_CONFIG, context("看板改成浅色", "已修改"));
	expect(unrelated.holdCurrent).toBe(false);
});

test("a short answer or correction preserves the unfinished hard task despite a low independent rating", async () => {
	const ctx = context("Reconcile conflicting results and revise the paper", "Which section should I revise first?");
	const hard = {
		...classifyHeuristic("revise the paper", false),
		difficulty: 5 as const, kind: "research" as const, domain: "writing" as const, goal: "reconcile results",
	};
	const previous = [{ sessionId: "current", leafId: "1", classification: hard }];
	answer = '{"d":2,"k":"code","dom":"code","phase":"execution","follow":false,"execution":0.9}';
	const reply = await classifyPrompt("只改第二节", false, catalog, DEFAULT_CONFIG, ctx, previous);
	expect(reply).toMatchObject({
		difficulty: 5, domain: "writing", goal: "reconcile results", continued: true, holdCurrent: true, stepDown: false,
	});
	const afterReply = context("Reconcile conflicting results and revise the paper", "Which section should I revise first?",
		"只改第二节", "I revised that section.");
	previous.push({ sessionId: "current", leafId: "3", classification: reply });
	expect(await classifyPrompt("补充：不要动实验数据", false, [], DEFAULT_CONFIG, afterReply, previous))
		.toMatchObject({ difficulty: 5, domain: "writing", continued: true, holdCurrent: true });
	expect(await classifyPrompt("新任务：改一下看板颜色", false, catalog, DEFAULT_CONFIG, ctx, previous))
		.toMatchObject({ difficulty: 2, domain: "code", continued: false, holdCurrent: false });
});

test("a new low-difficulty implementation becomes the continuation target after a d5 task", async () => {
	const ctx = context("Implement replay recovery", "Implemented");
	answer = '{"d":5,"k":"code","phase":"execution"}';
	const hard = await classifyPrompt("Implement replay recovery", false, catalog, DEFAULT_CONFIG, ctx);
	const previous = [{ sessionId: "current", leafId: "1", classification: hard }];

	answer = '{"d":2,"k":"code","phase":"execution","follow":false}';
	const newTask = await classifyPrompt("Increase the weight for Ember", false, catalog, DEFAULT_CONFIG, ctx, previous);
	expect(newTask).toMatchObject({ difficulty: 2, taskDifficulty: 2, holdCurrent: false });

	const later = context("Implement replay recovery", "Implemented", "Increase Ember weight", "Checking the router");
	previous.push({ sessionId: "current", leafId: "3", classification: newTask });
	answer = '{"d":3,"k":"code","phase":"analysis","follow":true}';
	expect(await classifyPrompt("Prefer free models when they actually fit", false, catalog, DEFAULT_CONFIG, later, previous))
		.toMatchObject({ difficulty: 3, taskDifficulty: 3, continued: true });
	expect(await classifyPrompt("继续", false, catalog, DEFAULT_CONFIG, later, previous))
		.toMatchObject({ difficulty: 2, taskDifficulty: 2, continued: true, source: "history" });
});

test("a failed judge call never rates real work below d3, and reports the failure", async () => {
	answer = "not json";
	const rating = await classifyPrompt("把这个函数改成异步的", false, catalog, DEFAULT_CONFIG, context());
	expect(rating).toMatchObject({ difficulty: 3, source: "heuristic" });
	expect(rating.judgeAttempts).toMatchObject([{ model: catalog[0]!.key, ok: false, reason: "no JSON" }]);
	expect((await classifyPrompt("谢谢", false, catalog, DEFAULT_CONFIG, context())).difficulty).toBe(1);
	expect((await classifyPrompt("把这个函数改成异步的", false, [], DEFAULT_CONFIG, context())).difficulty).toBe(3);
});

const primary = { ...catalog[0]!, key: "local/free-judge", isFree: true,
	model: { ...catalog[0]!.model, id: "free-judge", provider: "local", api: "openai-completions" as const } };
const backup = { ...catalog[0]!, key: "opencode-go/claude-haiku-5-5" };
const preferred = { ...DEFAULT_CONFIG, classifierModels: [primary.key, backup.key] };

test("a listed free judge rates without an output cap and skips the backup", async () => {
	answer = '{"d":2}';
	const callsBefore = judge.mock.calls.length;
	const result = await classifyPrompt("Write a brief migration note", false, [backup, primary], preferred, context());
	expect(result).toMatchObject({ difficulty: 2, classifierModel: primary.key, judgeAttempts: [{ model: primary.key, ok: true }] });
	const calls = judge.mock.calls.slice(callsBefore);
	expect(calls.map(([m]) => m.id)).toEqual(["free-judge"]);
	const options = calls[0]![2]!;
	expect(options.maxTokens).toBeUndefined();
	expect(await options.onPayload?.({ max_tokens: 768, max_completion_tokens: 768, stream: true })).toEqual({ stream: true });

	await classifyPrompt("Write a brief migration note", false, [primary], DEFAULT_CONFIG, context());
	expect(judge.mock.calls.at(-1)?.[2]?.maxTokens).toBe(768);
});

test("the backup scores the current turn after the primary returns invalid JSON", async () => {
	judge.mockImplementationOnce(async () => ({ content: [{ type: "text", text: "invalid" }] }));
	answer = '{"d":4}';
	const result = await classifyPrompt("Plan the database migration", false, [backup, primary], preferred, context());
	expect(result).toMatchObject({
		difficulty: 4,
		classifierModel: backup.key,
		judgeAttempts: [{ model: primary.key, ok: false, reason: "no JSON" }, { model: backup.key, ok: true }],
	});
	expect(judge.mock.calls.at(-1)?.[2]?.maxTokens).toBe(768);
});

test("the backup gets its own deadline after the primary times out", async () => {
	vi.useFakeTimers();
	try {
		const entered = Promise.withResolvers<void>();
		judge.mockImplementationOnce(async (_model, _ctx, options) => {
			const aborted = Promise.withResolvers<void>();
			options!.signal!.addEventListener("abort", aborted.resolve, { once: true });
			entered.resolve();
			await aborted.promise;
			return { content: [] };
		});
		answer = '{"d":4}';
		const pending = classifyPrompt("Plan the database migration", false, [backup, primary], preferred, context());
		await entered.promise;
		vi.advanceTimersByTime(preferred.classifierTimeoutMs);
		expect(await pending).toMatchObject({
			source: "llm", classifierModel: backup.key,
			judgeAttempts: [{ model: primary.key, ok: false, reason: "timeout" }, { model: backup.key, ok: true }],
		});
	} finally {
		vi.useRealTimers();
	}
});

test("a blocked primary is skipped; two failures use the heuristic", async () => {
	answer = '{"d":2}';
	const direct = await classifyPrompt("Inspect the migration", false, [{ ...primary, judgeBlocked: true }, backup], preferred, context());
	expect(direct).toMatchObject({ source: "llm", classifierModel: backup.key, judgeAttempts: [{ model: backup.key, ok: true }] });

	answer = "invalid";
	const result = await classifyPrompt("Inspect the migration", false, [backup, primary], preferred, context());
	expect(result).toMatchObject({ source: "heuristic", difficulty: 3, judgeAttempts: [
		{ model: primary.key, ok: false }, { model: backup.key, ok: false },
	] });
});

test("heuristic domain follows the deliverable: paper polishing is writing, bug fixing is code", () => {
	expect(classifyHeuristic("帮我润色这篇论文的摘要，去掉AI味", false).domain).toBe("writing");
	expect(classifyHeuristic("修复这个函数的 bug 并跑测试", false).domain).toBe("code");
	expect(classifyHeuristic("今天天气怎么样", false).domain).toBe("general");
});

test("sends the rating instructions in the user message, since some gateways drop system prompts", async () => {
	answer = '{"d":1}';
	const rating = await classifyPrompt("SMTP 是啥", false, catalog, DEFAULT_CONFIG, context());
	expect(rating.judgeAttempts).toMatchObject([{ ok: true }]);
	const request = (judge.mock.calls.at(-1) as unknown as [unknown, { messages: { content: string }[] }])[1];
	expect(request.messages[0]!.content).toContain("Rate the hardest requested step");
	expect(request.messages[0]!.content).toContain("SMTP 是啥");
});
