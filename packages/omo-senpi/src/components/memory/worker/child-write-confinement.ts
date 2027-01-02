import { readFileSync, realpathSync, writeFile } from "@oh-my-opencode/memory-core/fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const CHILD_WRITE_CONFINEMENT_FILENAME = "write-confinement.mjs"
/**
 * The flag the guard registers once it is in force and the parent passes to the child. senpi only warns when an
 * extension fails to load, but exits on an unknown option before the session starts: no guard, no model request.
 */
export const CHILD_WRITE_CONFINEMENT_FLAG = "omo-write-confinement"

// The guard program ships as a file beside the bundle, like the persona assets, and like them is read once per process:
// a global install can replace that tree under a running parent. A failed read is not kept.
const programByPath = new Map<string, string>()

function loadGuardProgram(path: string): string {
  const cached = programByPath.get(path)
  if (cached !== undefined) return cached
  const program = readFileSync(path, "utf8")
  programByPath.set(path, program)
  return program
}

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
export async function writeChildWriteConfinement(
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
    /** The shipped guard program; the one beside this module when absent. */
    readonly programPath?: string
  },
): Promise<void> {
  const program = loadGuardProgram(
    input.programPath ?? join(dirname(fileURLToPath(import.meta.url)), "write-confinement-guard.mjs"),
  )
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
  await writeFile(
    path,
    `const ROOTS = ${JSON.stringify(roots)}\nconst GIT_OWN_NAME = ${GIT_OWN_NAME}\n${program}`,
    "utf8",
  )
}
