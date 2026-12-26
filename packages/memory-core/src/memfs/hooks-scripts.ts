import {
  BALANCED_REFERENCE,
  DOUBLE_UNIT,
  ENV_NAME,
  ENV_REFERENCE,
  REFERENCE_WITH_LITERAL,
  SINGLE_UNIT,
} from "../credential-reference"
import { getPostCommitHookScript } from "../sync/mirror"
import { MEMORY_FRONTMATTER_KEYS } from "./frontmatter-keys"

/**
 * Git hook scripts installed into memory repositories, kept as data so the
 * installer can rewrite them verbatim on every git operation.
 *
 * Ported from letta-code src/agent/memory-git-hooks.ts. Two deliberate
 * deviations: the scripts are POSIX sh (letta used bash-only constructs such
 * as herestrings, `echo -e` and `$'\t'`, which break under dash on Linux), and
 * the mirror remote is read from the `omo.*` git config namespace.
 */

/**
 * POSIX-ERE copies of the TypeScript secret pattern classes in `sync/redact.ts`, kept in the
 * SAME ORDER. The hook is a regex-only defense in depth for hand commits: no zero-width or
 * format-character normalisation exists here (that is the authoritative TypeScript gates'
 * job), and ERE has no `\\b`, `(?:...)` or `\\S`, so boundaries and alternations are spelled out.
 */
/**
 * ERE cannot look ahead, so the reference-value exclusion of sync/redact.ts runs as a second stage: each
 * match printed by grep -o is filtered, case-insensitively, through an exclude expression, and only a match
 * that survives counts. Quoted assignments consume through the unescaped closing quote. A bare value ends
 * where the TypeScript value tail ends (whitespace,
 * quotes, angle brackets, commas, closing delimiters), so what follows a value is scanned as its own match
 * (token=$FOO,api_key=hunter2 refuses on api_key) and is never read as part of the value. A balanced
 * reference that itself holds a closing delimiter (${X}, {{x}}, [FILTERED]) is taken whole, with any literal
 * glued after it, so ${X}hunter2 is still one value. The exclusion is anchored to the match's OWN keyword and
 * separator, allows a closing quote on the key (a quoted JSON or YAML key) and one opening quote on the value,
 * and must consume the whole value; the token list mirrors
 * REFERENCE_TOKEN in sync/redact.ts. A value opening with a quote or a delimiter is still screened.
 */
const VALUE_TAIL = `[^]"'<>,})[:space:]]`
const VALUE = `([^[:space:]]${BALANCED_REFERENCE}?|${BALANCED_REFERENCE})${VALUE_TAIL}{0,255}`
const SPACE = "[[:space:]]*"
const SEPARATOR = `["']?${SPACE}[=:]${SPACE}`
const ASSIGNMENT_VALUE = `("${DOUBLE_UNIT}*"|'${SINGLE_UNIT}*'|${REFERENCE_WITH_LITERAL}|${VALUE})`
const REFERENCE_TOKEN =
  `(${ENV_REFERENCE}|os\\.environ(\\.get\\(|\\[)?|\\$\\{${ENV_NAME}\\}|\\{\\{[^}]*\\}\\}|\\[(redacted|filtered)\\]|(redacted|filtered)|` +
  "(bearer|changeme|placeholder|example|none|null|undefined|true|false)|\\*{3})"
const QUOTED_REFERENCE = `(["']?${REFERENCE_TOKEN}|"${SPACE}(${REFERENCE_TOKEN}|<[^<>"]*>)?${SPACE}"|'${SPACE}(${REFERENCE_TOKEN}|<[^<>']*>)?${SPACE}')$`
const MATCH_START = "^[^A-Za-z0-9_]?"

/** Letters of `word` in either case, each optionally separated by whitespace, as split_credential_assignment reads keys. */
const spacedKey = (word: string, separator = SPACE): string =>
  [...word].map((letter) => `[${letter.toUpperCase()}${letter}]`).join(separator)
const SPLIT_KEY = [
  spacedKey("authorization"),
  `${spacedKey("passw")}${SPACE}(${spacedKey("or")}${SPACE})?[Dd]`,
  spacedKey("secret"),
  spacedKey("token"),
  `${spacedKey("api")}${SPACE}[-_]?${SPACE}${spacedKey("key")}`,
].join("|")
const UNSPLIT_KEY = "passw(or)?d|secret|token|api[-_]?key"

