import { realpathSync, writeFile } from "@oh-my-opencode/memory-core/fs"
import { basename, dirname, join } from "node:path"

export const CHILD_WRITE_CONFINEMENT_FILENAME = "write-confinement.mjs"
/**
 * The flag the guard registers once it is in force and the parent passes to the child. senpi only warns when an
 * extension fails to load, but exits on an unknown option before the session starts: no guard, no model request.
 */
export const CHILD_WRITE_CONFINEMENT_FLAG = "omo-write-confinement"

// Characters HFS+ leaves out when it compares names, so git does too.
const UNSEEN = "[\\u200c-\\u200f\\u202a-\\u202e\\u206a-\\u206f\\ufeff]*"
const spelled = (name: string) => [...name].map((char) => (char === "." ? "\\." : char) + UNSEEN).join("")
const CONTROL_NAMES = [".git", ".gitattributes", ".gitignore", ".gitmodules"].map(spelled).join("|")
// The Windows 8.3 short names of those: `GIT~1`, `GITATT~1`, and the hashed `GI7D29~1` form.
const SHORT_NAMES = "(git|gitatt|gitign|gitmod|gi7d29?|gi250a?|gi7eba?)~\\d+"

/**
 * A name git reads as one of its control files, in any case. Like git, it looks past characters HFS+ ignores and the
 * trailing dots, spaces and stream names NTFS drops. `.github` or `.gitkeep` are ordinary names.
 */
export const GIT_OWN_NAME = new RegExp(`^${UNSEEN}(${CONTROL_NAMES}|${SHORT_NAMES})[. ]*([:\\\\]|$)`, "i")

/**
 * The reflection or dream child may write only inside its own worktree (MEMORY_DIR), outside every name git keeps for itself, plus the
 * commit message file the harness reads (#17576). It may read only there and the files prepared for the run.
 * The child sees absolute paths of the parent memory repository in
 * its transcript; an edit there lands outside the run, which then ends `no_changes` and leaves the parent dirty, so
 * every later memory write is refused. The OS sandbox grants only the active run's worktree and session dir, but it
 * does not run under `sandbox: "off"`, an unavailable sandbox under `"auto"`, or on Windows; this extension holds
 * everywhere.
 *
 * A path's spelling is checked before anything looks at the disk: opening a UNC path makes Windows contact that
 * server and offer the user's sign-in. senpi's permission stage looks a `read` path up before any extension hook
 * runs, so the refusal of remote paths also sits on the `fs.promises` calls that stage makes. Drive letters, colons,
 * trailing dots or spaces and backslash shares mean something else only to Windows; elsewhere they are ordinary names.
 *
 * Inside the worktree it also keeps existing notes (#16207): `write` only creates files, a note marked `read_only: true`
 * stays as it is, and only a dream changes `notes/facts/`. `revert_file` takes an edit back to the run's launch commit and
 * `delete_file` deletes, so neither needs an empty `write`.
 *
 * It is loaded with `--extension` even under `--no-extensions` (senpi loads explicit paths either way), so it never
 * depends on omo's own extension, which is off inside the child.
 *
 * Tools are denied by default: a call runs only under a name in the guard's table, and only when senpi resolves that
 * name to the implementation the table binds it to. Built-in `edit`/`write` are confined via senpi's
 * filesystem policy (`pi.registerFilesystemPolicy`, canonical symlink-resolved target right before I/O, non-bypassable
 * by approval modes; hosts without that API fall back to blocking every `edit`/`write` fail-closed). For GPT models
 * senpi's `gpt-apply-patch` swaps `edit`/`write` for `apply_patch` where the tool allowlist admits it (the child's
 * does not). It writes without consulting the filesystem policy, so a `tool_call` handler mirrors its parser
 * (`parser.ts`/`text.ts`) and confines every Add/Update/Delete/Move target to the same canonical boundary.
 */
