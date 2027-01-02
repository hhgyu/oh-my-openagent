// What one `system/` note contributes to the compiled prompt. The compiler and every size estimate read it
// from here, so a size is never measured on text the model does not receive.

import { renderAgreementsSection } from "../agreements/render"
import { AGREEMENTS_PATH } from "../agreements/types"
import { isMemoryExpired, memoryExpiresAtMs } from "../memfs/expiry"
import { parseMemoryFile } from "../memfs/frontmatter"
import { redactSecretLikeMaterial } from "../sync/redact"
import type { CompiledSystemFile } from "./render"

export const PERSONA_PATH = "system/persona.md"
export const IDENTITY_PATH = "system/identity.md"

export interface SystemNote extends CompiledSystemFile {
  readonly expiresAtMs?: number
}

/** `undefined` when the header cannot be parsed: the prompt leaves such a note out. */
export function parseSystemNote(relativePath: string, content: string): SystemNote | undefined {
  try {
    const parsed = parseMemoryFile(content)
    const expiresAtMs = memoryExpiresAtMs(parsed.frontmatter)
    return {
      relativePath,
      body: redactSecretLikeMaterial(parsed.body),
      description: redactSecretLikeMaterial(parsed.frontmatter.description),
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    }
  } catch {
    return undefined
  }
}

/** The note's own text as the prompt carries it at `asOfMs`; empty when the prompt leaves the note out. */
export function systemNotePromptText(note: SystemNote | undefined, asOfMs: number): string {
  if (note === undefined || isMemoryExpired(note.expiresAtMs, asOfMs)) return ""
  if (note.relativePath === AGREEMENTS_PATH) return renderAgreementsSection(note.body)
  const body = note.body.trimEnd()
  if (note.relativePath === PERSONA_PATH || note.relativePath === IDENTITY_PATH) return body
  return [note.description.trim(), body].filter((part) => part.length > 0).join("\n")
}
