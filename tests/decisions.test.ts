import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { appendDecision, formatDecisionLog, overrideDirection, readDecisions } from "../src/decisions.ts";
import type { DiscoveredModel } from "../src/types.ts";

describe("decision log", () => {
	test("appends, reads back by time window, and summarizes", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-log-"));
		const file = path.join(dir, "decisions.jsonl");
		const chosen = (model: string, effort: string) => ({ model, effort });
		appendDecision({ t: "route", session: "a", cls: { d: 4, source: "llm", ms: 2000, judgeAttempts: [
			{ model: "p/primary", ok: false, reason: "timeout" }, { model: "p/haiku", ok: true },
		] }, chosen: chosen("x/hydrogen", "high"), switched: true }, file);
		appendDecision({ t: "route", session: "a", cls: { d: 1, source: "heuristic", ms: 0,
			judgeAttempt: { model: "p/haiku", ok: false, reason: "error" },
		}, chosen: chosen("x/muse", "max"), switched: false }, file);
		appendDecision({ t: "override", session: "a", direction: 1 }, file);
		appendDecision({ t: "escalate", session: "a", trigger: "context_growth" }, file);
		appendDecision({ t: "outcome", session: "a", stop: "aborted" }, file);
		fs.appendFileSync(file, "{torn");
		appendDecision({ t: "route", session: "b", at: "2020-01-01T00:00:00.000Z", cls: { d: 5 }, chosen: chosen("x/old", "low") }, file);

		const records = readDecisions(Date.now() - 86_400_000, file);
		expect(records.map((r) => r.t)).toEqual(["route", "route", "override", "escalate", "outcome"]);
		const summary = formatDecisionLog(records, 1, file);
		expect(summary).toContain("2 routed prompts in 1 sessions");
		expect(summary).toContain("d1 1 · d4 1");
		expect(summary).toContain("Model switches: 1 (50%)");
		expect(summary).toContain("stronger 1, weaker 0");
		expect(summary).toContain("context_growth 1");
		expect(summary).toContain("aborted 1");
		expect(summary).toContain("Classifier failures: primary timeout 1 · haiku error 1");
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		fs.rmSync(dir, { recursive: true });
	});

	test("ranks a manual change against the router's choice", () => {
		const catalog = [
			{ key: "p/weak", intelligence: 40 },
			{ key: "p/strong", intelligence: 59 },
		] as DiscoveredModel[];
		expect(overrideDirection(catalog, { model: "p/weak", effort: "max" }, { model: "p/strong", effort: "low" })).toBe(1);
		expect(overrideDirection(catalog, { model: "p/strong", effort: "high" }, { model: "p/strong", effort: "medium" })).toBe(-1);
		expect(overrideDirection(catalog, { model: "p/strong" }, { model: "p/unknown" })).toBe(0);
	});
});
