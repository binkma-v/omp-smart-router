import { completeSimple } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	type Classification,
	type Difficulty,
	type DiscoveredModel,
	OUTPUT_SCALE_TOKENS,
	type OutputScale,
	type RouterConfig,
	type TaskKind,
} from "./types.ts";

const CLASSIFIER_SYSTEM_PROMPT = [
	"Rate user prompt difficulty for an AI research/coding CLI. Reply ONLY compact JSON:",
	'{"d":1-5,"k":"qa|code|research|debug|refactor","out":"s|m|l"}',
	"d=1 trivial (ack, lookup, one-liner, simple command/translation).",
	"d=2 easy (straightforward explanation, small edit, short script).",
	"d=3 moderate (multi-step code, non-trivial debugging, paper summary).",
	"d=4 hard (system design, complex bug, math/proof, experiment design).",
	"d=5 frontier (novel algorithm, deep theorem/derivation, large multi-file architecture).",
].join("\n");

const TRIVIAL_ACK_PATTERN =
	/^(ok|okay|yes|no|y|n|sure|thanks|thx|ty|continue|go ahead|done|lgtm|好的|好|行|嗯|继续|谢谢|收到|可以|没问题|测试一下|测一下)[\s!.。！?？]*$/i;

const HARD_RESEARCH_SIGNAL =
	/(prove|proof|theorem|derivation|convergence|asymptotic|architecture|kernel|triton|cuda|neuron|compiler|distributed|ablation|formal|novel|证明|推导|收敛|架构|算子|并行|编译|消融|重设计|论文实验)/i;

const CODE_SIGNAL =
	/(function|class|refactor|bug|error|traceback|stack\s*trace|compile|segfault|patch|git|sql|bash|script|写个|改一下|报错|重构|脚本)/i;

export function classifyHeuristic(
	prompt: string,
	hasImages: boolean,
	elapsedMs = 0,
): Classification {
	const trimmed = prompt.trim();
	const len = trimmed.length;

	if (!hasImages && TRIVIAL_ACK_PATTERN.test(trimmed)) {
		return {
			difficulty: 1,
			kind: "qa",
			outputScale: "s",
			expectedOutputTokens: OUTPUT_SCALE_TOKENS.s,
			classifierMs: elapsedMs,
			source: "heuristic",
		};
	}

	let difficulty: Difficulty = 2;
	let kind: TaskKind = "qa";
	let outputScale: OutputScale = "m";

	const hasHardSignal = HARD_RESEARCH_SIGNAL.test(trimmed);
	const hasCodeSignal = CODE_SIGNAL.test(trimmed);

	if (hasHardSignal) {
		kind = "research";
		difficulty = len > 280 ? 5 : 4;
		outputScale = "l";
	} else if (hasCodeSignal) {
		kind = /bug|error|traceback|报错|segfault/i.test(trimmed) ? "debug" : "code";
		difficulty = len > 450 ? 4 : len > 140 ? 3 : 2;
		outputScale = len > 250 ? "l" : "m";
	} else if (len < 60 && !hasImages) {
		difficulty = 1;
		outputScale = "s";
	} else if (len > 600 || hasImages) {
		difficulty = 3;
		outputScale = "m";
	}

	return {
		difficulty,
		kind,
		outputScale,
		expectedOutputTokens: OUTPUT_SCALE_TOKENS[outputScale],
		classifierMs: elapsedMs,
		source: "heuristic",
	};
}

function pickClassifierModel(
	catalog: readonly DiscoveredModel[],
	config: RouterConfig,
): DiscoveredModel | undefined {
	const byKey = new Map(catalog.map((m) => [m.key, m]));
	for (const key of config.classifierModels) {
		const hit = byKey.get(key);
		if (hit && hit.recentErrorPenalty < 6) return hit;
	}
	// Fallback: pick fastest available free model, otherwise fastest cheap model.
	const free = catalog
		.filter((m) => m.isFree && m.recentErrorPenalty < 6)
		.sort((a, b) => b.effectiveTps - a.effectiveTps)[0];
	if (free) return free;

	return [...catalog]
		.filter((m) => m.recentErrorPenalty < 6)
		.sort((a, b) => a.profile.quotaWeight - b.profile.quotaWeight || b.effectiveTps - a.effectiveTps)[0];
}

function parseClassifierJson(raw: string): { d: Difficulty; k: TaskKind; out: OutputScale } | undefined {
	const match = raw.match(/\{[\s\S]*?\}/);
	if (!match) return undefined;
	try {
		const parsed = JSON.parse(match[0]) as Record<string, unknown>;
		const dNum = Number(parsed.d);
		if (!Number.isInteger(dNum) || dNum < 1 || dNum > 5) return undefined;

		const rawK = String(parsed.k ?? "qa");
		const validKinds: TaskKind[] = ["qa", "code", "research", "debug", "refactor"];
		const k: TaskKind = validKinds.includes(rawK as TaskKind) ? (rawK as TaskKind) : "qa";

		const rawOut = String(parsed.out ?? "m");
		const validOut: OutputScale[] = ["s", "m", "l"];
		const out: OutputScale = validOut.includes(rawOut as OutputScale) ? (rawOut as OutputScale) : "m";

		return { d: dNum as Difficulty, k, out };
	} catch {
		return undefined;
	}
}

export async function classifyPrompt(
	prompt: string,
	hasImages: boolean,
	catalog: readonly DiscoveredModel[],
	config: RouterConfig,
	ctx: ExtensionContext,
): Promise<Classification> {
	const trimmed = prompt.trim();

	// Zero-token fast path for trivial acknowledgements.
	if (!hasImages && (trimmed.length === 0 || TRIVIAL_ACK_PATTERN.test(trimmed))) {
		return classifyHeuristic(trimmed, false, 0);
	}

	const judge = pickClassifierModel(catalog, config);
	if (!judge) {
		return classifyHeuristic(trimmed, hasImages, 0);
	}

	const started = Date.now();
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), config.classifierTimeoutMs);

	try {
		const apiKey = await ctx.modelRegistry.getApiKey(judge.model);
		if (!apiKey) {
			return classifyHeuristic(trimmed, hasImages, Date.now() - started);
		}

		// Only send a bounded excerpt so classifier prefill stays tiny (~200-400 tokens max).
		const excerpt = trimmed.length > 1200 ? `${trimmed.slice(0, 900)}\n...\n${trimmed.slice(-250)}` : trimmed;
		const meta = `[chars=${trimmed.length}, images=${hasImages ? 1 : 0}]`;

		const response = await completeSimple(
			judge.model,
			{
				systemPrompt: [CLASSIFIER_SYSTEM_PROMPT],
				messages: [{ role: "user", content: `${meta}\n${excerpt}`, timestamp: Date.now() }],
			},
			{
				apiKey,
				disableReasoning: true,
				maxTokens: 64,
				temperature: 0,
				signal: controller.signal,
			},
		);

		const text = response.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n");

		const parsed = parseClassifierJson(text);
		const elapsed = Date.now() - started;
		if (!parsed) {
			return classifyHeuristic(trimmed, hasImages, elapsed);
		}

		return {
			difficulty: parsed.d,
			kind: parsed.k,
			outputScale: parsed.out,
			expectedOutputTokens: OUTPUT_SCALE_TOKENS[parsed.out],
			classifierMs: elapsed,
			source: "llm",
			classifierModel: judge.key,
		};
	} catch {
		return classifyHeuristic(trimmed, hasImages, Date.now() - started);
	} finally {
		clearTimeout(timer);
	}
}
