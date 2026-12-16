import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ProviderQuotaState, QuotaSnapshot, QuotaWindowSnapshot, LowUsageHours } from "./types.ts";

const execFileAsync = promisify(execFile);

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const EXHAUSTED_THRESHOLD = 0.96;
const MODELS_YML_PATH = path.join(os.homedir(), ".omp", "agent", "models.yml");

interface RawUsageLimit {
	id?: string;
	window?: {
		id?: string;
		durationMs?: number;
		resetsAt?: number;
	};
	amount?: {
		usedFraction?: number;
	};
	status?: string;
}

interface RawUsageReport {
	provider?: string;
	fetchedAt?: number;
	limits?: RawUsageLimit[];
}

interface RawUsageOutput {
	generatedAt?: number;
	reports?: RawUsageReport[];
}

export interface GatewayEndpoint {
	baseUrl: string;
	apiKey: string;
}

function defaultDurationMs(windowId: string): number {
	const id = windowId.toLowerCase();
	if (id.includes("5h")) return 5 * HOUR_MS;
	if (id.includes("7d") || id.includes("week")) return 7 * DAY_MS;
	if (id.includes("month") || id.includes("30d")) return 30 * DAY_MS;
	return 24 * HOUR_MS;
}

// Walk local clock hours so a UTC gateway and the user's laptop agree across DST.
function weightedWindowTime(start: number, reset: number, now: number, quiet: LowUsageHours) {
	const { timeZone, startHour, endHour, weight } = quiet;
	if (typeof timeZone !== "string" || startHour === endHour ||
		!Number.isFinite(weight) || weight < 0 || weight > 1 ||
		![startHour, endHour].every(h => Number.isInteger(h) && h >= 0 && h < 24)) return;
	let clock: Intl.DateTimeFormat;
	try {
		clock = new Intl.DateTimeFormat("en-US", {
			timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
		});
	} catch {
		return;
	}
	let total = 0;
	let left = 0;
	const length = (endHour - startHour + 24) % 24;
	for (let t = start; t < reset;) {
		const parts = clock.formatToParts(t);
		const hour = Number(parts.find(p => p.type === "hour")!.value);
		const minute = Number(parts.find(p => p.type === "minute")!.value);
		const next = Math.min(reset, t + (60 - minute) * 60_000 - t % 60_000);
		const rate = (hour - startHour + 24) % 24 < length ? weight : 1;
		total += (next - t) * rate;
		left += Math.max(0, next - Math.max(now, t)) * rate;
		t = next;
	}
	return { total, left };
}

// Retain one observation per hour, separately for each provider and reset cycle.
export function trackQuotaUsage(previous: QuotaSnapshot, next: QuotaSnapshot, quiet?: LowUsageHours): QuotaSnapshot {
	const providers = { ...previous.providers };
	for (const [provider, state] of Object.entries(next.providers)) {
		const old = previous.providers[provider];
		if (old && old.fetchedAt > state.fetchedAt) continue;
		const windows = state.windows.map(w => {
			if (!w.resetsAt || w.durationMs < DAY_MS) return w;
			const prior = old?.windows.find(p => p.id === w.id && p.durationMs === w.durationMs &&
				p.resetsAt && Math.abs(p.resetsAt - w.resetsAt!) < 60_000);
			if (!prior || prior.usedFraction > w.usedFraction) return w;
			const samples = (prior.samples ?? []).filter(p => p.at >= state.fetchedAt - DAY_MS);
			if (old.fetchedAt >= state.fetchedAt - DAY_MS &&
				(!samples.length || old.fetchedAt - samples[samples.length - 1]!.at >= HOUR_MS)) {
				samples.push({ at: old.fetchedAt, used: prior.usedFraction });
			}
			return { ...w, samples };
		});
		providers[provider] = computeProviderQuotaState(provider, windows, state.fetchedAt, Date.now(), quiet);
	}
	return {
		...next,
		providers,
		gatewayModelIds: next.gatewayModelIds ?? previous.gatewayModelIds,
		allowances: next.allowances ?? previous.allowances,
	};
}

