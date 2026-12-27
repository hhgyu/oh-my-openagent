import { isRecord } from "@oh-my-opencode/utils/record-type-guard"

export interface ToolExecuteOutputShape {
  title: string
  metadata: unknown
}

export function getRuleInjectionFilePath(output: ToolExecuteOutputShape): string | null {
  const metadata = output.metadata as Record<string, unknown> | null
  const metadataFilePath = metadata && typeof metadata === "object" ? metadata.filePath : undefined

  if (typeof metadataFilePath === "string" && metadataFilePath.length > 0) {
    return metadataFilePath
  }

  if (typeof output.title === "string" && output.title.length > 0) {
    return output.title
  }

  return null
}

const PATCHED_PATH_HEADER = /^\*\*\* (Add File|Update File|Move to):(.*)$/

/** The files an apply_patch call left behind: moves report their target, deletions nothing. */
export function getPatchedFilePaths(metadata: unknown, args: Record<string, unknown> | undefined): string[] {
  const files = isRecord(metadata) && Array.isArray(metadata.files) ? metadata.files.filter(isRecord) : []
  if (files.length > 0) {
    return files.flatMap((file) => {
      const path = file.movePath ?? file.filePath
      return file.type !== "delete" && typeof path === "string" && path.length > 0 ? [path] : []
    })
  }

  const patchText = args?.patchText
  if (typeof patchText !== "string") return []
  const paths: string[] = []
  for (const line of patchText.split(/\r?\n/)) {
    const header = PATCHED_PATH_HEADER.exec(line)
    // OpenCode trims whatever follows the colon, however much space that is.
    const path = header?.[2].trim()
    if (!header || !path) continue
    if (header[1] === "Move to") paths.pop()
    paths.push(path)
  }
  return paths
}
