// Mirrored in packages/utils/src/escape-for-display.ts; packages/omo-native/test/display-escape-parity.test.ts fails if the two differ.

const UNSAFE_FOR_DISPLAY = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

/** @param {string} text */
export function escapeForDisplay(text) {
  return text.replace(UNSAFE_FOR_DISPLAY, (character) => {
    const code = character.codePointAt(0) ?? 0
    return code > 0xffff ? `\\u{${code.toString(16)}}` : `\\u${code.toString(16).padStart(4, "0")}`
  })
}

/**
 * Report lines as printed. A line can name what a project chose (a config key, a path), so what could change how it
 * reads, or start another line, is shown as an escape.
 * @param {readonly string[]} lines
 */
export const printableLines = (lines) => lines.map((line) => escapeForDisplay(line)).join("\n")
