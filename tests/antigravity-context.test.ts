import { describe, expect, mock, test } from "bun:test";
import type { GenericMessage } from "../src/antigravity-context.ts";

// Mock peer package before loading module so standalone test runs and CI need no omp install.
mock.module("@oh-my-pi/pi-ai", () => ({ completeSimple: async () => ({ content: [] }) }));
const {
	ANTIGRAVITY_HARD_REPLAY_BYTES,
	AntigravityContextManager,
	isAntigravityModel,
	measureAntigravityReplayBytes,
	parseReplayLimitError,
	sliceUtf8Head,
	sliceUtf8Tail,
} = await import("../src/antigravity-context.ts");
import { DEFAULT_CONFIG } from "../src/storage.ts";
import type { AntigravityReplayConfig } from "../src/types.ts";

const AGY_MODEL = { provider: "antigravity-cli", api: "antigravity-acp" as const };
const CLAUDE_MODEL = { provider: "anthropic", api: "anthropic-messages" as const };

const CFG: AntigravityReplayConfig = {
	...DEFAULT_CONFIG.antigravityReplay,
};

function userMsg(text: string, ts = 1000): GenericMessage {
	return { role: "user", content: text, timestamp: ts };
}

function assistantMsg(
	parts: NonNullable<GenericMessage["content"]>,
	extra: Partial<GenericMessage> = {},
): GenericMessage {
	return {
		role: "assistant",
		content: parts,
		timestamp: extra.timestamp ?? 1001,
		...extra,
	};
}

function toolResultMsg(id: string, name: string, text: string, isError = false, ts = 1002): GenericMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		isError,
		content: [{ type: "text", text }],
		timestamp: ts,
	};
}

function makeToolTurn(idx: number, opts: { thinkingBytes?: number; toolBytes?: number; replyText?: string; provider?: string; checkpoint?: boolean } = {}): GenericMessage[] {
	const ts = 10_000 + idx * 100;
	const parts: { type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown }[] = [];
	if (opts.thinkingBytes) {
		parts.push({ type: "thinking", thinking: "T".repeat(opts.thinkingBytes) });
	}
	parts.push({ type: "toolCall", id: `call_${idx}`, name: "read", arguments: { path: `src/file_${idx}.ts` } });
	const out: GenericMessage[] = [
		userMsg(`Turn ${idx}: inspect src/file_${idx}.ts and explain behavior`, ts),
		assistantMsg(parts, {
			timestamp: ts + 1,
			provider: opts.provider ?? "anthropic",
		}),
		toolResultMsg(
			`call_${idx}`,
			"read",
			`FILE_START_${idx}\n${"x".repeat(opts.toolBytes ?? 200)}\nFILE_END_${idx}`,
			false,
			ts + 2,
		),
		assistantMsg([{ type: "text", text: opts.replyText ?? `Conclusion for turn ${idx}: module looks clean.` }], {
			timestamp: ts + 3,
			provider: opts.provider ?? "anthropic",
			providerPayload: opts.checkpoint
				? { type: "antigravityCli", checkpoint: { id: `cp_${idx}` }, digest: `digest_${idx}` }
				: undefined,
		}),
	];
	return out;
}

describe("UTF-8 helpers and replay measurement", () => {
	test("sliceUtf8Head and sliceUtf8Tail preserve multi-byte Chinese chars and emoji surrogate pairs", () => {
		const mixed = "你好世界🚀测试文本😀结束";
		for (let limit = 0; limit <= Buffer.byteLength(mixed, "utf8") + 4; limit++) {
			const head = sliceUtf8Head(mixed, limit);
			const tail = sliceUtf8Tail(mixed, limit);
			expect(Buffer.byteLength(head, "utf8")).toBeLessThanOrEqual(limit);
			expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(limit);
			// No lone surrogates (U+D800..U+DFFF) should ever appear.
			expect(/[\uD800-\uDFFF]/.test(head.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))).toBe(false);
			expect(/[\uD800-\uDFFF]/.test(tail.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))).toBe(false);
		}
	});

	test("parseReplayLimitError extracts OMP's exact Antigravity replay error", () => {
		const parsed = parseReplayLimitError(
			"Antigravity CLI conversation replay is 196749 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.",
		);
		expect(parsed).toEqual({ actualBytes: 196749, limitBytes: 150000 });
		expect(parseReplayLimitError("rate limit exceeded")).toBeUndefined();
	});

	test("isAntigravityModel matches provider or api", () => {
		expect(isAntigravityModel(AGY_MODEL)).toBe(true);
		expect(isAntigravityModel({ provider: "antigravity-cli", api: "openai-completions" })).toBe(true);
		expect(isAntigravityModel(CLAUDE_MODEL)).toBe(false);
		expect(isAntigravityModel(undefined)).toBe(false);
	});
});

