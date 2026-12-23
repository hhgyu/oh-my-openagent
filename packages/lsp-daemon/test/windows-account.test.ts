import { resolve, win32 } from "node:path";
import { describe, expect, it } from "vitest";

import { daemonPaths, windowsAccountName } from "../src/paths.js";

function pipeFor(env: NodeJS.ProcessEnv, reported: string): string {
	return daemonPaths(
		env,
		{ cliPath: resolve("daemon.js"), version: "1.0.0" },
		{
			platform: "win32",
			homedir: () => env["USERPROFILE"] ?? "C:\\Users\\fallback",
			tmpdir: () => "C:\\Temp",
			getuid: () => undefined,
			username: () => windowsAccountName(env, () => reported),
			path: win32,
		},
	).socket;
}

describe("windowsAccountName", () => {
	it.each([
		{ USERNAME: "dev", USERPROFILE: "C:\\Users\\dev" },
		{ USERPROFILE: "C:\\Users\\dev.DOMAIN" },
		{ USERPROFILE: "C:\\Users\\dev.DOMAIN\\" },
		{ USERPROFILE: "C:/Users/dev.DOMAIN/" },
	])("#given env %o #when Bun reports unknown and Node reports dev #then both pick the same pipe", (env) => {
		expect(pipeFor(env, "unknown")).toBe(pipeFor(env, "dev"));
	});

	it("#given USERNAME #when naming the account #then uses it over the runtime report", () => {
		expect(windowsAccountName({ USERNAME: "dev" }, () => "unknown")).toBe("dev");
	});

	it("#given only USERPROFILE #when naming the account #then uses the profile folder", () => {
		expect(windowsAccountName({ USERPROFILE: "C:\\Users\\dev.DOMAIN\\" }, () => "unknown")).toBe("dev.DOMAIN");
	});

	it("#given no account variables #when naming the account #then falls back to the runtime report", () => {
		expect(windowsAccountName({}, () => "dev")).toBe("dev");
	});
});
