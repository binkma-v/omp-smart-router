import { expect, test } from "bun:test";
import { expectedRequests, recordWorkload, type WorkloadHistory } from "../src/workload.ts";

test("cold starts distinguish short answers from tool-heavy tasks", () => {
	expect(expectedRequests(undefined, "qa", 1)).toBe(1);
	for (const kind of ["code", "research"] as const) {
		expect(expectedRequests({}, kind, 5)).toBeGreaterThan(expectedRequests(undefined, kind, 2));
		expect(expectedRequests({}, kind, 5)).toBeGreaterThan(expectedRequests({}, "qa", 5));
	}
});

test("learns tool rounds plus the final answer and adapts to shorter tasks", () => {
	const history: WorkloadHistory = {};
	for (let i = 0; i < 32; i++) recordWorkload(history, "qa", 1, 4);
	expect(expectedRequests(history, "qa", 1)).toBeCloseTo(5);
	for (let i = 0; i < 32; i++) recordWorkload(history, "qa", 1, 0);
	expect(expectedRequests(history, "qa", 1)).toBeCloseTo(1);
});

test("a runaway tool loop cannot double the forecast or grow it without bound", () => {
	const history: WorkloadHistory = {};
	const prior = expectedRequests(history, "code", 4);
	recordWorkload(history, "code", 4, 100_000);
	expect(expectedRequests(history, "code", 4)).toBeGreaterThan(prior);
	expect(expectedRequests(history, "code", 4)).toBeLessThan(2 * prior);
	for (let i = 0; i < 100; i++) recordWorkload(history, "code", 4, 100_000);
	expect(expectedRequests(history, "code", 4)).toBeLessThanOrEqual(64);
});

test("persisted forecasts are isolated by both kind and difficulty", () => {
	const history: WorkloadHistory = {};
	recordWorkload(history, "debug", 5, 0);
	const restored: WorkloadHistory = JSON.parse(JSON.stringify(history));
	expect(expectedRequests(restored, "debug", 5)).toBeLessThan(expectedRequests(undefined, "debug", 5));
	expect(expectedRequests(restored, "debug", 4)).toBe(expectedRequests(undefined, "debug", 4));
	expect(expectedRequests(restored, "refactor", 5)).toBe(expectedRequests(undefined, "refactor", 5));
});