function evaluateWindowPressure(w: QuotaWindowSnapshot, now: number, fetchedAt: number, quiet?: LowUsageHours):
	{ pressure: number; exhausted: boolean; weightedMs?: number } {
	// If the reset timestamp has already passed, the window has refilled.
	if (w.resetsAt && w.resetsAt <= now) {
		return { pressure: 1.0, exhausted: false };
	}

	const u = Math.max(0, Math.min(1, w.usedFraction));
	const r = 1 - u;

	if (u >= 1 || w.status === "exhausted" || w.status === "rate_limited") {
		return { pressure: 6.0, exhausted: true };
	}

	const duration = w.durationMs > 0 ? w.durationMs : defaultDurationMs(w.id);
	const leftMs = w.resetsAt ? Math.max(0, w.resetsAt - now) : duration * 0.5;
	const id = w.id.toLowerCase();
	const validReset = w.resetsAt && leftMs <= duration ? w.resetsAt : undefined;
	const active = quiet && validReset && duration <= 32 * DAY_MS
		? weightedWindowTime(validReset - duration, validReset, now, quiet) : undefined;
	const remainingTime = active?.total ? active.left / active.total : Math.min(1, leftMs / duration);

	if (id.includes("5h")) {
		// A full short window may sit entirely inside the low-usage period.
		const demand = active ? active.left / duration : remainingTime;
		if (u >= EXHAUSTED_THRESHOLD) return { pressure: 6, exhausted: true, weightedMs: active?.left };
		const excess = Math.max(0, (u - 0.45) / 0.55);
		const pressure = 1 + excess * excess * 2.8 * Math.sqrt(Math.max(0, demand - r));
		return { pressure, exhausted: false, weightedMs: active?.left };
	}

	const weekly = id.includes("7d") || id.includes("week");
	if (validReset) {
		// Blend recent consumption with a six-hour prior at the sustainable rate.
		// A short burst or a single idle sample should not dictate a whole week.
		let demand = remainingTime;
		const sample = w.samples?.[0];
		if (sample && fetchedAt > sample.at && now - fetchedAt <= HOUR_MS && fetchedAt - sample.at <= DAY_MS && sample.used <= u) {
			const elapsed = (quiet && duration <= 32 * DAY_MS
				? weightedWindowTime(sample.at, fetchedAt, sample.at, quiet)?.total : undefined) ?? fetchedAt - sample.at;
			const prior = 6 * HOUR_MS;
			const rate = ((u - sample.used) * (active?.total ?? duration) + prior) / (elapsed + prior);
			demand *= Math.max(0.5, Math.min(3, rate));
		}
		const deficit = demand - r;
		// Keep the reserve when it will be needed. Release surplus near a known reset.
		if (u >= EXHAUSTED_THRESHOLD && deficit >= 0) return { pressure: 6, exhausted: true, weightedMs: active?.left };
		const urgency = Math.max(0, Math.min(1, (0.35 - remainingTime) / 0.15));
		const surplus = Math.max(0, -deficit) / r;
		const penalty = u >= (weekly ? 0.35 : 0.45) ? (weekly ? 2.4 : 1.4) * Math.max(0, deficit - 0.02) : 0;
		const pressure = 1 + penalty - urgency * Math.min(0.65, surplus);
		return { pressure, exhausted: false, weightedMs: active?.left };
	}

	if (u >= EXHAUSTED_THRESHOLD) return { pressure: 6, exhausted: true };

	const elapsed = 1 - remainingTime;
	if (weekly) {
		// Missing or inconsistent reset: no expiry discount.
		const paceDeficit = u >= 0.35 ? Math.max(0, u - elapsed) : 0;
		const lowRemainingBoost = u > 0.65 ? Math.pow((u - 0.65) / 0.35, 1.6) * 1.4 : 0;

		if (paceDeficit > 0.08 || lowRemainingBoost > 0) {
			return { pressure: 1 + paceDeficit * 2.4 + lowRemainingBoost, exhausted: false };
		}

		return { pressure: 1.0, exhausted: false };
	}

	// Monthly or other longer window: softer pacing curve, ignore early-month burstiness (u < 0.45).
	const paceDeficit = u >= 0.45 ? Math.max(0, u - elapsed) : 0;
	const lowRemainingBoost = u > 0.75 ? Math.pow((u - 0.75) / 0.25, 1.5) * 1.1 : 0;
	if (paceDeficit > 0.1 || lowRemainingBoost > 0) {
		return { pressure: 1 + paceDeficit * 1.4 + lowRemainingBoost, exhausted: false };
	}
	return { pressure: 1.0, exhausted: false };
}

function formatResetDuration(ms: number): string {
	if (ms <= 0) return "now";
	const hours = ms / HOUR_MS;
	if (hours < 1) return `${Math.max(1, Math.round(ms / 60_000))}m`;
	if (hours < 48) return `${hours.toFixed(1)}h`;
	return `${(hours / 24).toFixed(1)}d`;
}

