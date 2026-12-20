import * as fs from "node:fs";
import { AA_REFRESH_MS, fetchAaSnapshot } from "./aa.ts";
import { AA_SNAPSHOT_PATH, loadAaSnapshot, loadConfig, saveAaSnapshot } from "./storage.ts";
import type { AaSnapshot } from "./types.ts";
import { loadRates, RATE_REFRESH_MS, type RateSnapshot } from "./rates.ts";

const CHECK_INTERVAL_MS = 15 * 60_000;
const RETRY_DELAY_MS = 15 * 60_000;

export function parseBind(raw: string): { hostname: string; port: number } {
	const value = raw.trim();
	const sep = value.lastIndexOf(":");
	if (sep <= 0 || sep === value.length - 1) throw new Error(`Invalid bind address: ${raw}`);
	const hostname = value.slice(0, sep).replace(/^\[|\]$/g, "");
	const port = Number(value.slice(sep + 1));
	if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`Invalid bind address: ${raw}`);
	}
	return { hostname, port };
}

export interface MirrorDeps {
	getSnapshot: () => AaSnapshot;
	ensureReady?: () => Promise<void>;
	getRates?: () => Promise<RateSnapshot>;
}

/** Pure HTTP request handler serving read-only AA snapshot JSON and health status. */
export function createMirrorHandler(deps: MirrorDeps): (req: Request) => Promise<Response> {
	return async (req: Request): Promise<Response> => {
		if (req.method !== "GET" && req.method !== "HEAD") {
			return new Response("Method Not Allowed\n", { status: 405, headers: { Allow: "GET, HEAD" } });
		}
		const pathname = new URL(req.url).pathname;
		if (pathname === "/smart-router-rates.json" && deps.getRates) {
			try {
				const { fetchedAt, models } = await deps.getRates();
				return new Response(req.method === "HEAD" ? null : JSON.stringify({ fetchedAt, models }), {
					headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
				});
			} catch {
				return new Response(null, { status: 503 });
			}
		}
		if (pathname === "/health") {
			const snap = deps.getSnapshot();
			const body = JSON.stringify({
				ok: true,
				models: Object.keys(snap.models).length,
				webMatches: snap.webMatches ?? 0,
				fetchedAt: snap.fetchedAt,
			});
			return new Response(req.method === "HEAD" ? null : body, {
				status: 200,
				headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
			});
		}
		if (pathname === "/smart-router-aa.json") {
			let snap = deps.getSnapshot();
			if (!Object.keys(snap.models).length && deps.ensureReady) {
				await deps.ensureReady();
				snap = deps.getSnapshot();
			}
			if (!Object.keys(snap.models).length) {
				const body = JSON.stringify({ error: "AA snapshot not ready" });
				return new Response(req.method === "HEAD" ? null : body, {
					status: 503,
					headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
				});
			}
			const body = JSON.stringify({
				fetchedAt: snap.fetchedAt,
				models: snap.models,
				...(snap.webMatches !== undefined ? { webMatches: snap.webMatches } : {}),
			});
			return new Response(req.method === "HEAD" ? null : body, {
				status: 200,
				headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
			});
		}
		return new Response("Not Found\n", { status: 404 });
	};
}

function startMirror(): void {
	const bindArg = process.argv.find((arg) => arg.startsWith("--bind="))?.slice("--bind=".length);
	const { hostname, port } = parseBind(bindArg || process.env.AA_MIRROR_BIND || "127.0.0.1:4001");

	let snapshot = loadAaSnapshot();
	let lastMtimeMs = 0;
	let nextAttemptAt = 0;
	let inFlight: Promise<void> | undefined;
	let warnedMissingKey = false;

	const syncFromDisk = (): AaSnapshot => {
		try {
			const stat = fs.statSync(AA_SNAPSHOT_PATH);
			if (stat.mtimeMs > lastMtimeMs) {
				const disk = loadAaSnapshot();
				lastMtimeMs = stat.mtimeMs;
				if (Object.keys(disk.models).length && disk.fetchedAt >= snapshot.fetchedAt) {
					snapshot = disk;
				}
			}
		} catch {
			// Snapshot file may not exist yet before the first fetch.
		}
		return snapshot;
	};

	const refresh = (force = false): Promise<void> => {
		if (inFlight) return inFlight;
		syncFromDisk();
		const config = loadConfig();
		const apiKey = config.aa?.apiKey || process.env.AA_API_KEY;
		if (!apiKey) {
			if (!warnedMissingKey) {
				warnedMissingKey = true;
				console.error("[aa-mirror] No AA API key configured (aa.apiKey or AA_API_KEY).");
			}
			return Promise.resolve();
		}
		warnedMissingKey = false;
		const now = Date.now();
		const intervalMs = config.aa?.refreshIntervalMs ?? AA_REFRESH_MS;
		if (
			!force &&
			(now < nextAttemptAt ||
				(snapshot.webMatches !== undefined &&
					Object.keys(snapshot.models).length > 0 &&
					now - snapshot.fetchedAt < intervalMs))
		) {
			return Promise.resolve();
		}
		inFlight = fetchAaSnapshot(apiKey)
			.then((next) => {
				snapshot = next;
				saveAaSnapshot(next);
				try {
					lastMtimeMs = fs.statSync(AA_SNAPSHOT_PATH).mtimeMs;
				} catch {
					lastMtimeMs = Date.now();
				}
				nextAttemptAt = 0;
				console.log(
					`[aa-mirror] refreshed ${Object.keys(next.models).length} models (${next.webMatches ?? 0} webMatches) at ${new Date(next.fetchedAt).toISOString()}`,
				);
			})
			.catch((err) => {
				nextAttemptAt = Date.now() + RETRY_DELAY_MS;
				const msg = err instanceof Error ? err.message : String(err);
				console.error(`[aa-mirror] refresh failed: ${msg}`);
			})
			.finally(() => {
				inFlight = undefined;
			});
		return inFlight;
	};

	syncFromDisk();
	let rates: RateSnapshot | undefined;
	const handler = createMirrorHandler({
		getSnapshot: syncFromDisk,
		// A public AA mirror must not implicitly publish model usage statistics.
		getRates: process.argv.includes("--share-quota-rates") ? async () => {
			if (!rates || Date.now() - rates.fetchedAt >= RATE_REFRESH_MS) rates = await loadRates();
			return rates;
		} : undefined,
		ensureReady: () => refresh(false),
	});

	const server = Bun.serve({ hostname, port, fetch: handler });
	console.log(`[aa-mirror] listening on http://${hostname}:${server.port}/smart-router-aa.json`);

	void refresh(false);
	const timer = setInterval(() => void refresh(false), CHECK_INTERVAL_MS);

	const shutdown = () => {
		clearInterval(timer);
		server.stop(true);
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

if (import.meta.main) {
	startMirror();
}
