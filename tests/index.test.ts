import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The harness runs in its own process because HOME, and every path derived from it, is fixed at startup.
test("extension wiring: logging, overrides, one classification per prompt, subagents, TTFT", () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "router-home-"));
	try {
		const harness = path.join(import.meta.dir, "fixtures", "wiring.harness.ts");
		const run = Bun.spawnSync([process.execPath, "test", harness], {
			env: { ...process.env, HOME: home, BUN_BE_BUN: "1" },
			cwd: path.join(import.meta.dir, ".."),
		});
		const output = run.stdout.toString() + run.stderr.toString();
		if (run.exitCode !== 0) console.error(output);
		expect(run.exitCode).toBe(0);
		expect(output).toContain(" 0 fail");
		expect(output).toContain("3 pass");
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
}, 30_000);
