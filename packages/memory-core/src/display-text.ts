import { redactSecretLikeMaterial } from "./sync/redact"

// Strip terminal and bidi controls while preserving ZWNJ and ZWJ in ordinary text.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the class strips exactly the control characters
const UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb]|(?<![\u1100-\u11ff])[\u115f\u1160](?![\u1100-\u11ff])/g

export function stripDisplayControls(value: string, replacement = ""): string {
  return value.replace(UNSAFE, replacement)
}

// Colour codes, OSC strings (titles, links) and other complete sequences. A stray escape keeps the words after it,
// also a finished one without the command number every real OSC string starts with.
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal sequences start with a control character
const SEQUENCE =
  /(?:\u001b\[|\u009b)(?:[0-9;:?]+[@-~]|[mKJH])|(?:\u001b\]|\u009d)\d+(?:;[^\u0007\u001b\n]*)?(?:\u0007|\u001b\\)/g

// Both are format characters, which the secret scanner reads as a boundary and as nothing at all.
const DROPPED = "\u200b"
const BLANK = "\u2060"

/**
 * Plain text with secrets masked. Control sequences go first, so one cannot split a secret in two. Every other
 * character the display drops, and the odd blanks \v, \f and \r, still stand as a format character while masking:
 * it can be the only boundary the scanner sees. Tabs and line breaks stay white space, so the scanner never joins
 * the words around them.
 */
export function plainText(text: string): string {
  const marked = text
    .replace(SEQUENCE, "")
    .split(/([\t\n\v\f\r])/)
    .map((part) => {
      if (part === "\t" || part === "\n") return part
      if (part === "\v" || part === "\f" || part === "\r") return BLANK
      return stripDisplayControls(part, DROPPED)
    })
    .join("")
  return redactSecretLikeMaterial(marked).replaceAll(DROPPED, "").replaceAll(BLANK, " ")
}
