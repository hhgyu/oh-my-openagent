import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"

// Fork deviation from upstream 8767cd3b9c, which follows the oh-my-opencode pin of any package not named
// oh-my-opencode. Here a package is the thin oh-my-openagent wrapper only when it is, file for file, what
// oh-my-openagent 5.1.88, 5.1.91 and 5.1.92 published. Those three releases differ only in "version" and the
// "dependencies.oh-my-opencode" pin, so those two values are the only ones allowed to vary, plus "keywords": registry
// search metadata that nothing on the install path reads, which dropped "librarian" by 5.1.180. Anything else is
// checked as a standalone package that must carry its own Codex installer.

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/

// The published wrapper manifest without "version", "dependencies" and "keywords".
const CANONICAL_MANIFEST = {
  name: "oh-my-openagent",
  description:
    "The Best AI Agent Harness - Batteries-Included OpenCode Plugin with Multi-Model Orchestration, Parallel Background Agents, and Crafted LSP/AST Tools",
  type: "module",
  main: "./index.js",
  types: "./index.d.ts",
  bin: {
    "oh-my-opencode": "bin/oh-my-opencode.js",
    "oh-my-openagent": "bin/oh-my-openagent.js",
    "omo-agent-toolkit": "bin/omo-agent-toolkit.js",
    lazycodex: "bin/lazycodex.js",
    "lazycodex-ai": "bin/lazycodex-ai.js",
  },
  files: ["index.js", "index.d.ts", "server.js", "tui.js", "bin", "oh-my-opencode.schema.json"],
  exports: {
    ".": { types: "./index.d.ts", import: "./index.js" },
    "./server": "./server.js",
    "./tui": "./tui.js",
    "./schema.json": "./oh-my-opencode.schema.json",
    "./package.json": "./package.json",
  },
  author: "YeonGyu-Kim",
  license: "SUL-1.0",
  repository: { type: "git", url: "git+https://github.com/code-yeongyu/oh-my-openagent.git" },
  bugs: { url: "https://github.com/code-yeongyu/oh-my-openagent/issues" },
  homepage: "https://github.com/code-yeongyu/oh-my-openagent#readme",
}

const BIN_SHIM = (binName) =>
  [
    "#!/usr/bin/env node",
    "// The launcher reads OMO_INVOCATION_NAME before argv[1], which names this file rather than the bin the user typed.",
    `process.env.OMO_INVOCATION_NAME ??= "${binName}"`,
    `// The payload records this as the distribution a Codex install came from (doctor's "Distribution:").`,
    `process.env.OMO_DISTRIBUTION_NAME = "oh-my-openagent"`,
    `await import("oh-my-opencode/bin/oh-my-opencode.js")`,
    "",
  ].join("\n")

const RE_EXPORT = (specifier) => `export { default } from "${specifier}"\nexport * from "${specifier}"\n`

// Every published file except package.json and the JSON schema, with its exact content.
const CANONICAL_FILES = {
  ...Object.fromEntries(Object.entries(CANONICAL_MANIFEST.bin).map(([name, path]) => [path, BIN_SHIM(name)])),
  "index.js": RE_EXPORT("oh-my-opencode"),
  "index.d.ts": RE_EXPORT("oh-my-opencode"),
  "server.js": RE_EXPORT("oh-my-opencode/server"),
  "tui.js": RE_EXPORT("oh-my-opencode/tui"),
}

// The schema is data for editor autocomplete that nothing on the install path loads, so only its presence is checked;
// pinning its bytes would reject a wrapper for an unrelated schema change.
const PUBLISHED_FILE_SET = [...Object.keys(CANONICAL_FILES), "oh-my-opencode.schema.json", "package.json"].sort()

/** Relative POSIX paths of every entry under `root`, or null when any entry is neither a regular file nor a directory. */
function listRegularFiles(root, prefix = "") {
  const files = []
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    const stat = lstatSync(join(root, relativePath))
    if (stat.isDirectory()) {
      const nested = listRegularFiles(root, relativePath)
      if (nested === null) return null
      files.push(...nested)
    } else if (stat.isFile()) files.push(relativePath)
    else return null
  }
  return files
}

const normalized = (content) => {
  const lf = content.replace(/\r\n/g, "\n")
  return lf.endsWith("\n") ? lf : `${lf}\n`
}

export function hasThinWrapperShape(packageRoot, manifest) {
  const pin = manifest?.dependencies?.["oh-my-opencode"]
  if (typeof manifest?.version !== "string" || !EXACT_VERSION.test(manifest.version)) return false
  if (typeof pin !== "string" || !EXACT_VERSION.test(pin)) return false
  const keywords = manifest.keywords
  if (!Array.isArray(keywords) || !keywords.every((keyword) => typeof keyword === "string")) return false
  const expected = {
    ...CANONICAL_MANIFEST,
    version: manifest.version,
    dependencies: { "oh-my-opencode": pin },
    keywords,
  }
  if (!isDeepStrictEqual(manifest, expected)) return false

  const files = listRegularFiles(packageRoot)
  if (files === null || !isDeepStrictEqual(files.sort(), PUBLISHED_FILE_SET)) return false
  return Object.entries(CANONICAL_FILES).every(
    ([relativePath, content]) => normalized(readFileSync(join(packageRoot, relativePath), "utf8")) === content,
  )
}