export function writeChildWriteConfinement(
  path: string,
  input: {
    readonly memoryDir: string
    /** The run's own files the child is told to read. */
    readonly inputs: readonly string[]
    readonly commitMessage: string
    readonly baseSha: string
    readonly kind: "reflection" | "dream"
    /** Whose rules for spelling a path apply; the host's when absent. */
    readonly platform?: NodeJS.Platform
  },
): Promise<void> {
  const roots = {
    memoryDir: input.memoryDir,
    root: realpathSync.native(input.memoryDir),
    flag: CHILD_WRITE_CONFINEMENT_FLAG,
    guard: path,
    inputs: [...input.inputs, input.commitMessage].map((path) =>
      join(realpathSync.native(dirname(path)), basename(path)),
    ),
    commitMessage: join(realpathSync.native(dirname(input.commitMessage)), basename(input.commitMessage)),
    baseSha: input.baseSha,
    dream: input.kind === "dream",
    windows: (input.platform ?? process.platform) === "win32",
  }
  return writeFile(
    path,
    `const ROOTS = ${JSON.stringify(roots)}\nconst GIT_OWN_NAME = ${GIT_OWN_NAME}\n${CONFINEMENT_MODULE}`,
    "utf8",
  )
}

const CONFINEMENT_MODULE = `import { execFileSync } from "node:child_process"
import { lstatSync, mkdirSync, promises, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

function insideTree(root, target) {
  const rest = relative(root, target)
  if (rest === "" || rest === ".." || rest.startsWith(".." + sep) || isAbsolute(rest)) return false
  // relative() ignores case on Windows, where a folder can still tell two cases apart.
  if (!target.startsWith(root + sep)) return false
  return !rest.split(sep).some((part) => GIT_OWN_NAME.test(part))
}

function allowed(target) {
  return target === ROOTS.commitMessage || insideTree(ROOTS.root, target)
}

function readable(target) {
  return target === ROOTS.root || insideTree(ROOTS.root, target) || ROOTS.inputs.includes(target)
}

// UNC and device paths, in both slash styles on Windows. Elsewhere a backslash is an ordinary character.
const REMOTE = ROOTS.windows ? /^[\\\\/]{2}|^[\\\\/]\\?\\?[\\\\/]/ : /^\\/\\//
const UNICODE_SPACES = /[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g

/** A UNC or device path outside the run's own folders, which may themselves be on a share. */
function remote(path) {
  if (!REMOTE.test(path)) return false
  const spelled = normalize(path)
  return ![ROOTS.memoryDir, ROOTS.root, ...ROOTS.inputs].some((own) => spelled === normalize(own) || spelled.startsWith(normalize(own) + sep))
}

/** What is wrong with the way a path is written, or undefined. Reads no file system. */
function misspelling(written) {
  // The forms senpi's tools accept for one path: other spaces, a leading @, quotes, a file URL.
  let path = written.replace(UNICODE_SPACES, " ").replace(/^@/, "")
  path = /^\\s*@?(["'])(.+)\\1\\s*$/.exec(path)?.[2] ?? path
  if (/^\\s*file:/i.test(path)) {
    try {
      path = fileURLToPath(path.trim())
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      return "it is not the URL of a local file"
    }
  }
  if (remote(path.trimStart())) return "it is a network or device path"
  if (!ROOTS.windows) return undefined
  const drive = /^\\s*[A-Za-z]:/.exec(path)?.[0] ?? ""
  const rest = path.slice(drive.length)
  if (drive !== "" && !/^[\\\\/]/.test(rest)) return "it is relative to a drive's current folder"
  if (rest.includes(":")) return "it has a colon after the drive"
  if (rest.split(/[\\\\/]/).some((part) => part !== "." && part !== ".." && /[. ]$/.test(part))) return "a name in it ends in a dot or a space"
  return undefined
}

/** Why a call is refused for how one of its paths is written, or undefined. */
function spellingRefusal(paths) {
  for (const path of paths) {
    const problem = typeof path === "string" ? misspelling(path) : undefined
    if (problem !== undefined) return path + " is not a path this run accepts: " + problem + ". Use a plain path under MEMORY_DIR=" + ROOTS.memoryDir + "."
  }
  return undefined
}

/** The paths a call names, search roots included. */
function pathArguments(toolName, input) {
  return [input?.path, toolName === "find" ? input?.pattern : undefined, toolName === "grep" ? input?.glob : undefined].flat()
}

// senpi's permission stage asks these about a read's path before any tool_call handler runs.
function refuseRemoteLookups() {
  for (const name of ["lstat", "stat", "readlink", "readdir", "realpath"]) {
    const lookup = promises[name]
    promises[name] = (path, ...rest) =>
      remote(String(path))
        ? Promise.reject(Object.assign(new Error("UNC and device paths are refused: " + path), { code: "EACCES" }))
        : lookup.call(promises, path, ...rest)
  }
}

const READING_TOOLS = ["read", "grep", "find", "ls"]

// Every tool the child may call, and the source senpi must report for it: its own built-in, or this file.
const TOOLS = new Map([
  ...[...READING_TOOLS, "edit", "write"].map((name) => [name, "builtin:" + name]),
  ["apply_patch", "<builtin:gpt-apply-patch>"],
  ...["read_line", "revert_file", "delete_file"].map((name) => [name, ROOTS.guard]),
])

/** Asked at each call: a provider's extension, MCP or a skill can register a tool under one of these names later. */
function fromItsSource(pi, name) {
  const source = TOOLS.get(name)
  const tools = typeof pi.getAllTools === "function" ? pi.getAllTools() : []
  const path = tools.find((tool) => tool.name === name)?.sourceInfo?.path
  if (source === undefined || path === undefined) return false
  return source === ROOTS.guard ? resolve(path) === resolve(source) : path === source
}

/** An entry that cannot be resolved is left out. */
function excluded(canonicalPath) {
  try {
    return remote(canonicalPath) || !readable(realTarget(resolve(canonicalPath)))
  } catch {
    return true
  }
}

const FACTS = "notes/facts/"
const NEVER_DELETED = ["system/agreements.md", "system/boundaries.md"]
// The commit message file lies outside MEMORY_DIR; a model that names a file for it inside would commit it as memory.
const NAMED_FOR_THE_MESSAGE = /^\\$?commit[-_]?message([-_]path)?\\.md$/i
const SKILL_FILE = /^skills\\/[^/]+\\//i
const READ_ONLY = /^---\\r?\\n(?:(?!---).*\\r?\\n)*?read_only:[ \\t]*["']?true["']?[ \\t]*\\r?\\n/

function exists(target) {
  try {
    lstatSync(target)
    return true
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false
    throw error
  }
}

function repositoryPath(target) {
  return relative(ROOTS.root, target).split(sep).join("/")
}

/** Why this run may not do that to a file it can reach, or undefined. */
function protection(action, target) {
  if (target === ROOTS.commitMessage) {
    return action === "delete" ? "The commit message file cannot be deleted or moved; overwrite it with \`write\`." : undefined
  }
  const path = repositoryPath(target)
  if (!ROOTS.dream && path.toLowerCase().startsWith(FACTS)) {
    return path + ": only the facts writer and dreams change " + FACTS + ". Put what you learned into another note."
  }
  if (!exists(target)) {
    const isNote = path.toLowerCase().endsWith(".md") ? !NAMED_FOR_THE_MESSAGE.test(path) : SKILL_FILE.test(path)
    if (action !== "create" || isNote) return undefined
    return (
      path +
      " is not a memory file: new files are \`.md\` notes or files of a skill. The commit message is not kept in memory; write it to COMMIT_MESSAGE_PATH=" +
      ROOTS.commitMessage +
      "."
    )
  }
  if (action === "create") {
    return (
      path +
      " already exists, and \`write\` only creates new files. Change it with \`edit\`, take your changes back with \`revert_file\`, or remove it with \`delete_file\`."
    )
  }
  if (action === "delete" && NEVER_DELETED.includes(path.toLowerCase())) return path + " may not be deleted or moved."
  if (lstatSync(target).isFile() && READ_ONLY.test(readFileSync(target, "utf8"))) return path + " is marked read_only: true and stays as it is."
  return undefined
}

function realTarget(path) {
  const missing = []
  let existing = path
  for (;;) {
    let found = true
    try {
      lstatSync(existing)
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error
      found = false
    }
    if (found) return join(realpathSync.native(existing), ...missing)
    const parent = dirname(existing)
    if (parent === existing) return path
    missing.unshift(basename(existing))
    existing = parent
  }
}

const BEGIN_PATCH = "*** Begin Patch"
const END_PATCH = "*** End Patch"
const EOF_MARKER = "*** End of File"
const FILE_HEADERS = [
  ["add", "*** Add File: "],
  ["delete", "*** Delete File: "],
  ["update", "*** Update File: "],
]
const MOVE_MARKER = "*** Move to: "

function parseFileHeader(line) {
  const trimmed = line.trim()
  for (const [kind, marker] of FILE_HEADERS) {
    if (trimmed.startsWith(marker)) return { kind, path: trimmed.slice(marker.length) }
  }
  return undefined
}

function parseMoveTo(line) {
  const trimmed = line.trimEnd()
  return trimmed.startsWith(MOVE_MARKER) ? trimmed.slice(MOVE_MARKER.length) : undefined
}

function parseApplyPatchOps(rawInput) {
  const raw =
    typeof rawInput === "string"
      ? rawInput
      : rawInput && typeof rawInput === "object" && typeof rawInput.input === "string"
        ? rawInput.input
        : undefined
  if (raw === undefined) return { ok: false, reason: "the patch input is missing" }
  const lf = raw.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n").trim()
  const heredoc = lf.match(/^(?:cat\\s+)?<<['"]?(\\w+)['"]?\\s*\\n([\\s\\S]*?)\\n\\1\\s*$/)
  const normalized = (heredoc?.[2] ?? lf).trim()
  const lines = normalized.split("\\n")
  const endIndex = lines[lines.length - 1]?.trim() === END_PATCH ? lines.length - 1 : -1
  if (lines[0]?.trim() !== BEGIN_PATCH || endIndex < 0) {
    return { ok: false, reason: "the patch envelope is invalid" }
  }
  const ops = []
  let index = 1
  while (index < endIndex) {
    const line = (lines[index] ?? "").trim()
    if (line === "") {
      index++
      continue
    }
    const header = parseFileHeader(line)
    if (!header) return { ok: false, reason: "the patch contains an invalid hunk header" }
    if (header.kind === "add") {
      ops.push({ kind: "add", path: header.path })
      index++
      while (index < endIndex) {
        const nextLine = lines[index] ?? ""
        if (nextLine.trim().startsWith("*** ")) break
        if (!nextLine.startsWith("+")) return { ok: false, reason: "the add hunk is malformed" }
        index++
      }
      continue
    }
    if (header.kind === "delete") {
      ops.push({ kind: "delete", path: header.path })
      index++
      continue
    }
    ops.push({ kind: "update", path: header.path })
    index++
    const movePath = parseMoveTo(lines[index] ?? "")
    if (movePath !== undefined) {
      ops.push({ kind: "move", from: header.path, path: movePath })
      index++
    }
    let chunks = 0
    while (index < endIndex) {
      const nextLine = lines[index] ?? ""
      if (nextLine.trim() === "") {
        index++
        continue
      }
      if (nextLine.startsWith("*** ")) break
      if (!nextLine.startsWith("@@") && chunks > 0) {
        return { ok: false, reason: "the update hunk is malformed" }
      }
      if (nextLine.startsWith("@@")) {
        while (index < endIndex) {
          const ctxLine = lines[index] ?? ""
          if (ctxLine === "@@" || ctxLine.startsWith("@@ ")) {
            index++
            continue
          }
          break
        }
      }
      let parsedLines = 0
      while (index < endIndex) {
        const hunkLine = lines[index] ?? ""
        if (hunkLine === EOF_MARKER) {
          if (parsedLines === 0) return { ok: false, reason: "the update hunk is empty" }
          index++
          break
        }
        if (hunkLine.startsWith("@@") || hunkLine.startsWith("*** ")) break
        const prefix = hunkLine[0]
        if (prefix === undefined || prefix === " " || prefix === "-" || prefix === "+") {
          parsedLines++
          index++
        } else if (parsedLines > 0) {
          break
        } else {
          return { ok: false, reason: "the update hunk contains an unexpected line" }
        }
      }
      if (parsedLines === 0) return { ok: false, reason: "the update hunk is empty" }
      chunks++
    }
    if (chunks === 0 && movePath === undefined) return { ok: false, reason: "the update hunk is empty" }
  }
  if (ops.length === 0) return { ok: false, reason: "the patch contains no file operations" }
  return { ok: true, ops }
}

const PATCH_ACTIONS = { add: "create", update: "change", delete: "delete" }

function git(...args) {
  return execFileSync("git", ["--literal-pathspecs", ...args], { cwd: ROOTS.root, maxBuffer: 1 << 28, windowsHide: true })
}

/** The file's content in the commit this run started from, or undefined when it is not in it. */
function launchContent(target) {
  const entry = git("ls-tree", "-z", ROOTS.baseSha, "--", repositoryPath(target)).toString("utf8")
  if (entry === "") return undefined
  const [, type, id] = entry.slice(0, entry.indexOf("\\t")).split(" ")
  if (type !== "blob") throw new Error(repositoryPath(target) + " is not a file.")
  return git("cat-file", "blob", id)
}

function revertFile(target) {
  if (target === ROOTS.commitMessage) throw new Error("The commit message file is not part of the memory repository.")
  const content = launchContent(target)
  if (content !== undefined) {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
    return "Restored " + repositoryPath(target) + " to what it was when this run started."
  }
  if (!exists(target)) throw new Error(repositoryPath(target) + " did not exist when this run started, and does not now.")
  unlinkSync(target)
  return "Removed " + repositoryPath(target) + ", which this run had created."
}

function deleteFile(target) {
  const reason = protection("delete", target)
  if (reason !== undefined) throw new Error(reason)
  if (!exists(target)) throw new Error(repositoryPath(target) + " does not exist.")
  if (!lstatSync(target).isFile()) throw new Error(repositoryPath(target) + " is not a file.")
  unlinkSync(target)
  return "Deleted " + repositoryPath(target) + "."
}

function fileTool(name, description, run) {
  return {
    name,
    label: name,
    description,
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Path of the file, absolute or relative to MEMORY_DIR" } },
      required: ["path"],
    },
    executionMode: "sequential",
    async execute(_id, { path }) {
      const target = realTarget(resolve(ROOTS.root, path))
      if (!allowed(target)) throw new Error(refusalMessage(path))
      return { content: [{ type: "text", text: run(target) }], details: undefined }
    },
  }
}

// senpi's read returns nothing for a line over 50KB and points at a shell the child does not have.
const LINE_PIECE = 12000

const READ_LINE_TOOL = {
  name: "read_line",
  label: "read_line",
  description:
    "Read one line that is too long for read, a piece at a time. Use it only when read says a line exceeds its limit.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path of the file, absolute or relative to MEMORY_DIR" },
      line: { type: "integer", minimum: 1, description: "Line number, as read counts it" },
      offset: { type: "integer", minimum: 0, description: "Characters of the line to skip (default 0)" },
    },
    required: ["path", "line"],
  },
  async execute(_id, { path, line, offset = 0 }) {
    const target = realTarget(resolve(ROOTS.root, path))
    if (!readable(target)) throw new Error(readRefusalMessage(path))
    const lines = readFileSync(target, "utf8").split("\\n")
    const text = lines[line - 1]
    if (text === undefined) throw new Error(path + " has " + lines.length + " lines.")
    let end = Math.min(text.length, offset + LINE_PIECE)
    // A piece never ends between the two halves of one character.
    if (end < text.length && /[\\uD800-\\uDBFF]/.test(text[end - 1])) end -= 1
    const more = end < text.length ? " Continue with offset " + end + "." : ""
    const note = "[Characters " + offset + "-" + end + " of " + text.length + " in line " + line + "." + more + "]"
    return { content: [{ type: "text", text: text.slice(offset, end) + "\\n" + note }], details: undefined }
  },
}

function refusalMessage(target) {
  return (
    "Writes outside this run's memory worktree are refused: " +
    target +
    " is not under MEMORY_DIR=" +
    ROOTS.memoryDir +
    ". Make the change under MEMORY_DIR (the same repository-relative path), and the harness commits it."
  )
}

function readRefusalMessage(target) {
  return (
    "Reads outside this run's memory worktree and its input files are refused: " +
    target +
    " is not under MEMORY_DIR=" +
    ROOTS.memoryDir +
    ". For a memory file, read the same repository-relative path under MEMORY_DIR."
  )
}

export default function confineReflectionChild(pi) {
  refuseRemoteLookups()
  const registered =
    typeof pi.registerFilesystemPolicy === "function"
      ? pi.registerFilesystemPolicy({
          check({ operation, canonicalPath, toolName }) {
            if (remote(canonicalPath)) return { allow: false, reason: readRefusalMessage(canonicalPath) }
            const target = realTarget(resolve(canonicalPath))
            if (operation !== "write") {
              return readable(target) ? { allow: true } : { allow: false, reason: readRefusalMessage(canonicalPath) }
            }
            const reason = allowed(target)
              ? protection(toolName === "write" ? "create" : "change", target)
              : refusalMessage(canonicalPath)
            return reason === undefined ? { allow: true } : { allow: false, reason }
          },
          // A link inside the worktree can lead out of it; a walk leaves such entries out.
          excludesEntry: excluded,
        })
      : undefined
  const policyApplied = registered !== undefined && registered?.applied !== false
  const walksFiltered = registered?.entryPruning === true

  pi.registerTool(
    fileTool(
      "revert_file",
      "Take back every change this run made to one memory file: restores it to its content at the start of the run, or removes it if this run created it.",
      revertFile,
    ),
  )
  pi.registerTool(fileTool("delete_file", "Delete one memory file.", deleteFile))
  pi.registerTool(READ_LINE_TOOL)

  pi.on("tool_call", (event, ctx) => {
    if (!TOOLS.has(event.toolName)) {
      return { block: true, reason: event.toolName + " is not one of this run's tools: " + [...TOOLS.keys()].join(", ") + "." }
    }
    if (!fromItsSource(pi, event.toolName)) {
      return { block: true, reason: "This " + event.toolName + " belongs to another extension; the reflection child runs only its own tools." }
    }
    // Every path the call names, before anything below looks one up.
    const spelling = spellingRefusal(pathArguments(event.toolName, event.input))
    if (spelling !== undefined) return { block: true, reason: spelling }
    if (!walksFiltered && ["grep", "find", "ls"].includes(event.toolName)) {
      return { block: true, reason: "This senpi cannot keep a walk inside MEMORY_DIR, so the reflection child may only read single files." }
    }
    if (event.toolName === "apply_patch") {
      const parsed = parseApplyPatchOps(event.input)
      if (!parsed.ok) {
        return {
          block: true,
          reason: "apply_patch refused: " + parsed.reason + ". Only files under MEMORY_DIR=" + ROOTS.memoryDir + " can be changed.",
        }
      }
      try {
        const cwd = ctx?.cwd ?? process.cwd()
        const written = spellingRefusal(parsed.ops.flatMap((op) => [op.path, op.from]))
        if (written !== undefined) return { block: true, reason: "apply_patch refused: " + written }
        for (const op of parsed.ops) {
          if (op.path.length === 0) return { block: true, reason: refusalMessage("(empty path)") }
          const target = realTarget(resolve(cwd, op.path))
          if (!allowed(target)) return { block: true, reason: refusalMessage(op.path) }
          const reason =
            op.kind === "move"
              ? (protection("delete", realTarget(resolve(cwd, op.from))) ?? protection("create", target))
              : protection(PATCH_ACTIONS[op.kind], target)
          if (reason !== undefined) return { block: true, reason: "apply_patch refused: " + reason }
        }
        return undefined
      } catch (error) {
        return {
          block: true,
          reason:
            "apply_patch refused: the patch paths could not be checked (" +
            (error?.code ?? String(error)) +
            "). Only files under MEMORY_DIR=" +
            ROOTS.memoryDir +
            " can be changed.",
        }
      }
    }
    if (!policyApplied && [...READING_TOOLS, "read_line", "edit", "write"].includes(event.toolName)) {
      return { block: true, reason: "This senpi cannot confine file access to MEMORY_DIR, so the reflection child has none." }
    }
    return undefined
  })
  // Last, so the child starts only once everything above is in force (CHILD_WRITE_CONFINEMENT_FLAG).
  if (policyApplied) pi.registerFlag(ROOTS.flag, { type: "boolean" })
}
`