describe("AntigravityContextManager staged pruning and summarization", () => {
	test("does nothing for non-Antigravity models or short Antigravity conversations", async () => {
		const mgr = new AntigravityContextManager();
		const bigHistory = [
			...makeToolTurn(1, { thinkingBytes: 90_000, toolBytes: 90_000 }),
			userMsg("continue", 20_000),
		];
		expect(measureAntigravityReplayBytes(bigHistory)).toBeGreaterThan(ANTIGRAVITY_HARD_REPLAY_BYTES);

		const claudeRes = await mgr.prepareContext({
			sessionId: "s1",
			messages: bigHistory,
			model: CLAUDE_MODEL,
			cfg: CFG,
		});
		expect(claudeRes.messages).toBeUndefined();
		expect(claudeRes.stats.mode).toBe("none");

		const shortHistory = [userMsg("hi"), assistantMsg([{ type: "text", text: "hello" }]), userMsg("next")];
		const agyShort = await mgr.prepareContext({
			sessionId: "s1",
			messages: shortHistory,
			model: AGY_MODEL,
			cfg: CFG,
		});
		expect(agyShort.messages).toBeUndefined();
		expect(agyShort.stats.mode).toBe("none");
	});

	test("Stage 1a: strips thinking blocks first without touching tool results when sufficient", async () => {
		const mgr = new AntigravityContextManager();
		const history = [
			...makeToolTurn(1, { thinkingBytes: 100_000, toolBytes: 8_000 }),
			...makeToolTurn(2, { thinkingBytes: 80_000, toolBytes: 8_000 }),
			userMsg("now switch to gemini", 30_000),
		];
		const snapshot = JSON.stringify(history);

		const res = await mgr.prepareContext({
			sessionId: "s-think",
			messages: history,
			model: AGY_MODEL,
			cfg: CFG,
		});

		expect(res.messages).toBeDefined();
		expect(res.stats.mode).toBe("pruned");
		expect(res.stats.prunedThinking).toBe(2);
		expect(res.stats.prunedToolResults).toBe(0);
		expect(res.stats.summarizedMessages).toBe(0);
		expect(measureAntigravityReplayBytes(res.messages!)).toBeLessThanOrEqual(CFG.maxReplayBytes);
		// Original persisted history must never be mutated.
		expect(JSON.stringify(history)).toBe(snapshot);
	});

	test("Stage 1b: folds older large toolResults while preserving recent turns and all dialogue verbatim", async () => {
		const mgr = new AntigravityContextManager();
		const history: GenericMessage[] = [];
		for (let i = 1; i <= 6; i++) {
			history.push(...makeToolTurn(i, { toolBytes: 35_000 }));
		}
		history.push(userMsg("latest question", 99_000));
		expect(measureAntigravityReplayBytes(history)).toBeGreaterThan(200_000);

		const res = await mgr.prepareContext({
			sessionId: "s-tools",
			messages: history,
			model: AGY_MODEL,
			cfg: { ...CFG, protectedRecentTurns: 2 },
		});

		expect(res.messages).toBeDefined();
		expect(res.stats.mode).toBe("pruned");
		expect(res.stats.prunedToolResults).toBeGreaterThan(0);
		expect(res.stats.summarizedMessages).toBe(0);
		expect(measureAntigravityReplayBytes(res.messages!)).toBeLessThanOrEqual(CFG.maxReplayBytes);

		// Earliest user goal and latest turn's full tool result are both preserved.
		const serialized = JSON.stringify(res.messages);
		expect(serialized).toContain("Turn 1: inspect src/file_1.ts");
		expect(serialized).toContain("Conclusion for turn 1");
		expect(serialized).toContain("FILE_START_6");
		expect(serialized).toContain("FILE_END_6");
		expect(serialized).toContain("pruned");
	});

	test("Stage 2: summarizes far history via fast model while keeping recent turns lossless, and caches summary", async () => {
		const mgr = new AntigravityContextManager();
		// 20 dialogue turns of ~12KB each => ~240KB of pure dialogue (Stage 1 cannot reduce it below 135KB).
		const history: GenericMessage[] = [];
		for (let i = 1; i <= 20; i++) {
			history.push(userMsg(`Requirement ${i}: ` + "A".repeat(4_000), 1000 + i * 10));
			history.push(
				assistantMsg([{ type: "text", text: `Design decision ${i}: ` + "B".repeat(8_000) }], {
					timestamp: 1005 + i * 10,
					provider: "anthropic",
				}),
			);
		}
		history.push(userMsg("Now implement the final piece on Gemini.", 5000));
		expect(measureAntigravityReplayBytes(history)).toBeGreaterThan(240_000);

		let summarizeCalls = 0;
		const summarizer = async ({ farMessages, budgetBytes }: { farMessages: readonly GenericMessage[]; budgetBytes: number }) => {
			summarizeCalls++;
			expect(farMessages.length).toBeGreaterThan(4);
			expect(budgetBytes).toBeGreaterThanOrEqual(4000);
			return {
				text: "Goal: preserve requirements 1..N; decisions captured cleanly.",
				modelKey: "meta/muse-ember-1.1",
			};
		};

		const res = await mgr.prepareContext({
			sessionId: "s-sum",
			messages: history,
			model: AGY_MODEL,
			cfg: CFG,
			summarize: summarizer,
		});

		expect(res.messages).toBeDefined();
		expect(res.stats.mode).toBe("summarized");
		expect(res.stats.summarizedMessages).toBeGreaterThan(0);
		expect(res.stats.summarizerModel).toBe("meta/muse-ember-1.1");
		expect(summarizeCalls).toBe(1);
		expect(measureAntigravityReplayBytes(res.messages!)).toBeLessThanOrEqual(CFG.maxReplayBytes);
		// Summary at head, recent turns preserved verbatim at tail.
		expect(String(res.messages![0]!.content)).toContain("Goal: preserve requirements 1..N");
		expect(String(res.messages![res.messages!.length - 1]!.content)).toBe("Now implement the final piece on Gemini.");
		expect(JSON.stringify(res.messages)).toContain("Requirement 20:");
		expect(JSON.stringify(res.messages)).toContain("Design decision 20:");

		// Re-running with same history after resetting lock still hits the summary cache.
		mgr.noteReplayLimitError("s-sum", 150_000, CFG.maxReplayBytes);
		const res2 = await mgr.prepareContext({
			sessionId: "s-sum",
			messages: history,
			model: AGY_MODEL,
			cfg: CFG,
			summarize: summarizer,
		});
		expect(res2.messages).toBeDefined();
		expect(measureAntigravityReplayBytes(res2.messages!)).toBeLessThanOrEqual(120_000);
	});

	test("Stage 2 falls back cleanly to deterministic extractive digest when summarizer is unavailable", async () => {
		const mgr = new AntigravityContextManager();
		const history: GenericMessage[] = [];
		for (let i = 1; i <= 22; i++) {
			history.push(userMsg(`中文需求 ${i}：` + "设计方案细节".repeat(700), 1000 + i * 10));
			history.push(
				assistantMsg([{ type: "text", text: `实现结论 ${i}：` + "代码分析内容".repeat(700) }], {
					timestamp: 1005 + i * 10,
					provider: "openai-codex",
				}),
			);
		}
		history.push(userMsg("切到 Gemini 继续", 9000));

		const res = await mgr.prepareContext({
			sessionId: "s-extract",
			messages: history,
			model: AGY_MODEL,
			cfg: CFG,
			summarize: async () => undefined,
		});

		expect(res.messages).toBeDefined();
		expect(res.stats.mode).toBe("extractive");
		expect(res.stats.summarizedMessages).toBeGreaterThan(0);
		expect(measureAntigravityReplayBytes(res.messages!)).toBeLessThanOrEqual(CFG.maxReplayBytes);
		expect(String(res.messages![0]!.content)).toContain("中文需求 1");
		expect(String(res.messages![res.messages!.length - 1]!.content)).toBe("切到 Gemini 继续");
	});

	test("Stage 3 guarantees replay stays under cap even for a single giant 300KB user paste", async () => {
		const mgr = new AntigravityContextManager();
		const history: GenericMessage[] = [
			userMsg("START_MARKER\n" + "Z".repeat(300_000) + "\nEND_MARKER", 1000),
		];

		const res = await mgr.prepareContext({
			sessionId: "s-giant",
			messages: history,
			model: AGY_MODEL,
			cfg: CFG,
		});

		expect(res.messages).toBeDefined();
		expect(measureAntigravityReplayBytes(res.messages!)).toBeLessThanOrEqual(CFG.maxReplayBytes);
		const text = String(res.messages![0]!.content);
		expect(text).toContain("START_MARKER");
		expect(text).toContain("END_MARKER");
	});
});

