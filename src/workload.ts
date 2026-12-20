import type { Difficulty, TaskKind } from "./types.ts";

/** One moving average of requests per completed task in each observed bucket. */
export type WorkloadHistory = Partial<Record<`${TaskKind}:${Difficulty}`, number>>;

const PRIOR: Record<TaskKind, Record<Difficulty, number>> = {
	qa:       { 1: 1, 2: 1, 3: 2, 4: 3, 5: 4 },
	code:     { 1: 2, 2: 3, 3: 5, 4: 8, 5: 12 },
	research: { 1: 2, 2: 3, 3: 5, 4: 8, 5: 12 },
	debug:    { 1: 2, 2: 4, 3: 6, 4: 10, 5: 15 },
	refactor: { 1: 2, 2: 3, 3: 5, 4: 8, 5: 12 },
};
const EMA_ALPHA = 0.25;
const MAX_REQUESTS = 64;

export function expectedRequests(history: WorkloadHistory | undefined, kind: TaskKind, difficulty: Difficulty): number {
	const estimate = history?.[`${kind}:${difficulty}`];
	return typeof estimate === "number" && estimate >= 1 && estimate <= MAX_REQUESTS ? estimate : PRIOR[kind][difficulty];
}

export function recordWorkload(history: WorkloadHistory, kind: TaskKind, difficulty: Difficulty, toolTurns: number): void {
	if (!Number.isInteger(toolTurns) || toolTurns < 0) return;
	const previous = expectedRequests(history, kind, difficulty);
	// Include the final answer. One runaway tool loop can raise the forecast by at most half.
	const requests = Math.min(toolTurns + 1, previous * 3, MAX_REQUESTS);
	history[`${kind}:${difficulty}`] = previous + EMA_ALPHA * (requests - previous);
}
