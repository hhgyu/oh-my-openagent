import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const PACKAGE_ROOT = resolve(import.meta.dir, "..")
const REPO_ROOT = resolve(PACKAGE_ROOT, "..", "..")

/**
 * A throwaway npm install of this package: the real launcher, this checkout's engine, and a plugin whose one
 * extension is `extension` beside the built device-account sidecar the launcher's boot claim loads.
 */
export function npmPackage(home: string, extension: string): string {
  const root = join(home, "pkg")
  const extensions = join(root, "plugin", "extensions")
  mkdirSync(extensions, { recursive: true })
  cpSync(join(PACKAGE_ROOT, "bin"), join(root, "bin"), { recursive: true })
  cpSync(join(PACKAGE_ROOT, "package.json"), join(root, "package.json"))
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"))
  symlinkSync(
    join(REPO_ROOT, "packages", "omo-senpi", "plugin", "extensions", "omo-device-account.js"),
    join(extensions, "omo-device-account.js"),
  )
  symlinkSync(extension, join(extensions, "fixture.ts"))
  writeFileSync(
    join(root, "plugin", "package.json"),
    JSON.stringify({
      name: "omo-launch-fixture",
      private: true,
      type: "module",
      pi: { extensions: ["./extensions/fixture.ts"] },
    }),
  )
  return root
}
