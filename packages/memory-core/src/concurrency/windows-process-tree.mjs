import { execFile, spawnSync } from "node:child_process"

// Port of senpi's agent/env/windows-process-tree.ts (#2999) for Node-compatible QA fixtures.
// ParentProcessId is never rewritten after exit; a newer PID holder is not the recorded parent.
const PROCESS_ROWS = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -gt 0 -and $_.ProcessId -ne $PID } | ForEach-Object {
$created = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }
"{0} {1} {2} {3}" -f $_.ProcessId, $_.ParentProcessId, $created, $_.Name }`
const PROTECTED_IMAGES = new Set([
  "system",
  "smss.exe",
  "csrss.exe",
  "wininit.exe",
  "winlogon.exe",
  "services.exe",
  "lsass.exe",
  "lsaiso.exe",
  "svchost.exe",
])

function parseRows(stdout, strict) {
  const rows = []
  for (const line of stdout.split(/\r?\n/u)) {
    const [pidText, parentText, createdText, ...name] = line.trim().split(/\s+/u)
    const pid = Number(pidText)
    const parentPid = Number(parentText)
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(parentPid) ||
      !/^\d+$/u.test(createdText ?? "")
    ) {
      // A partial process row can hide a protected image or an ancestor link.
      if (strict && Number.isSafeInteger(pid) && pid > 0) return null
      continue
    }
    rows.push({ pid, parentPid, createdAt: BigInt(createdText), name: name.join(" ") })
  }
  return rows
}

const LISTING_ARGS = ["-NoProfile", "-NonInteractive", "-Command", PROCESS_ROWS]
const LISTING_OPTIONS = { encoding: "utf8", windowsHide: true, timeout: 5_000, maxBuffer: 16 * 1024 * 1024 }

/** rootPid belongs to a caller-owned child; rootStartedAt is its spawn-time UTC FILETIME lower bound. */
export function windowsTreeKillArgs(rootPid, run = spawnSync, selfPid = process.pid, rootStartedAt) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || rootPid === selfPid) return []
  return planTreeKillArgs(rootPid, run("powershell.exe", LISTING_ARGS, LISTING_OPTIONS), selfPid, rootStartedAt)
}

/**
 * windowsTreeKillArgs without blocking the event loop: the listing runs through execFile, whose timeout and
 * maxBuffer kill the PowerShell child, and every failure resolves to the same fallback as the synchronous form.
 */
export function windowsTreeKillArgsAsync(rootPid, selfPid = process.pid, rootStartedAt, options) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || rootPid === selfPid) return Promise.resolve([])
  return new Promise((resolve) => {
    try {
      execFile("powershell.exe", LISTING_ARGS, { ...LISTING_OPTIONS, signal: options?.signal }, (error, stdout) => {
        const result = { error, status: error ? null : 0, stdout }
        resolve(planTreeKillArgs(rootPid, result, selfPid, rootStartedAt, options?.identities, options?.rootExitedAt))
      })
    } catch (error) {
      resolve(
        planTreeKillArgs(
          rootPid,
          { error, status: null },
          selfPid,
          rootStartedAt,
          options?.identities,
          options?.rootExitedAt,
        ),
      )
    }
  })
}

// rootExitedAt (UTC FILETIME) bounds a missing root: a process created after it cannot be its child.
function planTreeKillArgs(rootPid, result, selfPid, rootStartedAt, identities, rootExitedAt) {
  function unlistedRoot() {
    if (!identities || !rootStartedAt || rootExitedAt) return []
    // The caller reopens the PID and checks the pinned handle before dispatch.
    identities.set(rootPid, rootStartedAt)
    return ["/F", "/PID", String(rootPid)]
  }
  const failed = result.error || result.status !== 0 || typeof result.stdout !== "string"
  if (failed && !identities) {
    // /T follows a live owned root downward, not into the caller's ancestors. If the root has
    // already exited, taskkill cannot recover its orphans without a successful process listing.
    return ["/F", "/T", "/PID", String(rootPid)]
  }
  const rows = typeof result.stdout === "string" ? parseRows(result.stdout, Boolean(identities)) : []
  if (!rows) return []
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  if (identities && byPid.size !== rows.length) return []
  const ancestors = new Set([selfPid])
  for (let current = byPid.get(selfPid); current !== undefined;) {
    const parent = byPid.get(current.parentPid)
    if (!parent || ancestors.has(parent.pid) || parent.createdAt > current.createdAt) break
    ancestors.add(parent.pid)
    current = parent
  }
  if (ancestors.has(rootPid) || PROTECTED_IMAGES.has(byPid.get(rootPid)?.name.toLowerCase())) return []
  if (failed) return unlistedRoot()
  if (identities && rows.length !== result.stdout.split(/\r?\n/u).filter((line) => line.trim()).length)
    return unlistedRoot()
  if (identities && rows.length === 0) return unlistedRoot()
  if (rows.length === 0) return ["/F", "/PID", String(rootPid)]
  const rootExists = byPid.has(rootPid)
  if (!rootExists && (typeof rootStartedAt !== "bigint" || rootStartedAt <= 0n)) return []
  const exitBound = !rootExists && typeof rootExitedAt === "bigint" && rootExitedAt > 0n ? rootExitedAt : undefined
  if (identities && (!(rootExists ? byPid.get(rootPid)?.createdAt : exitBound) || rows.some((row) => !row.name)))
    return unlistedRoot()
  const tree = new Set([rootPid])
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows) {
      if (tree.has(row.pid) || !tree.has(row.parentPid)) continue
      const parentCreatedAt =
        byPid.get(row.parentPid)?.createdAt ?? (row.parentPid === rootPid ? rootStartedAt : undefined)
      if (
        parentCreatedAt === undefined ||
        parentCreatedAt === 0n ||
        row.createdAt === 0n ||
        row.createdAt < parentCreatedAt ||
        (exitBound !== undefined && row.parentPid === rootPid && row.createdAt > exitBound)
      )
        continue
      tree.add(row.pid)
      grew = true
    }
  }
  const refused = [...tree].some(
    (pid) => ancestors.has(pid) || PROTECTED_IMAGES.has(byPid.get(pid)?.name.toLowerCase()),
  )
  // The missing root is only a traversal anchor, never a kill target (its PID could be reused).
  const pids = (refused ? [rootPid] : [...tree]).filter((pid) => rootExists || pid !== rootPid)
  if (identities) for (const pid of pids) identities.set(pid, byPid.get(pid).createdAt)
  return pids.length === 0 ? [] : ["/F", ...pids.flatMap((pid) => ["/PID", String(pid)])]
}
