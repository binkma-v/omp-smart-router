import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

type Window = "short" | "weekly";
type Estimate = { fractionPerUsd: number; samples: number };
export type Calibration = Record<string, Partial<Record<Window, Estimate>>>;

const HOUR = 3_600_000;
const LOOKBACK = 14 * 24 * HOUR;
const MAX_GAP = 3 * HOUR;
const RESET_JITTER = 5_000;

// Resolve attribution before reading spend: client_usage has no account or limit ID.
// Keep bad observations in the sequence as barriers, not gaps to interpolate across.
const HISTORY = `
	WITH recent AS (
		SELECT provider, account_key, limit_id, recorded_at, resets_at,
			CASE
				WHEN lower(trim(window_label)) IN ('5 hour', '5 hours', '5h') THEN 'short'
				WHEN lower(trim(window_label)) IN ('7 day', '7 days', '7d', 'weekly') THEN 'weekly'
			END AS kind,
			CASE WHEN status IN ('ok', 'warning') AND used_fraction >= 0 AND used_fraction < 1
				THEN used_fraction END AS used
		FROM usage_history WHERE recorded_at BETWEEN ? AND ?
	), eligible AS (
		SELECT provider, kind FROM recent
		WHERE provider IN (SELECT provider FROM recent GROUP BY provider HAVING count(DISTINCT account_key) = 1)
		GROUP BY provider, kind HAVING count(DISTINCT limit_id) = 1
	)
	SELECT provider, limit_id, recorded_at, resets_at, eligible.kind,
		CASE WHEN count(*) = 1 THEN used END AS used
	FROM recent LEFT JOIN eligible USING (provider, kind)
	GROUP BY provider, limit_id, recorded_at
	ORDER BY provider, limit_id, recorded_at`;

type Observation = {
	provider: string;
	limit_id: string;
	recorded_at: number;
	resets_at: number | null;
	kind: Window | null;
	used: number | null;
};

// Include every machine and every row, even unpriced ones, when checking attribution.
const SPEND = `
	SELECT min(model) AS model, sum(cost_usd) AS usd FROM client_usage
	WHERE provider = ? AND recorded_at > ? AND recorded_at <= ?
	HAVING min(model) = max(model) AND min(model) <> '' AND count(model) = count(*)
		AND min(cost_usd) > 0 AND count(cost_usd) = count(*)`;

function median(sorted: number[]) {
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function estimate(rates: number[]): Estimate | undefined {
	if (rates.length < 3) return;
	rates.sort((a, b) => a - b);
	const center = median(rates);
	// Quota reports are rounded and can include unrelated usage. Require a
	// two-thirds consensus within a factor of 1.5; report only supporting samples.
	const consistent = rates.filter(rate => rate >= center / 1.5 && rate <= center * 1.5);
	if (consistent.length < 3 || consistent.length * 3 < rates.length * 2) return;
	return { fractionPerUsd: median(consistent), samples: consistent.length };
}

export function readCalibration(path: string, now: number): Calibration {
	if (!existsSync(path)) return {};
	const db = new Database(path, { readonly: true });
	const rates = new Map<string, Partial<Record<Window, number[]>>>();
	try {
		if (!db.query(`SELECT count(*) FROM sqlite_schema WHERE type = 'table'
			AND name IN ('usage_history', 'client_usage') HAVING count(*) = 2`).get()) return {};
		const history = db.query<Observation, [number, number]>(HISTORY);
		const spend = db.query<{ model: string; usd: number }, [string, number, number]>(SPEND);
		let last: Observation | undefined;
		for (const row of history.iterate(now - LOOKBACK, now)) {
			const prev = last;
			last = row;
			if (!prev || !row.kind || prev.kind !== row.kind || prev.provider !== row.provider || prev.limit_id !== row.limit_id ||
				row.used === null || prev.used === null || row.used <= prev.used || row.recorded_at - prev.recorded_at > MAX_GAP ||
				row.resets_at === null || prev.resets_at === null || Math.min(row.resets_at, prev.resets_at) <= row.recorded_at ||
				Math.abs(row.resets_at - prev.resets_at) > RESET_JITTER) continue;
			const cost = spend.get(row.provider, prev.recorded_at, row.recorded_at);
			if (!cost) continue;
			const rate = (row.used - prev.used) / cost.usd;
			if (!Number.isFinite(rate) || rate <= 0) continue;
			const key = `${row.provider}/${cost.model}`;
			let samples = rates.get(key);
			if (!samples) {
				samples = {};
				rates.set(key, samples);
			}
			(samples[row.kind] ??= []).push(rate);
		}
	} finally {
		db.close();
	}
	const result: Calibration = {};
	for (const [key, windows] of rates) {
		for (const kind of ["short", "weekly"] as const) {
			const samples = windows[kind];
			const value = samples && estimate(samples);
			if (value) (result[key] ??= {})[kind] = value;
		}
	}
	return result;
}
