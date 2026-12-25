import * as fs from "node:fs";
import * as path from "node:path";
import { DECISION_LOG_PATH } from "./storage.ts";
import { type CandidateEvaluation, type Classification, type DiscoveredModel, EFFORT_LEVELS, type RouteDecision } from "./types.ts";

// Local-only JSONL log of routing decisions and task outcomes, used to judge whether the
// router picks well. One file, rotated once at 5 MB.
const MAX_BYTES = 5 * 1024 * 1024;
const EXCERPT_CHARS = 120;

export interface DecisionRecord {
	t: "route" | "override" | "escalate" | "recover" | "outcome" | "subagent" | "context_trim";
	session: string;
	at?: string;
	[key: string]: unknown;
}

const round = (value: number, digits = 2) => Number(value.toFixed(digits));

export function appendDecision(record: DecisionRecord, file = DECISION_LOG_PATH): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		try {
			if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
		} catch {
			// No log yet.
		}
		fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, { mode: 0o600 });
	} catch {
		// Logging must never break a turn.
	}
}

export function describeCandidate(c: CandidateEvaluation) {
	return {
		model: c.modelKey,
		effort: c.effort,
		int: c.intelligence,
		billing: c.billing,
		greedy: c.greedy || undefined,
		score: round(c.totalScore),
		success: round(c.successPrior),
		latencySec: round(c.estimatedLatencySec, 1),
		quota: round(c.quotaPressure),
		...(c.forecast && { forecast: c.forecast }),
	};
}

export function routeRecord(
	session: string,
	prompt: string,
	decision: RouteDecision,
	before: { model?: string; effort?: string },
	applied: boolean,
): DecisionRecord {
	const c = decision.classification;
	const text = prompt.trim().replace(/\s+/g, " ");
	return {
		t: "route",
		session,
		prompt: { chars: text.length, excerpt: text.slice(0, EXCERPT_CHARS) },
		cls: {
			d: c.difficulty,
			taskD: c.taskDifficulty,
			kind: c.kind,
			domain: c.domain,
			phase: c.phase,
			source: c.source,
			ms: c.classifierMs,
			judge: c.classifierModel,
			continued: c.continued,
			stepDown: c.stepDown,
			uncertain: c.uncertain,
			hold: c.holdCurrent || undefined,
			judgeAttempts: c.judgeAttempts,
			goal: c.goal,
			demand: c.demand,
		},
		ctx: decision.contextTokens,
		before,
		chosen: describeCandidate(decision.chosen),
		alternatives: decision.alternatives.map(describeCandidate),
		switched: decision.switchedModel,
		keptCache: decision.keptCache,
		applied,
	};
}

/** +1 when the user moved to a stronger setting than the router chose, -1 weaker, 0 unclear. */
export function overrideDirection(
	catalog: readonly DiscoveredModel[],
	from: { model?: string; effort?: string },
	to: { model?: string; effort?: string },
): number {
	if (from.model === to.model) {
		const a = EFFORT_LEVELS.indexOf(from.effort as never);
		const b = EFFORT_LEVELS.indexOf(to.effort as never);
		return a < 0 || b < 0 ? 0 : Math.sign(b - a);
	}
	const a = catalog.find((m) => m.key === from.model)?.intelligence;
	const b = catalog.find((m) => m.key === to.model)?.intelligence;
	return a === undefined || b === undefined ? 0 : Math.sign(b - a);
}

export function readDecisions(sinceMs: number, file = DECISION_LOG_PATH): DecisionRecord[] {
	const records: DecisionRecord[] = [];
	for (const name of [`${file}.1`, file]) {
		let text: string;
		try {
			text = fs.readFileSync(name, "utf8");
		} catch {
			continue;
		}
		for (const line of text.split("\n")) {
			if (!line) continue;
			try {
				const record = JSON.parse(line) as DecisionRecord;
				if (record.at && Date.parse(record.at) >= sinceMs) records.push(record);
			} catch {
				// Skip a torn line.
			}
		}
	}
	return records;
}

const tally = (values: unknown[]) => {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(String(value), (counts.get(String(value)) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1]);
};

export function formatDecisionLog(records: DecisionRecord[], days: number, file = DECISION_LOG_PATH): string {
	const routes = records.filter((r) => r.t === "route");
	if (!routes.length) return `Decision log: no routed prompts in the last ${days}d.\n${file}`;
	const pct = (n: number) => `${Math.round((n / routes.length) * 100)}%`;
	const byD = tally(routes.map((r) => (r.cls as { d: number }).d)).sort((a, b) => Number(a[0]) - Number(b[0]));
	const byModel = tally(routes.map((r) => {
		const chosen = r.chosen as { model: string; effort: string };
		return `${chosen.model.split("/").pop()}:${chosen.effort}`;
	}));
	const overrides = records.filter((r) => r.t === "override");
	const stronger = overrides.filter((r) => r.direction === 1).length;
	const weaker = overrides.filter((r) => r.direction === -1).length;
	const escalations = tally(records.filter((r) => r.t === "escalate").map((r) => r.trigger));
	const outcomes = records.filter((r) => r.t === "outcome");
	const stops = tally(outcomes.map((r) => r.stop ?? "unknown"));
	const sessions = new Set(routes.map((r) => r.session)).size;
	const switched = routes.filter((r) => r.switched).length;
	const llm = routes.filter((r) => (r.cls as { source: string }).source === "llm");
	const judgeMs = llm.map((r) => (r.cls as { ms: number }).ms).sort((a, b) => a - b);
	const median = judgeMs.length ? judgeMs[Math.floor(judgeMs.length / 2)]! : 0;
	type Attempts = NonNullable<Classification["judgeAttempts"]>;
	const judgeFailures = tally(routes
		.flatMap((r) => {
			const cls = r.cls as { judgeAttempts?: Attempts; judgeAttempt?: Attempts[number] };
			return cls.judgeAttempts ?? (cls.judgeAttempt ? [cls.judgeAttempt] : []);
		})
		.filter((a) => !a.ok)
		.map((a) => `${a.model.split("/").pop()} ${a.reason ?? "failed"}`));
	const held = routes.filter((r) => (r.cls as { hold?: boolean }).hold).length;
	const greedy = routes.filter((r) => (r.chosen as { greedy?: boolean }).greedy).length;
	const subagents = records.filter((r) => r.t === "subagent").length;
	return [
		`Decision log, last ${days}d: ${routes.length} routed prompts in ${sessions} sessions`,
		`Difficulty: ${byD.map(([d, n]) => `d${d} ${n}`).join(" · ")}`,
		`Chosen: ${byModel.slice(0, 6).map(([m, n]) => `${m} ${n}`).join(" · ")}`,
		`Model switches: ${switched} (${pct(switched)}) · classifier median ${median}ms over ${llm.length} calls`,
		`Classifier failures: ${judgeFailures.map(([f, n]) => `${f} ${n}`).join(" · ") || "none"}`,
		`Easy asides held on the current model: ${held} · greedy routes: ${greedy} · cheap subagents: ${subagents}`,
		`Changed outside the router: ${overrides.length} (stronger ${stronger}, weaker ${weaker})`,
		`Mid-task escalations: ${escalations.map(([t, n]) => `${t} ${n}`).join(" · ") || "none"}`,
		`Task endings: ${stops.map(([s, n]) => `${s} ${n}`).join(" · ") || "none"}`,
		file,
	].join("\n");
}