export const HOOK_SECRET_PATTERNS: ReadonlyArray<{
  readonly class: string
  readonly ere: string
  readonly exclude?: string
}> = [
  { class: "aws_access_key", ere: "(^|[^A-Za-z0-9_])AKIA[0-9A-Z]{16}([^A-Za-z0-9_]|$)" },
  {
    class: "credential_assignment",
    ere: `(^|[^A-Za-z0-9_])(${`bearer|${UNSPLIT_KEY}|pwd`.replace(/[a-z]+/g, (word) => spacedKey(word, ""))})${SEPARATOR}${ASSIGNMENT_VALUE}`,
    exclude: `${MATCH_START}[A-Za-z_-]+${SEPARATOR}${QUOTED_REFERENCE}`,
  },
  {
    class: "authorization_header",
    ere: `(^|[^A-Za-z0-9_])${spacedKey("authorization", "")}${SPACE}:${SPACE}${spacedKey("bearer", "")}[[:space:]]+${VALUE}`,
    // TS stops the Bearer value at a quote, bracket or comma, so a value starting with one is never a hit there either.
    exclude: `${MATCH_START}authorization[[:space:]]*:[[:space:]]*bearer[[:space:]]+([]"'<>,})]|${REFERENCE_TOKEN}$)`,
  },
  { class: "openai_key", ere: "(^|[^A-Za-z0-9_])sk-(proj-)?[-_A-Za-z0-9]+([^A-Za-z0-9_-]|$)" },
  {
    class: "vendor_token",
    ere: "(^|[^A-Za-z0-9_])(ghp|github_pat|glpat|xox[baprs])[-_][-_A-Za-z0-9]+([^A-Za-z0-9_-]|$)",
  },
  {
    // No leading boundary (client_secret=...), so like the TypeScript class it needs six value characters.
    class: "split_credential_assignment",
    // The optional first character tells a compound key (client_secret) from an unsplit one the credential_assignment class already reports.
    ere: `.?(${SPLIT_KEY})${SEPARATOR}${ASSIGNMENT_VALUE}`,
    exclude: `^.?[A-Za-z_[:space:]-]+${SEPARATOR}(${QUOTED_REFERENCE}|[^[:space:]]{1,5}$|"${DOUBLE_UNIT}{0,5}"$|'${SINGLE_UNIT}{0,5}'$)|${MATCH_START}(${UNSPLIT_KEY})${SEPARATOR}`,
  },
]

/** `expression` as one single-quoted sh word: each `'` it holds closes the quote, adds `\'` and reopens it. */
const shellWord = (expression: string): string => `'${expression.replaceAll("'", "'\\''")}'`

const SECRET_SCAN_LINES = HOOK_SECRET_PATTERNS.map(({ class: patternClass, ere, exclude }) =>
  [
    exclude === undefined
      ? `      if printf '%s' "$blob" | grep -E -q -e ${shellWord(ere)}; then`
      : `      if printf '%s' "$blob" | grep -E -o -e ${shellWord(ere)} | grep -E -v -i -e ${shellWord(exclude)} | grep -q .; then`,
    `        printf 'memory pre-commit: %s contains secret-like content (${patternClass})\\n' "$p"`,
    "      fi",
  ].join("\n"),
).join("\n")

/**
 * Pre-commit validator for staged memory markdown.
 *
 * Rules (letta parity plus the strict-YAML contract shared with the skill loader):
 * - Scope is `.md` under `system/`, `reference/` or `people/`, plus
 *   `skills/<name>/SKILL.md`, with an optional legacy `memory/` prefix. Root
 *   markdown is intentionally NOT validated.
 * - Frontmatter is required, must open and close with `---`.
 * - `description` is required and must be a non-empty single line.
 * - Every value must be a quoted scalar or a plain scalar that strict YAML
 *   reads verbatim: no `: `, no ` #`, no trailing `:`, no leading indicator.
 * - Known keys are `description`, `read_only`, the legacy `limit`, the
 *   people-record keys `kind` and `aliases`, the claim receipt `provenance`,
 *   and `expires` (#11450); any other key fails the commit.
 *   SKILL.md may carry any additional key (`name`, `version`, `deprecated`).
 * - `read_only` is protected: it cannot be added, changed or removed by the
 *   agent, and a file that is `read_only: true` in HEAD cannot be modified, whatever folder it is in.
 * - Skills must be folders: `skills/<name>/SKILL.md`. Flat `skills/<name>.md`
 *   is rejected.
 * - The renderer quotes provenance. An unreadable expires value means no expiry.
 *   Indented lines continue the preceding key. Block scalar indicators are not descriptions.
 * - The hand-commit secret check reads staged blobs by ID, with renames treated as adds.
 *   Git-quoted names are only diagnostic data. TypeScript handles evasion normalization.
 * - A repository or index that cannot be read refuses the commit instead of skipping the checks (#17638).
 */
