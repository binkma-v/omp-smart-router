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
const AGY_BIN_DIR = path.join(os.homedir(), ".omp", "antigravity-cli", "bin");
export const ANTIGRAVITY_PROVIDER = "antigravity-cli";
const CURSOR_PROVIDER = "cursor";
const GROUP_FILLER: Record<string, true> = { and: true, model: true, models: true };

interface AgyUsageBucket {
	window?: string;
	remaining_fraction?: number;
	reset_time?: string;
	disabled?: boolean;
}

interface AgyUsageOutput {
	status?: string;
	command?: { data?: { groups?: { name?: string; buckets?: AgyUsageBucket[] }[] } };
}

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
		// A provider now reported per pool supersedes its cached provider-wide entry.
		if (provider !== quotaKeyProvider(provider)) delete providers[quotaKeyProvider(provider)];
	}
	return {
		...next,
		providers,
		// The served list and the providers it covers travel together.
		...(next.gatewayModelIds
			? { gatewayModelIds: next.gatewayModelIds, gatewayProviders: next.gatewayProviders }
			: { gatewayModelIds: previous.gatewayModelIds, gatewayProviders: previous.gatewayProviders }),
		allowances: next.allowances ?? previous.allowances,
		calibration: next.calibration ?? previous.calibration,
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

/**
 * Quota key for one model. Grouped quotas are stored as `${provider}:${token}+${token}`
 * (e.g. `antigravity-cli:claude+gpt`); a model belongs to the group whose token its id contains.
 * Falls back to the provider-wide key.
 */
export function quotaKeyForModel(provider: string, modelId: string, keys: Iterable<string>): string {
	if (provider === CURSOR_PROVIDER) {
		const key = `${provider}:${isCursorThirdParty(provider, modelId) ? "third-party" : "first-party"}`;
		for (const known of keys) if (known === key) return key;
		return provider;
	}
	const id = modelId.toLowerCase();
	const prefix = `${provider}:`;
	for (const key of keys) {
		if (key.startsWith(prefix) && key.slice(prefix.length).split("+").some((token) => id.includes(token))) return key;
	}
	return provider;
}

// Grok, Composer and Auto draw from Cursor's own pool; every other model is billed at list price.
const CURSOR_FIRST_PARTY = /grok|composer|^default$/i;

export function isCursorThirdParty(provider: string, modelId: string): boolean {
	return provider === CURSOR_PROVIDER && !CURSOR_FIRST_PARTY.test(modelId);
}

/** Provider of a quota key (`antigravity-cli:gemini` -> `antigravity-cli`). */
export function quotaKeyProvider(key: string): string {
	const sep = key.indexOf(":");
	return sep < 0 ? key : key.slice(0, sep);
}

/** Parse `agy usage --json`: each model group shares its own weekly and 5-hour limits. */
export function parseAntigravityUsage(rawJson: string, now = Date.now(), quiet?: LowUsageHours): QuotaSnapshot | undefined {
	let parsed: AgyUsageOutput;
	try {
		parsed = JSON.parse(rawJson) as AgyUsageOutput;
	} catch {
		return undefined;
	}
	if (parsed.status !== "SUCCESS") return undefined;
	const providers: Record<string, ProviderQuotaState> = {};
	for (const group of parsed.command?.data?.groups ?? []) {
		const tokens = (group.name?.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => !GROUP_FILLER[t]);
		if (tokens.length === 0) continue;
		const windows: QuotaWindowSnapshot[] = [];
		for (const bucket of group.buckets ?? []) {
			// A disabled bucket does not limit requests (e.g. 5h while the weekly limit is hit).
			if (bucket.disabled || !bucket.window || typeof bucket.remaining_fraction !== "number") continue;
			const resetsAt = bucket.reset_time ? Date.parse(bucket.reset_time) : Number.NaN;
			windows.push({
				id: bucket.window,
				usedFraction: 1 - bucket.remaining_fraction,
				durationMs: defaultDurationMs(bucket.window),
				resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined,
			});
		}
		const key = `${ANTIGRAVITY_PROVIDER}:${tokens.join("+")}`;
		providers[key] = computeProviderQuotaState(key, windows, now, now, quiet);
	}
	return Object.keys(providers).length > 0 ? { updatedAt: now, providers } : undefined;
}

/** Newest omp-managed Antigravity CLI on this host. */
function localAgyUsageCommand(): string[] | undefined {
	try {
		const latest = fs.readdirSync(AGY_BIN_DIR)
			.filter((version) => fs.existsSync(path.join(AGY_BIN_DIR, version, "agy")))
			.sort(new Intl.Collator(undefined, { numeric: true }).compare)
			.at(-1);
		return latest ? [path.join(AGY_BIN_DIR, latest, "agy"), "usage", "--json"] : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Antigravity group quotas from `agy usage --json`. `command` overrides the local binary
 * (e.g. an `ssh` to the host signed in to Antigravity); an empty command disables the fetch.
 */
export async function fetchAntigravityQuota(
	command: readonly string[] | undefined,
	timeoutMs = 15_000,
	quiet?: LowUsageHours,
): Promise<QuotaSnapshot | undefined> {
	const argv = command ?? localAgyUsageCommand();
	if (!argv?.length) return undefined;
	try {
		const { stdout } = await execFileAsync(argv[0]!, argv.slice(1), { timeout: timeoutMs, maxBuffer: 1024 * 1024 });
		return parseAntigravityUsage(stdout, Date.now(), quiet);
	} catch {
		return undefined;
	}
}

export function parseUsageReports(rawJson: string, now = Date.now(), quiet?: LowUsageHours): QuotaSnapshot | undefined {
	try {
		const parsed = JSON.parse(rawJson) as RawUsageOutput;
		if (!Array.isArray(parsed.reports)) return undefined;

		const providers: Record<string, ProviderQuotaState> = {};
		for (const report of parsed.reports) {
			if (!report.provider || !Array.isArray(report.limits)) continue;

			const pools = new Map<string, QuotaWindowSnapshot[]>();
			for (const lim of report.limits) {
				const used = lim.amount?.usedFraction;
				if (typeof used !== "number" || !Number.isFinite(used)) continue;
				const winId = lim.window?.id ?? lim.id ?? "window";
				// Cursor's two pools share a window id and only differ by limit id.
				const key = report.provider !== CURSOR_PROVIDER ? report.provider
					: `${report.provider}:${lim.id?.endsWith("-api") ? "third-party" : "first-party"}`;
				const windows = pools.get(key) ?? [];
				pools.set(key, windows);
				windows.push({
					id: winId,
					usedFraction: used,
					durationMs: lim.window?.durationMs ?? defaultDurationMs(winId),
					resetsAt: lim.window?.resetsAt,
					status: lim.status,
				});
			}

			for (const [key, windows] of pools) {
				providers[key] = computeProviderQuotaState(key, windows, report.fetchedAt ?? now, now, quiet);
			}
		}

		return {
			updatedAt: parsed.generatedAt ?? now,
			providers,
		};
	} catch {
		return undefined;
	}
}

export interface GatewayConfig {
	endpoint: GatewayEndpoint;
	/** models.yml providers that reach `endpoint` (`transport: pi-native`). */
	providers: string[];
}

/**
 * Detect the oh-my-pi auth-gateway (`transport: pi-native`) from `~/.omp/agent/models.yml` (YAML or JSON,
 * anchors and aliases included) so remote gateway clients can read `/v1/usage` and `/v1/models` directly.
 * The first pi-native provider names the endpoint; every provider on that endpoint is reported.
 */
export function detectGateway(modelsFileContent?: string): GatewayConfig | undefined {
	let content = modelsFileContent;
	if (content === undefined) {
		try {
			content = fs.readFileSync(MODELS_YML_PATH, "utf8");
		} catch {
			return undefined;
		}
	}
	let parsed: { providers?: Record<string, { baseUrl?: unknown; transport?: unknown; apiKey?: unknown } | null> } | null;
	try {
		parsed = Bun.YAML.parse(content) as typeof parsed;
	} catch {
		return undefined;
	}

	let endpoint: GatewayEndpoint | undefined;
	const providers: string[] = [];
	for (const [name, p] of Object.entries(parsed?.providers ?? {})) {
		if (p?.transport !== "pi-native" || typeof p.baseUrl !== "string" || typeof p.apiKey !== "string") continue;
		const baseUrl = p.baseUrl.replace(/\/+$/, "");
		endpoint ??= { baseUrl, apiKey: p.apiKey };
		if (baseUrl === endpoint.baseUrl) providers.push(name);
	}
	return endpoint && { endpoint, providers };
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
	const gateway = detectGateway();
	if (gateway) {
		const [fromGw, modelIds] = await Promise.all([
			fetchQuotaFromGateway(gateway.endpoint, timeoutMs, quiet),
			fetchGatewayModelIds(gateway.endpoint, timeoutMs),
		]);
		const served = modelIds ? { gatewayModelIds: modelIds, gatewayProviders: gateway.providers } : {};
		if (fromGw) {
			return { ...fromGw, ...served };
		}
		if (modelIds) {
			return { updatedAt: Date.now(), providers: {}, ...served };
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
			// Reported per pool instead (`cursor:first-party`), and those keys are listed themselves.
			if (Object.keys(snapshot.providers).some((key) => key.startsWith(`${provider}:`))) continue;
			lines.push(`  ${provider.padEnd(22)} unavailable -> neutral 1.00x (rate-limit backoff still active)`);
		} else {
			const fresh = computeProviderQuotaState(provider, state.windows, state.fetchedAt, now, quiet);
			lines.push(`  ${provider.padEnd(22)} ${fresh.summary}`);
		}
	}
	return lines.join("\n");
}
