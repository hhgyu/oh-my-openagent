import type { GitExec } from "./exec"

const LIST_FILTERS = ["config", "--null", "--name-only", "--get-regexp", "^filter\\."]
const OFF = [
  ["clean", ""],
  ["smudge", ""],
  ["process", ""],
  ["required", "false"],
] as const

/**
 * A git that runs no configured clean, smudge or process filter. A reflection worktree holds text a child wrote
 * without repository credentials (#16172); a filter would hand that text to a command that runs with them.
 * The override is injected config, which outranks every config file and info/attributes alike.
 */
export function withoutExternalFilters(exec: GitExec): GitExec {
  const drivers = new Map<string, Promise<readonly string[]>>()

  async function configured(cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv): Promise<readonly string[]> {
    const listed = await exec.run(LIST_FILTERS, { cwd, timeoutMs, env })
    // Exit 1 is git saying no key matches.
    if (listed.code === 1) return []
    if (listed.code !== 0) throw new Error(`could not list the configured git filters: ${listed.stderr.trim()}`)
    const names = listed.stdout.split("\0").filter(Boolean)
    return [...new Set(names.map((key) => key.slice("filter.".length, key.lastIndexOf("."))))]
  }

  return {
    async run(argv, options) {
      const env = options.env ?? process.env
      let listing = drivers.get(options.cwd)
      if (listing === undefined) {
        listing = configured(options.cwd, options.timeoutMs, env)
        drivers.set(options.cwd, listing)
      }
      const injected = Number(env.GIT_CONFIG_COUNT ?? "0")
      const pairs = (await listing).flatMap((driver) => OFF.map(([name, value]) => [`filter.${driver}.${name}`, value]))
      const overridden: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(injected + pairs.length) }
      pairs.forEach(([key, value], index) => {
        overridden[`GIT_CONFIG_KEY_${injected + index}`] = key
        overridden[`GIT_CONFIG_VALUE_${injected + index}`] = value
      })
      return exec.run(argv, { ...options, env: overridden })
    },
  }
}
