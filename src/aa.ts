import { leaderboardStrengths, type WebStrengths } from "./aa-web.ts";
import type { AaModelEntry, AaSnapshot, CapabilityKey } from "./types.ts";

export const AA_MODELS_URL = "https://artificialanalysis.ai/api/v2/language/models";
export const AA_FREE_MODELS_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
export const AA_REFRESH_MS = 24 * 60 * 60 * 1000;
const MAX_PAGES = 50;

/** AA evaluation field -> capability dimension. */
const FIELD_MAP: Record<string, CapabilityKey> = {
	artificial_analysis_intelligence_index: "general",
	artificial_analysis_coding_index: "coding",
	artificial_analysis_agentic_index: "agentic",
	artificial_analysis_finance_and_accounting_index: "finance",
	artificial_analysis_strategy_and_ops_index: "strategy",
	artificial_analysis_legal_index: "legal",
	artificial_analysis_healthcare_and_medical_index: "healthcare",
	artificial_analysis_engineering_index: "engineering",
	artificial_analysis_economics_index: "economics",
	artificial_analysis_multilingual_index: "multilingual",
};

const LEADERBOARD = "https://artificialanalysis.ai/leaderboards/models";

/**
 * Extract AA model entries from one API page payload.
 * Tolerates the documented shapes: a bare array, or { data | models: [...] }.
 */
export function parseAaPage(payload: unknown): Array<AaModelEntry & { slug: string }> {
	if (!payload || typeof payload !== "object") return [];
	const list = Array.isArray(payload) ? payload
		: "data" in payload && Array.isArray(payload.data) ? payload.data
		: "models" in payload && Array.isArray(payload.models) ? payload.models : [];
	const out: (AaModelEntry & { slug: string })[] = [];
	for (const raw of list) {
		if (typeof raw?.slug !== "string" || !raw.slug || !raw.evaluations) continue;
		const evaluations = raw.evaluations;
		const capabilities: Partial<Record<CapabilityKey, number>> = {};
		for (const [field, key] of Object.entries(FIELD_MAP)) {
			const score = evaluations[field];
			if (typeof score === "number" && Number.isFinite(score) && score >= 0) capabilities[key] = score;
		}
		if (!Object.keys(capabilities).length) continue;
		out.push({
			slug: raw.slug,
			id: typeof raw.id === "string" ? raw.id : undefined,
			name: typeof raw.name === "string" ? raw.name : undefined,
			capabilities,
		});
	}
	return out;
}

function totalPages(payload: unknown): number | undefined {
	if (!payload || typeof payload !== "object" || !("pagination" in payload)) return undefined;
	const pagination = payload.pagination;
	if (!pagination || typeof pagination !== "object") return undefined;
	const v = "total_pages" in pagination ? pagination.total_pages : undefined;
	if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_PAGES) throw new Error("Invalid AA pagination");
	return v;
}

type FetchFn = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: "error" }) => Promise<{
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
	text?(): Promise<string>;
}>;

async function fetchAaPages(
	baseUrl: string,
	apiKey: string,
	fetchFn: FetchFn,
): Promise<Record<string, AaModelEntry>> {
	const models: Record<string, AaModelEntry> = Object.create(null);
	const signal = AbortSignal.timeout(15_000);
	let lastPage = 1;
	for (let page = 1; page <= lastPage; page++) {
		const url = `${baseUrl}?page=${page}&page_size=200`;
		const res = await fetchFn(url, { headers: { "x-api-key": apiKey }, signal, redirect: "error" });
		if (!res.ok) throw Object.assign(new Error(`AA API HTTP ${res.status}`), { status: res.status });
		const payload: unknown = await res.json();
		lastPage = totalPages(payload) ?? lastPage;
		for (const { slug, ...entry } of parseAaPage(payload)) models[slug] = entry;
	}
	if (!Object.keys(models).length) throw new Error("AA API returned no scores");
	return models;
}

/**
 * Fetch every page of the AA models endpoint and build a snapshot keyed by slug.
 * Never send credentials to the public page. Match the exact variant ID, not
 * the release slug shared by different reasoning budgets.
 */
export async function fetchAaSnapshot(
	apiKey: string,
	fetchFn: FetchFn = fetch,
	now = Date.now(),
): Promise<AaSnapshot> {
	let models: Record<string, AaModelEntry>;
	try {
		models = await fetchAaPages(AA_MODELS_URL, apiKey, fetchFn);
	} catch (err) {
		// Main endpoint needs a paid tier; a free key gets 403 there.
		const status = err instanceof Error && "status" in err ? err.status : undefined;
		if (status !== 403) throw err;
		models = await fetchAaPages(AA_FREE_MODELS_URL, apiKey, fetchFn);
	}
	const snapshot: AaSnapshot = { fetchedAt: now, models, webMatches: 0 };
	const entries = Object.values(models);
	if (!entries.some(entry => entry.id && entry.capabilities.general !== undefined)) return snapshot;
	let strengths: Map<string, WebStrengths>;
	try {
		const response = await fetchFn(LEADERBOARD, { signal: AbortSignal.timeout(8_000) });
		if (!response.ok || !response.text) return snapshot;
		strengths = leaderboardStrengths(await response.text());
	} catch {
		// The public page can change independently of the supported API.
		return snapshot;
	}
	let matched = 0;
	for (const entry of entries) {
		const general = entry.capabilities.general;
		const deltas = entry.id && strengths.get(entry.id);
		if (!deltas || general === undefined) continue;
		for (const key of ["coding", "agentic", "science"] as const) {
			const delta = deltas[key];
			if (delta === undefined || entry.capabilities[key] !== undefined) continue;
			entry.capabilities[key] = Math.max(0, general + delta);
			(entry.derived ??= []).push(key);
		}
		if (entry.derived) matched++;
	}
	snapshot.webMatches = matched;
	return snapshot;
}

/** Lowercase, unify dot/underscore/space separators, drop anything else. */
export function normalizeModelId(value: string): string {
	return value
		.toLowerCase()
		.replace(/[._\s]+/g, "-")
		.replace(/[^a-z0-9-]/g, "")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

const DATE_SUFFIX = /-(?:19|20)\d{6}$/;

/**
 * Index snapshot entries by every normalized alias (slug, name, date-stripped slug).
 * First entry wins an alias; matching stays exact-after-normalization on purpose —
 * codename models that AA does not list simply never match.
 */
export function buildAaIndex(snapshot: AaSnapshot | undefined): Map<string, AaModelEntry> {
	const index = new Map<string, AaModelEntry>();
	if (!snapshot) return index;
	for (const [slug, entry] of Object.entries(snapshot.models)) {
		for (const alias of [slug, entry.name]) {
			if (!alias) continue;
			const key = normalizeModelId(alias);
			if (key && !index.has(key)) index.set(key, entry);
			const stripped = normalizeModelId(alias).replace(DATE_SUFFIX, "");
			if (stripped && !index.has(stripped)) index.set(stripped, entry);
		}
	}
	return index;
}

/** Conservative lookup by local model id/name; undefined when AA does not list the model. */
export function matchAaCapabilities(
	index: ReadonlyMap<string, AaModelEntry>,
	modelId: string,
	modelName?: string,
): AaModelEntry | undefined {
	for (const candidate of [modelId, modelName]) {
		if (!candidate) continue;
		const hit = index.get(normalizeModelId(candidate))
			?? index.get(normalizeModelId(candidate).replace(DATE_SUFFIX, ""));
		if (hit) return hit;
	}
	return undefined;
}
