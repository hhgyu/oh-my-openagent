/** The launcher names its files by absolute path; a relative one would be looked up in the folder a process starts in. */
const OWN_RUNTIME_OPTION = /^--(?:no-env-file$|(?:config|tsconfig-override)=(?:\/|\\\\|[A-Za-z]:[\\/]))/

const BUN_EXECUTABLE = /(?:^|[\\/])bun(?:-profile)?(?:\.exe)?$/i

/**
 * The runtime options omo's launcher starts Bun with, so that no runtime configuration is read from the user's folder.
 * A process that starts omo or the engine again with its own runtime passes them on. Empty under Node and in the binary.
 */
export function inheritedRuntimeArgs(execArgv: readonly string[] = process.execArgv): string[] {
  return execArgv.filter((argument) => OWN_RUNTIME_OPTION.test(argument))
}

/**
 * The runtime options for starting `command` on a script in the user's folder: the inherited ones and, when `command`
 * is Bun, the null device in place of each configuration file they leave unnamed. Node refuses these options and gets none.
 */
export function childRuntimeArgs(command: string, execArgv: readonly string[] = process.execArgv): string[] {
  const inherited = inheritedRuntimeArgs(execArgv)
  if (!BUN_EXECUTABLE.test(command)) return inherited
  const nothing = process.platform === "win32" ? "\\\\.\\NUL" : "/dev/null"
  const isolation = [`--config=${nothing}`, "--no-env-file", `--tsconfig-override=${nothing}`]
  const option = (argument: string) => argument.split("=", 1)[0]
  const named = new Set(inherited.map(option))
  return [...inherited, ...isolation.filter((argument) => !named.has(option(argument)))]
}
