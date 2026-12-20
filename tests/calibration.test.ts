import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readCalibration } from "../src/calibration.ts";

const HOUR = 3_600_000;
const now = Date.UTC(2026, 0, 20);
const at = (i: number) => now - 2 * HOUR + i * HOUR / 4;

function calibrate(seed: (db: Database) => void) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-calibration-"));
	const db = new Database(":memory:");
	try {
		db.exec(`CREATE TABLE usage_history (recorded_at INTEGER, provider TEXT, account_key TEXT,
			limit_id TEXT, window_label TEXT, used_fraction REAL, status TEXT, resets_at INTEGER);
			CREATE TABLE client_usage (recorded_at INTEGER, provider TEXT, model TEXT, cost_usd REAL, install_id TEXT);`);
		seed(db);
		// Give the read-only connection a sealed snapshot of the in-memory fixture.
		const file = path.join(dir, "agent.db");
		fs.writeFileSync(file, db.serialize());
		return readCalibration(file, now);
	} finally {
		db.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function observe(db: Database, provider: string, label: string, i: number, used: number, account = "a", limit = label) {
	db.run("INSERT INTO usage_history VALUES (?, ?, ?, ?, ?, ?, 'ok', ?)",
		[at(i), provider, account, limit, label, used, now + HOUR + (i % 2) * 2_000]);
}

function spend(db: Database, provider: string, i: number, usd: number, model = "m", install = "laptop") {
	db.run("INSERT INTO client_usage VALUES (?, ?, ?, ?, ?)", [at(i), provider, model, usd, install]);
}

function series(db: Database, provider: string, costs = [2, 2, 2], label = "5 hours") {
	observe(db, provider, label, 0, 0);
	costs.forEach((cost, i) => {
		observe(db, provider, label, i + 1, (i + 1) / 10);
		spend(db, provider, i + 1, cost);
	});
}

test("sums (previous, current] spend across machines and learns independent windows per exact model", () => {
	const result = calibrate(db => {
		spend(db, "codex", 0, 99, "outside");
		for (let i = 0; i <= 6; i++) {
			observe(db, "codex", "5 Hour", i, i / 10);
			observe(db, "codex", "7 days", i, i / 50);
			if (!i) continue;
			const model = i <= 3 ? "A-v2" : "B";
			spend(db, "codex", i - 0.5, 1, model, "desktop");
			spend(db, "codex", i, i <= 3 ? 1 : 3, model);
		}
		series(db, "other", [1, 1, 1], "7 Day");
		series(db, "unsupported", [1, 1, 1], "Monthly");
	});
	expect(Object.keys(result).sort()).toEqual(["codex/A-v2", "codex/B", "other/m"]);
	expect(result["codex/A-v2"]?.short?.fractionPerUsd).toBeCloseTo(0.05);
	expect(result["codex/A-v2"]?.weekly?.fractionPerUsd).toBeCloseTo(0.01);
	expect(result["codex/B"]?.short?.fractionPerUsd).toBeCloseTo(0.025);
	expect(result["codex/B"]?.weekly?.fractionPerUsd).toBeCloseTo(0.005);
	expect(result["other/m"]).toEqual({ weekly: { samples: 3, fractionPerUsd: 0.1 } });
});

test("uses consensus rather than a usage spike and declines noisy or sparse histories", () => {
	const result = calibrate(db => {
		series(db, "stable", [2, 2, 0.01, 2], "Weekly");
		series(db, "noisy", [1, 3, 10, 30]);
		series(db, "sparse", [2, 2]);
	});
	expect(Object.keys(result)).toEqual(["stable/m"]);
	expect(result["stable/m"]?.weekly?.samples).toBe(3);
	expect(result["stable/m"]?.weekly?.fractionPerUsd).toBeCloseTo(0.05);
});

test("does not assign ambiguous or unpriced intervals to the apparent main model", () => {
	expect(calibrate(db => {
		series(db, "accounts");
		observe(db, "accounts", "Weekly", 1, 0.1, "b");
		series(db, "limits");
		observe(db, "limits", "5 Hour", 1, 0.2, "a", "another");
		series(db, "mixed");
		spend(db, "mixed", 2, 0.01, "another", "desktop");
		series(db, "zero", [2, 0, 2]);
		series(db, "partial");
		spend(db, "partial", 2, 0);
	})).toEqual({});
});

test("rejects resets, clipping, invalid intervening observations and stale data", () => {
	expect(calibrate(db => {
		for (const p of ["reset", "expired", "full", "decrease", "flat", "old", "future", "gap"]) series(db, p);
		db.exec(`UPDATE usage_history SET resets_at = resets_at + 60000 WHERE provider = 'reset' AND recorded_at >= ${at(2)};
			UPDATE usage_history SET resets_at = ${at(3)} WHERE provider = 'expired';
			UPDATE usage_history SET used_fraction = 1 WHERE provider = 'full' AND recorded_at = ${at(3)};
			UPDATE usage_history SET used_fraction = 0.1 WHERE provider = 'decrease' AND recorded_at = ${at(3)};
			UPDATE usage_history SET used_fraction = 0.2 WHERE provider = 'flat' AND recorded_at = ${at(3)};`);
		for (const status of ["rate_limited", "exhausted"]) {
			series(db, status);
			observe(db, status, "5 hours", 1.5, 0.15);
			db.run("UPDATE usage_history SET status = ? WHERE provider = ? AND recorded_at = ?", [status, status, at(1.5)]);
		}
		for (const table of ["usage_history", "client_usage"]) {
			db.exec(`UPDATE ${table} SET recorded_at = recorded_at - ${30 * 24 * HOUR} WHERE provider = 'old';
				UPDATE ${table} SET recorded_at = recorded_at + ${3 * HOUR} WHERE provider = 'future';
				UPDATE ${table} SET recorded_at = recorded_at - ${4 * HOUR} WHERE provider = 'gap' AND recorded_at = ${at(0)};`);
		}
	})).toEqual({});
});

test("empty or absent history leaves no calibration and creates no database", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-empty-"));
	try {
		const file = path.join(dir, "agent.db");
		expect(readCalibration(file, now)).toEqual({});
		expect(fs.existsSync(file)).toBe(false);
		expect(calibrate(() => {})).toEqual({});
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
