import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { normalizeUlwLoopSessionId } from "../paths.js";
import { UlwLoopError } from "../runtime.js";
import type { ToolkitContext } from "../sdk.js";
import { readSessionFileCwd } from "./session-file-header.js";

export type SessionCwdSource = "PI_SESSION_CWD" | "PI_SESSION_FILE" | "process.cwd";

export interface SessionToolkitContext extends ToolkitContext {
	readonly cwdSource: SessionCwdSource;
	readonly rawSessionId: string;
	readonly goalStorePaths: readonly string[];
	readonly warnings: readonly string[];
}

type Env = Readonly<Record<string, string | undefined>>;
const REMEDIATION = 'env("PI_SESSION_CWD", "<session cwd>")';

function bindCwd(env: Env, processCwd: () => string, warnings: string[]): { cwd: string; source: SessionCwdSource } {
	const pinned = env["PI_SESSION_CWD"]?.trim();
	if (pinned) return { cwd: pinned, source: "PI_SESSION_CWD" };
	const header = readSessionFileCwd(env["PI_SESSION_FILE"]);
	if ("cwd" in header) {
		warnings.push(
			`PI_SESSION_CWD is unset; bound the session cwd recorded in PI_SESSION_FILE (${header.cwd}). Re-pin it with env("PI_SESSION_CWD", "${header.cwd}") to silence this warning.`,
		);
		return { cwd: header.cwd, source: "PI_SESSION_FILE" };
	}
	let cwd: string;
	try {
		cwd = processCwd().trim();
	} catch (error) {
		throw new UlwLoopError(
			`PI_SESSION_CWD is required: ${header.problem}, and process.cwd() failed (${error instanceof Error ? error.message : String(error)}). Set ${REMEDIATION} in the kernel or restart the session.`,
			"ULW_LOOP_CWD_REQUIRED",
		);
	}
	if (!cwd)
		throw new UlwLoopError(
			`PI_SESSION_CWD is required: ${header.problem}, and process.cwd() is empty. Set ${REMEDIATION} in the kernel or restart the session.`,
			"ULW_LOOP_CWD_REQUIRED",
		);
	warnings.push(
		`PI_SESSION_CWD is unset and ${header.problem}; bound process.cwd() (${cwd}), which can differ from the session cwd on a shared host. Set ${REMEDIATION} to bind the session explicitly.`,
	);
	return { cwd, source: "process.cwd" };
}

// A pinned goal file was resolved by the host when the kernel started; a store directory that now resolves elsewhere
// (replaced by a link after that), or that cannot be resolved, is refused. A missing directory is accepted only when no
// link stands at its path (a dangling one could later point anywhere) and its parent still resolves to itself.
function resolvesToItself(directory: string): boolean {
	let real: string;
	try {
		real = realpathSync.native(directory);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return false;
		try {
			lstatSync(directory);
			return false;
		} catch (missing) {
			if (!(missing instanceof Error && "code" in missing && missing.code === "ENOENT")) return false;
		}
		const parent = dirname(directory);
		return parent === directory || resolvesToItself(parent);
	}
	const fold = (path: string) =>
		process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path;
	return fold(real) === fold(resolve(directory));
}

function goalStoreCandidates(env: Env, rawSessionId: string, cwd: string, warnings: string[]): string[] {
	const candidates: string[] = [];
	const override = env["PI_GOAL_STORE_FILE"];
	const fileName = `${encodeURIComponent(rawSessionId)}.json`;
	// A host that names the goal file, or states it has none, owns the goal store: no derived path can stand in for it.
	if (env["PI_GOAL_STORE_DISABLED"] === "1") return [];
	if (override && isAbsolute(override)) {
		if (env["PI_GOAL_STORE_PINNED"] === "1" && !resolvesToItself(dirname(override))) {
			warnings.push(`Refusing PI_GOAL_STORE_FILE: ${dirname(override)} no longer resolves to itself.`);
			return [];
		}
		return [override];
	}
	if (override) warnings.push("Ignoring relative PI_GOAL_STORE_FILE.");
	const sessionFile = env["PI_SESSION_FILE"]?.trim();
	if (sessionFile && isAbsolute(sessionFile))
		candidates.push(join(dirname(sessionFile), "extensions", "goal", fileName));
	candidates.push(join(cwd, ".omo", "goal", fileName));
	return [...new Set(candidates)];
}

export function toolkitContextFromEnv(
	env: Env = process.env,
	processCwd: () => string = () => process.cwd(),
): SessionToolkitContext {
	const rawSessionId = env["PI_SESSION_ID"];
	if (!rawSessionId?.trim()) throw new UlwLoopError("PI_SESSION_ID is required.", "ULW_LOOP_SESSION_ID_REQUIRED");
	const sessionId = normalizeUlwLoopSessionId(rawSessionId);
	if (sessionId === null) throw new UlwLoopError("PI_SESSION_ID is invalid.", "ULW_LOOP_SESSION_ID_INVALID");
	const warnings: string[] = [];
	const { cwd, source } = bindCwd(env, processCwd, warnings);
	const goalStorePaths = goalStoreCandidates(env, rawSessionId, cwd, warnings);
	return { cwd, cwdSource: source, sessionId, rawSessionId, surface: "omo-senpi", goalStorePaths, warnings };
}
