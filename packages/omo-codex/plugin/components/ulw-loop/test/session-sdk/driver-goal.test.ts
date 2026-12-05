import { afterEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDriverGoalJson } from "../../src/session-sdk/driver-goal.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(contents: string[]) {
	const root = mkdtempSync(join(tmpdir(), "sdk-driver-"));
	roots.push(root);
	return {
		root,
		paths: contents.map((body, i) => {
			const path = join(root, `${i}.json`);
			writeFileSync(path, body);
			return path;
		}),
	};
}

test("#given missing and invalid stores #when read #then first valid snapshot wins with warnings and no writes", () => {
	const goal = { objective: "driver", status: "active" };
	const bodies = ["{bad", JSON.stringify({ version: 2, goal }), JSON.stringify({ version: 1, goal })];
	const { root, paths } = fixture(bodies);
	const result = readDriverGoalJson([join(root, "missing"), ...paths]);
	expect(result.codexGoalJson).toBe(JSON.stringify({ goal }));
	expect(result.warnings).toHaveLength(2);
	expect(readdirSync(root).sort()).toEqual(["0.json", "1.json", "2.json"]);
	expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(bodies);
});

test("#given a linked first store pointing into a reserved directory #when read #then it is refused, the target is not read, and no fallback stands in", () => {
	// given
	const { root, paths } = fixture([JSON.stringify({ version: 1, goal: { objective: "fallback" } })]);
	const desktop = join(root, "home", ".omo", "desktop");
	mkdirSync(desktop, { recursive: true });
	const sentinel = join(desktop, "goal.json");
	writeFileSync(sentinel, JSON.stringify({ version: 1, goal: { objective: "desktop data" } }));
	const linked = join(root, "linked.json");
	symlinkSync(sentinel, linked, "file");

	// when
	const result = readDriverGoalJson([linked, ...paths]);

	// then
	expect(result.codexGoalJson).toBeUndefined();
	expect(result.warnings).toEqual([`Refusing linked driver goal store: ${linked}`]);
});

test("#given authoritative goal null #when a fallback contains a stale goal #then reading stops", () => {
	const { paths } = fixture([
		JSON.stringify({ version: 1, goal: null }),
		JSON.stringify({ version: 1, goal: { objective: "stale" } }),
	]);
	expect(readDriverGoalJson(paths)).toEqual({ codexGoalJson: undefined, warnings: [] });
});
