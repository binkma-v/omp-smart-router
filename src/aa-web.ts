// These are router-specific relative strengths, not published AA indices.
const GROUPS = {
	coding: ["frontiercode-2-0", "terminalbench-4-1"],
	agentic: ["automationbench-aa", "aa-briefcase", "terminalbench-4-1"],
	science: ["terminal-bench-science", "critpt-v2-hard", "hle-diamond"],
} as const;

type Domain = keyof typeof GROUPS;
type Row = { id: string; intelligenceIndex: number; scores: Record<string, number> };
export type WebStrengths = Partial<Record<Domain, number>>;

function leaderboardRows(html: string): Row[] {
	// Decode only string frames. A record can span scripts; never evaluate page code.
	const chunks: string[] = [];
	for (const match of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) {
		chunks.push(JSON.parse(match[1]!));
	}
	for (const line of chunks.join("").split("\n")) {
		if (!line.includes('"initialModels":')) continue;
		let rows: Row[] = [];
		JSON.parse(line.slice(line.indexOf(":") + 1), (key, value) => {
			if (key === "initialModels" && Array.isArray(value)) {
				rows = value.filter(row => typeof row?.id === "string" && Number.isFinite(row.intelligenceIndex) &&
					!row.deprecated && row.scores && typeof row.scores === "object");
			}
			return value;
		});
		if (rows.length) return rows;
	}
	throw new Error("AA public leaderboard missing initialModels");
}

type Ranked = { row: Row; rank: number; value: number };

/** Give tied observations their shared midrank, including ties at zero. */
function rank(items: Ranked[], assign: (item: Ranked, midrank: number) => void) {
	items.sort((a, b) => a.value - b.value);
	for (let start = 0; start < items.length;) {
		let end = start + 1;
		while (end < items.length && items[end]!.value === items[start]!.value) end++;
		const midrank = (start + end - 1) / 2;
		for (let i = start; i < end; i++) assign(items[i]!, midrank);
		start = end;
	}
}

export function leaderboardStrengths(html: string): Map<string, WebStrengths> {
	const rows = leaderboardRows(html);
	const results = new Map<string, WebStrengths>();
	for (const domain of Object.keys(GROUPS) as Domain[]) {
		const benchmarks = GROUPS[domain];
		// Same complete cohort for every component: a missing benchmark isn't a zero or a free pass.
		const cohort: Ranked[] = [];
		for (const row of rows) {
			if (benchmarks.every(key => Number.isFinite(row.scores[key]))) cohort.push({ row, rank: 0, value: 0 });
		}
		if (cohort.length < 20) continue;
		for (const key of benchmarks) {
			for (const item of cohort) item.value = item.row.scores[key]!;
			rank(cohort, (item, position) => { item.rank += position; });
		}
		// Sum of ranks orders models like mean percentile. Map that order back to this
		// cohort's intelligence scale before taking the variant's relative difference.
		const scale = cohort.map(item => item.row.intelligenceIndex).sort((a, b) => a - b);
		for (const item of cohort) item.value = item.rank;
		rank(cohort, ({ row }, position) => {
			const mapped = (scale[Math.floor(position)]! + scale[Math.ceil(position)]!) / 2;
			const strengths = results.get(row.id) ?? {};
			strengths[domain] = Math.round((mapped - row.intelligenceIndex) * 100) / 100;
			results.set(row.id, strengths);
		});
	}
	if (!results.size) throw new Error("AA public leaderboard has insufficient benchmark coverage");
	return results;
}