describe("Prefix lock, 1M live resume, checkpoint delta, and error recovery", () => {
	test("locks condensed prefix so subsequent Antigravity turns stay in live resume mode beyond 150KB", async () => {
		const mgr = new AntigravityContextManager();
		const baseHistory = [
			...makeToolTurn(1, { thinkingBytes: 100_000, toolBytes: 70_000 }),
			userMsg("switch into gemini", 20_000),
		];

		// Turn N: cold switch into Antigravity -> Stage 1 prunes and locks prefix.
		const first = await mgr.prepareContext({
			sessionId: "s-lock",
			messages: baseHistory,
			model: AGY_MODEL,
			cfg: CFG,
		});
		expect(first.messages).toBeDefined();
		expect(first.stats.mode).toBe("pruned");
		const lockedPrefixSnapshot = JSON.stringify(first.messages);

		// Turn N finishes on Antigravity -> enters live resume mode.
		mgr.noteTurnCompleted("s-lock", AGY_MODEL, true);

		// Turn N+1: massive new Antigravity turn (+180KB) appended on top of baseHistory.
		const nextHistory: GenericMessage[] = [
			...baseHistory,
			assistantMsg([{ type: "text", text: "Gemini reply: " + "G".repeat(180_000) }], {
				timestamp: 20_001,
				provider: "antigravity-cli",
				api: "antigravity-acp",
				providerPayload: { type: "antigravityCli", checkpoint: { id: "cp1" }, digest: "d1" },
			}),
			userMsg("follow-up on gemini", 20_002),
		];

		const second = await mgr.prepareContext({
			sessionId: "s-lock",
			messages: nextHistory,
			model: AGY_MODEL,
			cfg: CFG,
		});
		expect(second.messages).toBeDefined();
		expect(second.stats.mode).toBe("resume_lock");
		expect(second.stats.reusedLock).toBe(true);
		// Exact prefix matches Turn N's emitted messages so OMP's reconcile.ts takes `resume`!
		expect(JSON.stringify(second.messages!.slice(0, first.messages!.length))).toBe(lockedPrefixSnapshot);
		// And the new 180KB Gemini reply is NOT trimmed because live resume supports 1M!
		expect(measureAntigravityReplayBytes(second.messages!)).toBeGreaterThan(180_000);
	});

	test("native continuous Antigravity session growing past 200KB is never unnecessarily trimmed", async () => {
		const mgr = new AntigravityContextManager();
		const turn1 = [userMsg("hello", 1000)];
		const r1 = await mgr.prepareContext({ sessionId: "s-native", messages: turn1, model: AGY_MODEL, cfg: CFG });
		expect(r1.messages).toBeUndefined();
		mgr.noteTurnCompleted("s-native", AGY_MODEL, true);

		const turn2 = [
			...turn1,
			assistantMsg([{ type: "text", text: "A".repeat(220_000) }], {
				timestamp: 1001,
				provider: "antigravity-cli",
				api: "antigravity-acp",
			}),
			userMsg("keep going on gemini", 1002),
		];
		const r2 = await mgr.prepareContext({ sessionId: "s-native", messages: turn2, model: AGY_MODEL, cfg: CFG });
		expect(r2.messages).toBeUndefined();
		expect(r2.stats.mode).toBe("none");
	});

	test("switching away and back with an oversized prefix falls back to full condense that always fits", async () => {
		const mgr = new AntigravityContextManager();
		const preCheckpoint = makeToolTurn(1, {
			toolBytes: 120_000,
			provider: "antigravity-cli",
			checkpoint: true,
		});
		const claudeDelta = [
			...makeToolTurn(2, { thinkingBytes: 90_000, toolBytes: 90_000, provider: "anthropic" }),
			userMsg("back to gemini now", 50_000),
		];
		const combinedHistory = [...preCheckpoint, ...claudeDelta];

		// Claude completed the last turn so Antigravity is NOT in live resume mode.
		mgr.noteTurnCompleted("s-delta-full", CLAUDE_MODEL, true);

		const res = await mgr.prepareContext({
			sessionId: "s-delta-full",
			messages: combinedHistory,
			model: AGY_MODEL,
			cfg: CFG,
		});

		expect(res.messages).toBeDefined();
		// Prefix + condensed delta would exceed the budget, and the checkpoint
		// digest may be stale after pruning, so everything is condensed and the
		// returned array must fit even under a fresh replay.
		expect(res.stats.scope).toBe("full");
		expect(measureAntigravityReplayBytes(res.messages!)).toBeLessThanOrEqual(CFG.maxReplayBytes);
		expect(res.stats.afterBytes).toBe(measureAntigravityReplayBytes(res.messages!));
	});

	test("switching away and back condenses only the delta when the combined result fits", async () => {
		const mgr = new AntigravityContextManager();
		const preCheckpoint = makeToolTurn(1, {
			toolBytes: 20_000,
			provider: "antigravity-cli",
			checkpoint: true,
		});
		const claudeDelta = [
			...makeToolTurn(2, { thinkingBytes: 90_000, toolBytes: 90_000, provider: "anthropic" }),
			userMsg("back to gemini now", 50_000),
		];
		const combinedHistory = [...preCheckpoint, ...claudeDelta];

		mgr.noteTurnCompleted("s-delta", CLAUDE_MODEL, true);

		const res = await mgr.prepareContext({
			sessionId: "s-delta",
			messages: combinedHistory,
			model: AGY_MODEL,
			cfg: CFG,
		});

		expect(res.messages).toBeDefined();
		expect(res.stats.scope).toBe("delta");
		expect(res.stats.afterBytes).toBeLessThanOrEqual(CFG.maxReplayBytes);
		expect(measureAntigravityReplayBytes(res.messages!)).toBeLessThanOrEqual(CFG.maxReplayBytes);
		// Pre-checkpoint prefix is 100% intact so OMP's restore digest still matches!
		expect(JSON.stringify(res.messages!.slice(0, preCheckpoint.length))).toBe(JSON.stringify(preCheckpoint));
	});

	test("noteReplayLimitError invalidates stale checkpoint/lock and forces full retrim below tightened cap", async () => {
		const mgr = new AntigravityContextManager();
		const history = [
			...makeToolTurn(1, { toolBytes: 160_000, provider: "antigravity-cli", checkpoint: true }),
			userMsg("retry after gateway restart", 40_000),
		];

		// Suppose gateway restarted and dropped checkpoint, causing OMP to fail with 150KB error.
		const { tightenedBudget, consecutiveErrors } = mgr.noteReplayLimitError("s-err", 150_000, CFG.maxReplayBytes);
		expect(consecutiveErrors).toBe(1);
		expect(tightenedBudget).toBeLessThanOrEqual(120_000);

		const res = await mgr.prepareContext({
			sessionId: "s-err",
			messages: history,
			model: AGY_MODEL,
			cfg: CFG,
		});
		expect(res.messages).toBeDefined();
		expect(res.stats.scope).toBe("full");
		expect(measureAntigravityReplayBytes(res.messages!)).toBeLessThanOrEqual(tightenedBudget);

		// Successful turn clears error counter and forceRetrimBudget.
		mgr.noteTurnCompleted("s-err", AGY_MODEL, true);
		const nextErr = mgr.noteReplayLimitError("s-err", 150_000, CFG.maxReplayBytes);
		expect(nextErr.consecutiveErrors).toBe(1);

		// Reset clears session state completely.
		mgr.resetSession("s-err");
		expect(mgr.getPrefixLock("s-err")).toBeUndefined();
		expect(mgr.getLastStats("s-err")).toBeUndefined();
	});
});
