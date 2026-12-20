import { type Calibration, readCalibration } from "./calibration.ts";
import { BROKER_DB_PATH } from "./storage.ts";
import type { QuotaSnapshot } from "./types.ts";

export const RATE_REFRESH_MS = 60 * 60_000;
export type RateSnapshot = NonNullable<QuotaSnapshot["calibration"]>;

export async function loadRates(url?: string, fetchFn: typeof fetch = fetch): Promise<RateSnapshot> {
	const fetchedAt = Date.now();
	if (!url) return { source: "local", fetchedAt, models: readCalibration(BROKER_DB_PATH, fetchedAt) };
	const res = await fetchFn(url, { redirect: "error", signal: AbortSignal.timeout(4000) });
	if (!res.ok) throw new Error(`Quota calibration HTTP ${res.status}`);
	const data = await res.json() as { models: Calibration; fetchedAt: number };
	if (!Number.isFinite(data.fetchedAt) || data.fetchedAt > fetchedAt + 60_000 ||
		fetchedAt - data.fetchedAt > 2 * RATE_REFRESH_MS || !data.models || typeof data.models !== "object" || Array.isArray(data.models)) {
		throw new Error("Invalid or stale quota calibration");
	}
	const models: Calibration = Object.create(null);
	for (const [key, rates] of Object.entries(data.models)) {
		if (!key.includes("/")) continue;
		for (const window of ["short", "weekly"] as const) {
			const rate = rates?.[window];
			if (!rate || !Number.isInteger(rate.samples) || rate.samples < 3 ||
				!Number.isFinite(rate.fractionPerUsd) || rate.fractionPerUsd <= 0) continue;
			(models[key] ??= {})[window] = { samples: rate.samples, fractionPerUsd: rate.fractionPerUsd };
		}
	}
	return { source: url, fetchedAt, models };
}
