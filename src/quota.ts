import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ProviderQuotaState, QuotaSnapshot, QuotaWindowSnapshot } from "./types.ts";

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

function evaluateWindowPressure(w: QuotaWindowSnapshot, now: number): { pressure: number; exhausted: boolean } {
	// If the reset timestamp has already passed, the window has refilled.
	if (w.resetsAt && w.resetsAt <= now) {
		return { pressure: 1.0, exhausted: false };
	}

	const u = Math.max(0, Math.min(1, w.usedFraction));
	const r = 1 - u;

	if (u >= EXHAUSTED_THRESHOLD || w.status === "exhausted" || w.status === "rate_limited") {
		return { pressure: 6.0, exhausted: true };
	}

	const duration = w.durationMs > 0 ? w.durationMs : defaultDurationMs(w.id);
	const leftMs = w.resetsAt ? Math.max(0, w.resetsAt - now) : duration * 0.5;
	const tau = Math.max(0, Math.min(1, leftMs / duration)); // fraction of window time remaining
	const elapsed = 1 - tau;
	const id = w.id.toLowerCase();

	if (id.includes("5h")) {
		// Short-horizon spike protection; relaxes as reset approaches.
		if (u <= 0.45) return { pressure: 1.0, exhausted: false };
		const excess = (u - 0.45) / 0.55;
		const timeFactor = Math.sqrt(Math.max(0.05, tau));
		return { pressure: 1 + excess * excess * 2.8 * timeFactor, exhausted: false };
	}

	if (id.includes("7d") || id.includes("week")) {
		// Weekly pacing: avoid false alarms right after reset (u < 0.35),
		// penalize sustained fast burn or running low (<35% left).
		const paceDeficit = u >= 0.35 ? Math.max(0, u - elapsed) : 0;
		const lowRemainingBoost = u > 0.65 ? Math.pow((u - 0.65) / 0.35, 1.6) * 1.4 : 0;

		if (paceDeficit > 0.08 || lowRemainingBoost > 0) {
			return { pressure: 1 + paceDeficit * 2.4 + lowRemainingBoost, exhausted: false };
		}

		// Expiring surplus: plenty of unused weekly quota about to reset soon -> gentle discount.
		if (r >= 0.25 && tau <= 0.15 && r > tau + 0.15) {
			const discount = Math.max(0.62, 1 - (r - tau) * 0.6);
			return { pressure: discount, exhausted: false };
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
		const res = evaluateWindowPressure(w, now);
		if (res.exhausted) exhausted = true;
		if (res.pressure > maxPressure) maxPressure = res.pressure;
		if (res.pressure < minPressure) minPressure = res.pressure;

		const pct = Math.round(Math.max(0, Math.min(1, w.usedFraction)) * 100);
		const resetStr = w.resetsAt ? ` (resets ${formatResetDuration(w.resetsAt - now)})` : "";
		parts.push(`${w.id}:${pct}%${resetStr}`);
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

export function parseUsageReports(rawJson: string, now = Date.now()): QuotaSnapshot | undefined {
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
		const snap = parseUsageReports(text, Date.now());
		return snap && Object.keys(snap.providers).length > 0 ? snap : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export async function fetchQuotaSnapshot(timeoutMs = 4000): Promise<QuotaSnapshot | undefined> {
	// 1. Prefer auth-gateway `/v1/usage` + `/v1/models` in parallel (fast ~30ms HTTP GET).
	const gateway = detectGatewayEndpoint();
	if (gateway) {
		const [fromGw, modelIds] = await Promise.all([
			fetchQuotaFromGateway(gateway, timeoutMs),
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
		return parseUsageReports(stdout, Date.now());
	} catch {
		return undefined;
	}
}

export function formatQuotaReport(
	snapshot: QuotaSnapshot,
	allowedProviders: readonly string[],
	now = Date.now(),
): string {
	const ageSec = snapshot.updatedAt > 0 ? Math.max(0, Math.round((now - snapshot.updatedAt) / 1000)) : -1;
	const header =
		ageSec >= 0 ? `Provider Quotas (updated ${ageSec}s ago):` : "Provider Quotas (not fetched yet):";

	const lines = [header];
	for (const provider of allowedProviders) {
		const state = snapshot.providers[provider];
		if (!state) {
			lines.push(`  ${provider.padEnd(16)} unavailable -> neutral 1.00x (rate-limit backoff still active)`);
		} else {
			const fresh = computeProviderQuotaState(provider, state.windows, state.fetchedAt, now);
			lines.push(`  ${provider.padEnd(16)} ${fresh.summary}`);
		}
	}
	return lines.join("\n");
}
