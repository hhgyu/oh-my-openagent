import { resolve, win32 } from "node:path";
import { describe, expect, it } from "vitest";

import { daemonPaths, windowsAccountName } from "../src/paths.js";

function pipeFor(env: NodeJS.ProcessEnv): string {
	return daemonPaths(
		env,
		{ cliPath: resolve("daemon.js"), version: "1.0.0" },
		{
			platform: "win32",
			homedir: () => env["USERPROFILE"] ?? "C:\\Users\\fallback",
			tmpdir: () => "C:\\Temp",
			getuid: () => undefined,
			username: () => windowsAccountName(env),
			path: win32,
		},
	).socket;
}

describe("windowsAccountName", () => {
	it.each([
		["C:\\Users\\dev.DOMAIN", "dev.DOMAIN"],
		["C:\\Users\\dev.DOMAIN\\", "dev.DOMAIN"],
		["C:/Users/dev.DOMAIN/", "dev.DOMAIN"],
		["C:\\", "unknown"],
	])("#given only USERPROFILE %s #when naming the account #then uses %s", (USERPROFILE, expected) => {
		expect(windowsAccountName({ USERPROFILE })).toBe(expected);
	});

	it("#given USERNAME #when naming the account #then uses it over the profile folder", () => {
		expect(windowsAccountName({ USERNAME: "dev", USERPROFILE: "C:\\Users\\other" })).toBe("dev");
	});

	it("#given no account variables #when naming the account #then uses a fixed name every runtime shares", () => {
		expect(windowsAccountName({})).toBe("unknown");
	});

	it("#given domain profile spellings of one folder #when resolving the pipe #then they share one pipe", () => {
		const pipes = ["C:\\Users\\dev.DOMAIN", "C:\\Users\\dev.DOMAIN\\", "C:/Users/dev.DOMAIN/"].map((USERPROFILE) =>
			pipeFor({ USERPROFILE }),
		);
		expect(new Set(pipes).size).toBe(1);
	});
});