export function computeProviderQuotaState(
	provider: string,
	windows: QuotaWindowSnapshot[],
	fetchedAt: number,
	now = Date.now(),
	quiet?: LowUsageHours,
): ProviderQuotaState {
	if (windows.length === 0) {
		return {
			provider,
			fetchedAt,
			windows: [],
			pressureMultiplier: 1.0,
			exhausted: false,
			summary: "unavailable (neutral 1.00x)",
		};
	}

	let maxPressure = 1.0;
	let minPressure = 1.0;
	let exhausted = false;

	const parts: string[] = [];
	for (const w of windows) {
		const res = evaluateWindowPressure(w, now, fetchedAt, quiet);
		if (res.exhausted) exhausted = true;
		if (res.pressure > maxPressure) maxPressure = res.pressure;
		if (res.pressure < minPressure) minPressure = res.pressure;

		const pct = Math.round(Math.max(0, Math.min(1, w.usedFraction)) * 100);
		const resetStr = w.resetsAt ? ` (resets ${formatResetDuration(w.resetsAt - now)})` : "";
		const active = res.weightedMs === undefined ? "" : ` [${(res.weightedMs / HOUR_MS).toFixed(1)}h equivalent]`;
		parts.push(`${w.id}:${pct}%${resetStr}${active}`);
	}

	const pressureMultiplier = exhausted ? 6.0 : maxPressure > 1.0 ? maxPressure : minPressure;

	return {
		provider,
		fetchedAt,
		windows,
		pressureMultiplier: Number(pressureMultiplier.toFixed(2)),
		exhausted,
		summary: `${parts.join(", ")} -> ${exhausted ? "EXHAUSTED" : `${pressureMultiplier.toFixed(2)}x`}`,
	};
}

export function parseUsageReports(rawJson: string, now = Date.now(), quiet?: LowUsageHours): QuotaSnapshot | undefined {
	try {
		const parsed = JSON.parse(rawJson) as RawUsageOutput;
		if (!Array.isArray(parsed.reports)) return undefined;

		const providers: Record<string, ProviderQuotaState> = {};
		for (const report of parsed.reports) {
			if (!report.provider || !Array.isArray(report.limits)) continue;

			const windows: QuotaWindowSnapshot[] = [];
			for (const lim of report.limits) {
				const used = lim.amount?.usedFraction;
				if (typeof used !== "number" || !Number.isFinite(used)) continue;
				const winId = lim.window?.id ?? lim.id ?? "window";
				windows.push({
					id: winId,
					usedFraction: used,
					durationMs: lim.window?.durationMs ?? defaultDurationMs(winId),
					resetsAt: lim.window?.resetsAt,
					status: lim.status,
				});
			}

			providers[report.provider] = computeProviderQuotaState(
				report.provider,
				windows,
				report.fetchedAt ?? now,
				now,
				quiet,
			);
		}

		return {
			updatedAt: parsed.generatedAt ?? now,
			providers,
		};
	} catch {
		return undefined;
	}
}

/**
 * Detect an oh-my-pi auth-gateway (`transport: pi-native`) endpoint from `~/.omp/agent/models.yml`
 * (supports both YAML and JSON forms) so remote gateway clients can read `/v1/usage` directly.
 */
export function detectGatewayEndpoint(modelsFileContent?: string): GatewayEndpoint | undefined {
	let content = modelsFileContent;
	if (content === undefined) {
		try {
			if (!fs.existsSync(MODELS_YML_PATH)) return undefined;
			content = fs.readFileSync(MODELS_YML_PATH, "utf8");
		} catch {
			return undefined;
		}
	}

	const trimmed = content.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as {
				providers?: Record<string, { baseUrl?: string; transport?: string; apiKey?: string }>;
			};
			for (const p of Object.values(parsed.providers ?? {})) {
				if (p?.transport === "pi-native" && p.baseUrl && p.apiKey) {
					return { baseUrl: p.baseUrl.replace(/\/+$/, ""), apiKey: p.apiKey };
				}
			}
		} catch {
			return undefined;
		}
		return undefined;
	}

	// Lightweight YAML scan for the first `pi-native` provider block.
	let baseUrl: string | undefined;
	let apiKey: string | undefined;
	let isPiNative = false;

	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "");
		if (/^\s{2}[a-zA-Z0-9_-]+:\s*$/.test(line)) {
			if (isPiNative && baseUrl && apiKey) {
				return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey };
			}
			baseUrl = undefined;
			apiKey = undefined;
			isPiNative = false;
			continue;
		}
		const kv = line.match(/^\s+(baseUrl|transport|apiKey):\s*["']?([^"'\s]+)["']?\s*$/);
		if (!kv) continue;
		if (kv[1] === "baseUrl") baseUrl = kv[2];
		else if (kv[1] === "apiKey") apiKey = kv[2];
		else if (kv[1] === "transport" && kv[2] === "pi-native") isPiNative = true;
	}

	if (isPiNative && baseUrl && apiKey) {
		return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey };
	}
	return undefined;
}

