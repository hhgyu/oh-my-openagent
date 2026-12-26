import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DaemonAlreadyRunningError, startDaemonServer } from "../src/daemon-server.js";
import { probeDaemon } from "../src/ensure-daemon.js";
import type { DaemonPaths } from "../src/paths.js";
import { daemonEndpoint } from "../src/recorded-endpoint.js";
import { daemonTestPaths } from "./daemon-path-fixture.js";

const COMPUTED_PIPE = "\\\\.\\pipe\\omo-lsp-test-0123456789abcdef";
const tempDirectories: string[] = [];
const openServers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
	for (const server of openServers.splice(0)) await server.close();
	for (const dir of tempDirectories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempPaths(): DaemonPaths {
	const root = mkdtempSync(join(tmpdir(), "lsp-daemon-endpoint-"));
	tempDirectories.push(root);
	return daemonTestPaths(root);
}

function withSocket(paths: DaemonPaths, socket: string): DaemonPaths {
	return { ...paths, socket };
}

function recordOwnerPipe(paths: DaemonPaths, pipe: string): void {
	mkdirSync(paths.dir, { recursive: true });
	const endpoint = { kind: "windows", path: pipe };
	writeFileSync(paths.owner, JSON.stringify({ pid: process.pid, nonce: "n", startedAt: "now", endpoint }));
}

describe("daemonEndpoint", () => {
	it("#given no owner record #when resolving #then dials the computed pipe", () => {
		const paths = withSocket(tempPaths(), COMPUTED_PIPE);

		expect(daemonEndpoint(paths)).toBe(COMPUTED_PIPE);
	});

	it("#given an owner on a sibling pipe #when resolving #then dials the recorded pipe", () => {
		const paths = withSocket(tempPaths(), COMPUTED_PIPE);
		recordOwnerPipe(paths, "\\\\.\\pipe\\omo-lsp-test-fedcba9876543210");

		expect(daemonEndpoint(paths)).toBe("\\\\.\\pipe\\omo-lsp-test-fedcba9876543210");
	});

	it.each([
		"\\\\.\\pipe\\omo-lsp-other-fedcba9876543210",
		"\\\\.\\pipe\\omo-lsp-test-FEDCBA9876543210",
		"\\\\.\\pipe\\attacker-pipe-name-fedcba98765",
		"\\\\remote\\pipe\\omo-lsp-test-fedcba98765432",
	])("#given an owner record naming %s #when resolving #then keeps the computed pipe", (pipe) => {
		const paths = withSocket(tempPaths(), COMPUTED_PIPE);
		recordOwnerPipe(paths, pipe);

		expect(daemonEndpoint(paths)).toBe(COMPUTED_PIPE);
	});

	it("#given a unix socket path #when resolving #then never reads the owner record", () => {
		const base = withSocket(tempPaths(), "/tmp/omo-lsp/daemon.sock");
		recordOwnerPipe(base, "/tmp/omo-lsp/other.sock");
		let ownerReads = 0;
		const paths = Object.defineProperty({ ...base }, "owner", {
			get: () => {
				ownerReads += 1;
				return base.owner;
			},
		});

		expect(daemonEndpoint(paths)).toBe("/tmp/omo-lsp/daemon.sock");
		expect(ownerReads).toBe(0);
	});

	it("#given a live daemon on another account spelling's pipe #when a client probes and starts #then it reuses that daemon", async () => {
		if (process.platform !== "win32") return;
		const ownerPaths = tempPaths();
		const clientPaths = withSocket(ownerPaths, `${ownerPaths.socket.slice(0, -16)}fedcba9876543210`);
		const server = await startDaemonServer(ownerPaths, { onIdleShutdown: () => {} });
		openServers.push(server);

		expect(await probeDaemon(clientPaths)).toBe(true);
		await expect(startDaemonServer(clientPaths, { onIdleShutdown: () => {} })).rejects.toBeInstanceOf(
			DaemonAlreadyRunningError,
		);
	});
});
