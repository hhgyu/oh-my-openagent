import { readDaemonOwner } from "./ownership.js";
import type { DaemonPaths } from "./paths.js";

const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";
const PIPE_DIGEST = /^[0-9a-f]{16}$/;

// Windows clients whose environments name the account differently compute different pipes for one
// state directory, so they dial the sibling pipe the owner recorded there instead of their own.
export function daemonEndpoint(paths: DaemonPaths): string {
	if (!paths.socket.startsWith(WINDOWS_PIPE_PREFIX)) return paths.socket;
	const owner = readDaemonOwner(paths);
	if (owner?.endpoint.kind !== "windows") return paths.socket;
	return isSiblingPipe(owner.endpoint.path, paths.socket) ? owner.endpoint.path : paths.socket;
}

function isSiblingPipe(recorded: string, computed: string): boolean {
	if (recorded.length !== computed.length) return false;
	const digestStart = computed.length - 16;
	return (
		recorded.slice(0, digestStart) === computed.slice(0, digestStart) && PIPE_DIGEST.test(recorded.slice(digestStart))
	);
}