async function fetchGatewayModelIds(
	endpoint: GatewayEndpoint,
	timeoutMs: number,
): Promise<string[] | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(`${endpoint.baseUrl}/v1/models`, {
			headers: { Authorization: `Bearer ${endpoint.apiKey}` },
			signal: controller.signal,
		});
		if (!res.ok) return undefined;
		const parsed = (await res.json()) as { data?: Array<{ id?: unknown }> };
		if (!Array.isArray(parsed.data)) return undefined;
		const ids = parsed.data
			.map((item) => (typeof item?.id === "string" ? item.id : undefined))
			.filter((id): id is string => Boolean(id));
		return ids.length > 0 ? ids : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

async function fetchQuotaFromGateway(
	endpoint: GatewayEndpoint,
	timeoutMs: number,
	quiet?: LowUsageHours,
): Promise<QuotaSnapshot | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(`${endpoint.baseUrl}/v1/usage`, {
			headers: { Authorization: `Bearer ${endpoint.apiKey}` },
			signal: controller.signal,
		});
		if (!res.ok) return undefined;
		const text = await res.text();
		const snap = parseUsageReports(text, Date.now(), quiet);
		return snap && Object.keys(snap.providers).length > 0 ? snap : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export async function fetchQuotaSnapshot(timeoutMs = 4000, quiet?: LowUsageHours): Promise<QuotaSnapshot | undefined> {
	// 1. Prefer auth-gateway `/v1/usage` + `/v1/models` in parallel (fast ~30ms HTTP GET).
	const gateway = detectGatewayEndpoint();
	if (gateway) {
		const [fromGw, modelIds] = await Promise.all([
			fetchQuotaFromGateway(gateway, timeoutMs, quiet),
			fetchGatewayModelIds(gateway, timeoutMs),
		]);
		if (fromGw) {
			return { ...fromGw, gatewayModelIds: modelIds };
		}
		if (modelIds) {
			return { updatedAt: Date.now(), providers: {}, gatewayModelIds: modelIds };
		}
	}


	// 2. Fallback to local `omp usage --json --no-extensions` for direct-OAuth / local auth-broker hosts.
	try {
		const env = { ...process.env };
		delete env.BUN_BE_BUN;
		const bin = path.basename(process.execPath) === "omp" ? process.execPath : "omp";
		const { stdout } = await execFileAsync(bin, ["usage", "--json", "--no-extensions"], {
			timeout: timeoutMs,
			maxBuffer: 2 * 1024 * 1024,
			env,
		});
		return parseUsageReports(stdout, Date.now(), quiet);
	} catch {
		return undefined;
	}
}

export function formatQuotaReport(
	snapshot: QuotaSnapshot,
	allowedProviders: readonly string[],
	now = Date.now(),
	quiet?: LowUsageHours,
): string {
	const ageSec = snapshot.updatedAt > 0 ? Math.max(0, Math.round((now - snapshot.updatedAt) / 1000)) : -1;
	const header =
		ageSec >= 0 ? `Provider Quotas (updated ${ageSec}s ago):` : "Provider Quotas (not fetched yet):";

	const lines = [header];
	if (allowedProviders.length === 0) {
		lines.push("  (no providers discovered yet)");
		return lines.join("\n");
	}
	for (const provider of allowedProviders) {
		const state = snapshot.providers[provider];
		if (!state) {
			lines.push(`  ${provider.padEnd(16)} unavailable -> neutral 1.00x (rate-limit backoff still active)`);
		} else {
			const fresh = computeProviderQuotaState(provider, state.windows, state.fetchedAt, now, quiet);
			lines.push(`  ${provider.padEnd(16)} ${fresh.summary}`);
		}
	}
	return lines.join("\n");
}
