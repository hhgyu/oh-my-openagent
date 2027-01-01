import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import type { RpcTransportGoneError } from "@code-yeongyu/senpi"
import { log } from "@oh-my-opencode/utils"
import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import {
  engineAcceptsSpawnedBy,
  engineRefusesProviderRequestsAt,
  PROVIDER_REFUSAL_MIN_ENGINE_VERSION,
} from "../engine-spawned-by"
import { HostUnavailableError } from "./daemon"
import {
  assertHostUsable,
  toWireOpen,
  type HostProtocolProbe,
  type HostRpcClient,
  type HostRpcClientFactory,
  type HostSessionOpenInput,
} from "./session-transport"
import { HostSessionOpenError, isPersonaMismatch, toOpenFailure } from "./session-wire"

interface SessionOpeningPorts {
  readonly socketPath: string
  readonly keyRoot: string
  readonly createClient: HostRpcClientFactory
  readonly probeProtocolInfo: HostProtocolProbe
  readonly socketAccepts: (socketPath: string) => Promise<boolean>
  readonly onDisconnect: (error: RpcTransportGoneError) => void
  readonly onEvent: (record: unknown) => void
  readonly bindClient: (client: HostRpcClient | undefined) => void
}

/** Probe and open one child connection; preserve the host's refusal and profile contracts. */
export async function openHostSessionConnection(input: HostSessionOpenInput, ports: SessionOpeningPorts) {
  const probed = await ports.probeProtocolInfo(ports.socketPath)
  if (probed === undefined && (await ports.socketAccepts(ports.socketPath))) {
    throw new HostUnavailableError("host_busy", {
      fallbackAllowed: false,
      detail: "the daemon accepts connections but did not answer get_protocol_info",
    })
  }
  const identity = assertHostUsable(probed, input.retryFallback)
  // No capability names spawnedBy, so the host's engine version decides; an unproven host opens without it.
  const spawnedByHonored = engineAcceptsSpawnedBy(identity.engineVersion)
  // With task.allowedProviders set the child's provider gate keys on its ancestry (omo#10378): a host that would drop
  // it never opens the child. The child may still run as its own process, whose launch makes the same demand.
  if (input.requireSpawnedBy === true && (!spawnedByHonored || input.spawnedBy === undefined)) {
    throw new HostUnavailableError("capability", {
      fallbackAllowed: true,
      detail:
        input.spawnedBy === undefined
          ? "task.allowedProviders is set and the child has no spawn ancestry to record"
          : `task.allowedProviders is set and this host's engine (${identity.engineVersion ?? "unknown"}) cannot record the child's spawn ancestry`,
    })
  }
  // The host's engine runs the child, so its version decides whether the child can hold the list (omo#16617).
  if (input.requireSpawnedBy === true && !engineRefusesProviderRequestsAt(identity.engineVersion)) {
    throw new HostUnavailableError("capability", {
      fallbackAllowed: true,
      detail: `task.allowedProviders is set and this host's engine (${identity.engineVersion ?? "unknown"}) predates senpi ${PROVIDER_REFUSAL_MIN_ENGINE_VERSION}, so the child could not refuse a provider request outside the list`,
    })
  }
  // A host without both ignores the persona, or drops it on a reopen, and the child gets the host's defaults.
  const personaGaps = ["session_persona", "session_persona_durable"].filter(
    (capability) => !identity.capabilities.includes(capability),
  )
  if (input.persona !== undefined && personaGaps.length > 0) {
    throw new HostUnavailableError("capability", {
      fallbackAllowed: true,
      detail: `missing ${personaGaps.join(", ")}; the child's tool policy cannot be held to on this host`,
    })
  }
  const client = await ports.createClient({
    socketPath: ports.socketPath,
    onDisconnect: ports.onDisconnect,
    keyRoot: ports.keyRoot,
  })
  client.onEvent(ports.onEvent)
  await client.start().catch((error: unknown) => {
    if (!missedHandshake(error)) throw error
    throw new HostUnavailableError("host_busy", {
      fallbackAllowed: false,
      detail: `the daemon answered its probe but not the session connection's handshake: ${error.message}`,
    })
  })
  ports.bindClient(client)
  if (!spawnedByHonored && input.spawnedBy !== undefined) {
    log("senpi-task host engine does not accept spawnedBy; opening the child without ancestry", {
      socket: ports.socketPath,
      engineVersion: identity.engineVersion,
    })
  }
  // A transcript's first persona is never replaced, and naming another is refused: a session that has one is opened
  // naming none, so it goes on under exactly the policy it had.
  const recorded = input.persona !== undefined && (await recordsPersona(input.sessionPath))
  const requested = recorded ? withoutPersona(input) : input
  const wire = toWireOpen(spawnedByHonored ? requested : withoutSpawnedBy(requested))
  const open = () =>
    client.openSession(wire).catch(async (error: unknown) => {
      if (!isPersonaMismatch(error)) throw error
      await closeSessionUnderAnotherPersona(client, input.sessionPath)
      return client.openSession(wire)
    })
  const opened = await open().catch(async (error: unknown) => {
    ports.bindClient(undefined)
    await client.stop()
    const { isTransportGoneError } = await loadSenpiBarrel()
    if (isTransportGoneError(error)) {
      throw new HostUnavailableError("host_unreachable", {
        fallbackAllowed: false,
        detail: `the host went away during open_session: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
    throw toOpenFailure(error, input.sessionPath)
  })
  return { opened, identity }
}

/** Whether the transcript holds the engine's durable `session-persona` entry. */
async function recordsPersona(sessionPath: string): Promise<boolean> {
  const transcript = createReadStream(sessionPath, "utf8")
  try {
    for await (const line of createInterface({ input: transcript, crlfDelay: Number.POSITIVE_INFINITY })) {
      if (line.includes('"session-persona"') && isPersonaEntry(line)) return true
    }
    return false
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  } finally {
    transcript.destroy()
  }
}

function isPersonaEntry(line: string): boolean {
  const entry: unknown = JSON.parse(line)
  return (
    typeof entry === "object" &&
    entry !== null &&
    "type" in entry &&
    entry.type === "custom" &&
    "customType" in entry &&
    entry.customType === "session-persona"
  )
}

/**
 * The host still holds this child's session under another tool policy (one opened before the child had it), and a
 * session's persona never changes. It is closed so the open can reload its transcript under this one. Taking a hold by
 * id runs nothing, so the child is never opened without its policy.
 */
async function closeSessionUnderAnotherPersona(client: HostRpcClient, sessionPath: string): Promise<void> {
  const rows = await client.listSessions?.({ include_workers: true })
  const held = rows?.find((row) => row.sessionPath === sessionPath)
  const refuse = (why: string) =>
    new HostSessionOpenError(
      "persona_mismatch",
      sessionPath,
      `the child's session runs under another tool policy and ${why}, so it was not reused; start the task again`,
    )
  if (held?.durableSessionId === undefined || client.attachSession === undefined) throw refuse("cannot be closed")
  if (held.attachments !== 0) throw refuse("another connection is attached to it")
  await client.closeSession(await client.attachSession(held.sessionId, held.durableSessionId))
}

/**
 * The engine client's second handshake ran out: the supervisor's typed `host_overloaded`, or no answer within the
 * engine's `SOCKET_HANDSHAKE_TIMEOUT_MS`. The host proved itself to the probe a moment ago, so it is busy, not gone.
 */
function missedHandshake(error: unknown): error is Error {
  if (!(error instanceof Error)) return false
  if ("code" in error) return error.code === "host_overloaded"
  return error.message.startsWith("RPC authentication timed out on ")
}

function withoutSpawnedBy(input: HostSessionOpenInput): HostSessionOpenInput {
  const { spawnedBy: _spawnedBy, ...rest } = input
  return rest
}

function withoutPersona(input: HostSessionOpenInput): HostSessionOpenInput {
  const { persona: _persona, ...rest } = input
  return rest
}