export const PRE_COMMIT_HOOK_SCRIPT = `#!/bin/sh
# Validate frontmatter in staged memory .md files.
# Installed by omo memory-core. Do not edit by hand - regenerated on startup.

ALL_KNOWN_KEYS="${MEMORY_FRONTMATTER_KEYS.join(" ")}"
TAB=$(printf '\\t')

fail_scan() {
  printf 'memory pre-commit: %s; refusing commit\\n' "$1" >&2
  exit 1
}

fm_value() {
  # content, key
  closing=$(printf '%s\\n' "$1" | tail -n +2 | grep -n '^---$' | head -1 | cut -d: -f1)
  [ -z "$closing" ] && return 0
  printf '%s\\n' "$1" | tail -n +2 | head -n $((closing - 1)) |
    grep "^$2:" | head -1 | cut -d: -f2- | sed 's/^ *//;s/ *$//'
}

check_plain_scalar() {
  # file, key, value
  case "$3" in
    \\"*|\\'*|"") return 0 ;;
    *": "*|*":"|*" #"*|"#"*|"["*|"]"*|"{"*|"}"*|"&"*|"*"*|"!"*|"|"*|">"*|"%"*|"@"*|"\\\`"*|","*|"?"*|"-"|"- "*)
      printf "  %s: '%s' is not a safe YAML plain scalar (quote it, or remove ': ' and ' #'): %s\\n" "$1" "$2" "$3"
      ;;
  esac
}

check_keys() {
  # file, HEAD content, frontmatter, key policy. Runs in a pipeline subshell.
  printf '%s\\n' "$3" | while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in " "*|"$TAB"*) continue ;; esac

    key=$(printf '%s\\n' "$line" | cut -d: -f1 | tr -d ' ')
    value=$(printf '%s\\n' "$line" | cut -d: -f2- | sed 's/^ *//;s/ *$//')

    if [ "$4" != skill ]; then
      known=false
      for k in $ALL_KNOWN_KEYS; do
        [ "$key" = "$k" ] && known=true && break
      done
      if [ "$known" = false ]; then
        printf "  %s: unknown frontmatter key '%s' (allowed: %s)\\n" "$1" "$key" "$ALL_KNOWN_KEYS"
        continue
      fi
    fi

    if [ "$key" != description ] && [ "$key" != aliases ] && [ "$key" != read_only ]; then
      check_plain_scalar "$1" "$key" "$value"
    fi

    if [ "$key" = read_only ]; then
      if [ -n "$2" ]; then
        [ "$value" != "$(fm_value "$2" read_only)" ] &&
          printf "  %s: 'read_only' is a protected field and cannot be changed by the agent\\n" "$1"
      else
        printf "  %s: 'read_only' is a protected field and cannot be set by the agent\\n" "$1"
      fi
    fi

    if [ "$key" = description ]; then
      case "$value" in
        "") printf "  %s: 'description' must not be empty\\n" "$1" ;;
        [\\>\\|]*) printf "  %s: 'description' must be a non-empty single line\\n" "$1" ;;
        *) check_plain_scalar "$1" description "$value" ;;
      esac
    fi
  done
}

check_file() {
  # $1 = file, $2 = key policy ("contract" or "skill")
  file="$1"
  policy="\${2:-contract}"
  staged=$(git show ":$file" 2>/dev/null) || {
    printf '  %s: staged file could not be read for frontmatter validation\\n' "$file"
    return 0
  }

  if [ "$(printf '%s\\n' "$staged" | head -1)" != "---" ]; then
    printf '  %s: missing frontmatter (must start with ---)\\n' "$file"
    return 0
  fi

  closing_line=$(printf '%s\\n' "$staged" | tail -n +2 | grep -n '^---$' | head -1 | cut -d: -f1)
  if [ -z "$closing_line" ]; then
    printf '  %s: frontmatter opened but never closed (missing closing ---)\\n' "$file"
    return 0
  fi

  head_content=""
  if git rev-parse --verify --quiet "HEAD:$file" >/dev/null 2>&1; then
    head_content=$(git show "HEAD:$file" 2>/dev/null) || {
      printf '  %s: committed version could not be read to check read_only\\n' "$file"
      return 0
    }
  fi
  if [ -n "$head_content" ] && [ "$(fm_value "$head_content" read_only)" = "true" ]; then
    printf '  %s: file is read_only and cannot be modified\\n' "$file"
    return 0
  fi

  frontmatter=$(printf '%s\\n' "$staged" | tail -n +2 | head -n $((closing_line - 1)))
  check_keys "$file" "$head_content" "$frontmatter" "$policy"

  if ! printf '%s\\n' "$frontmatter" | grep -q '^description:'; then
    printf "  %s: missing required field 'description'\\n" "$file"
  fi

  if [ -n "$head_content" ] && [ -n "$(fm_value "$head_content" read_only)" ] &&
    [ -z "$(fm_value "$staged" read_only)" ]; then
    printf "  %s: 'read_only' is a protected field and cannot be removed by the agent\\n" "$file"
  fi
}

check_read_only() {
  git rev-parse --verify --quiet "HEAD:$1" >/dev/null 2>&1 || return 0
  head_content=$(git show "HEAD:$1" 2>/dev/null) || {
    printf '  %s: committed version could not be read to check read_only\\n' "$1"
    return 0
  }
  if [ "$(fm_value "$head_content" read_only)" = "true" ]; then
    printf '  %s: file is read_only and cannot be modified\\n' "$1"
  fi
}

git rev-parse --git-dir >/dev/null 2>&1 || fail_scan "cannot scan staged changes (not in a git repository)"
staged_names=$(git -c core.quotePath=false diff --cached --name-only --diff-filter=ACMR 2>/dev/null) ||
  fail_scan "cannot list staged files"

errors=""
if [ -n "$staged_names" ]; then
  errors=$(
    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?skills/[^/]+\\.md$' |
      while IFS= read -r skill_file; do
        printf '  %s: invalid skill path (skills must be folders). Use skills/<name>/SKILL.md\\n' "$skill_file"
      done

    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?(system|reference|people)/.*\\.md$' |
      while IFS= read -r file; do
        check_file "$file" contract
      done

    printf '%s\\n' "$staged_names" |
      grep -E '^(memory/)?skills/.+/SKILL\\.md$' |
      while IFS= read -r file; do
        check_file "$file" skill
      done

    printf '%s\\n' "$staged_names" |
      grep '\\.md$' | grep -vE '^(memory/)?((system|reference|people)/|skills/.+/SKILL\\.md$)' |
      while IFS= read -r file; do
        check_read_only "$file"
      done
  )
fi

if [ -n "$errors" ]; then
  echo "Frontmatter validation failed:"
  printf '%s\\n' "$errors"
  exit 1
fi

staged_raw=$(git diff --cached --no-renames --diff-filter=AMT --raw --no-abbrev 2>/dev/null) ||
  fail_scan "cannot read staged changes for secret screening"

secret_failed=""
if [ -n "$staged_raw" ]; then
  secret_failed=$(
    printf '%s\\n' "$staged_raw" |
      while IFS= read -r line; do
        meta=\${line%%"$TAB"*}
        p=\${line#*"$TAB"}
        set -- $meta
        [ "$2" = "160000" ] && continue
        blob=$(git cat-file blob "$4" 2>/dev/null) || {
          printf 'memory pre-commit: %s could not be read for secret screening\\n' "$p"
          continue
        }
${SECRET_SCAN_LINES}
      done
  )
fi
if [ -n "$secret_failed" ]; then
  printf '%s\\n' "$secret_failed"
  exit 1
fi

exit 0
`

/**
 * Post-commit mirror push to an optional user-owned remote.
 *
 * The remote URL is read from the repo-local git config key
 * `omo.memoryRepository.url` (letta used `letta.*`). The hook no-ops when the
 * key is unset, when HEAD is detached, or when the commit landed on a branch
 * other than `main` - reflection worktrees commit on temporary branches and
 * must not mirror. Push output is appended to `.git/memory-repository-push.log`
 * and failures never block the commit.
 *
 * The push is backgrounded so commits never wait on the network. Setting
 * `OMO_MEMORY_PUSH_SYNC=1` runs it in the foreground, which tests use to keep
 * assertions deterministic.
 */
// Single source of truth: sync/mirror owns this script (task-16).
export const POST_COMMIT_HOOK_SCRIPT: string = getPostCommitHookScript()
