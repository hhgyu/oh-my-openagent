#!/usr/bin/env bash
# No-excuse rule checker for Go files.
# Mirrors the philosophy of python-programmer / typescript-programmer / rust-programmer scripts:
# only rules that can be enforced via pure text matching live here.
# Everything semantic is on golangci-lint + nilaway + go test -race.

set -euo pipefail

if [ $# -eq 0 ]; then
    echo "Usage: $0 <file.go> [file.go ...]" >&2
    exit 2
fi

violations=0
report() {
    local file="$1"
    local line="$2"
    local rule="$3"
    local detail="$4"
    echo "::error file=${file},line=${line}::[${rule}] ${detail}" >&2
    violations=$((violations + 1))
}

is_test_file() {
    case "$1" in
        *_test.go) return 0 ;;
    esac
    return 1
}

# Prints either the code without comments (string, rune and raw string literals stay)
# or the comment text of the first 10 lines. A block comment leaves a space in the code.
scan_source() {
    awk -v want="$1" '
        {
            sub(/\r$/, "")
            out = ""
            note = ""
            i = 1
            while (i <= length($0)) {
                c = substr($0, i, 1)
                two = substr($0, i, 2)
                if (block) {
                    if (two == "*/") { block = 0; note = note " "; i++ }
                    else note = note c
                    i++
                    continue
                }
                if (quote == "") {
                    if (two == "//") { note = note substr($0, i + 2); break }
                    if (two == "/*") { block = 1; out = out " "; i += 2; continue }
                    if (c == "\"" || c == "\047" || c == "`") quote = c
                } else if (c == "\\" && quote != "`") {
                    out = out two
                    i += 2
                    continue
                } else if (c == quote) {
                    quote = ""
                }
                out = out c
                i++
            }
            if (quote != "`") quote = ""
            if (want == "code") print out
            else if (NR <= 10) print note
        }
    ' "$2"
}

# The separator is a hyphen, a colon, or the em dash (written as bytes).
has_size_exception() {
    local comments
    comments=$(scan_source comments "$1")
    grep -qE $'SIZE_OK[[:space:]]*([-:]|\xe2\x80\x94)[[:space:]]*[^[:space:]]' <<<"$comments"
}

is_generated_file() {
    local file="$1"
    case "$file" in
        *.pb.go|*.connect.go|*.gen.go) return 0 ;;
        *_string.go) return 0 ;;
    esac
    # The official marker may follow a licence header, but must precede the first code line.
    if [ -f "$file" ]; then
        local first_code
        first_code=$(scan_source code "$file" | awk '/[^[:space:]]/ && !line { line = NR } END { print line + 0 }')
        head -n "$first_code" "$file" 2>/dev/null | grep -qE $'^// Code generated .* DO NOT EDIT\\.\r?$' && return 0
    fi
    return 1
}

for file in "$@"; do
    [ -f "$file" ] || continue
    case "$file" in
        *.go) ;;
        *) continue ;;
    esac

    if is_generated_file "$file"; then
        continue
    fi

    code=$(scan_source code "$file")
    code=${code#$'\xef\xbb\xbf'}
    # The name is the token after `package`, which may sit on a later line.
    package_name=$(awk '{
        for (i = 1; i <= NF && !done; i++) {
            if (seen) { sub(/;.*/, "", $i); print $i; done = 1 }
            else if ($i == "package") seen = 1
        }
    }' <<<"$code")

    if ! has_size_exception "$file"; then
        pure_loc=$(grep -c '[^[:space:]]' <<<"$code" || true)
        if [ "$pure_loc" -gt 250 ]; then
            report "$file" 1 "oversized-file" "file has ${pure_loc} pure LOC; split it or add SIZE_OK with a reason in the first 10 lines"
        fi
    fi

    in_test=0
    if is_test_file "$file"; then
        in_test=1
    fi

    code_lines=()
    while IFS= read -r code_line; do code_lines+=("$code_line"); done <<<"$code"

    line_no=0
    while IFS= read -r raw_line || [ -n "$raw_line" ]; do
        line_no=$((line_no + 1))
        line="${raw_line%$'\r'}"

        # Pattern checks read the line without comments; marker checks read the raw line.
        code_only="${code_lines[$((line_no - 1))]-}"

        # ── Exemption marker: // no-excuse-ok: <reason> ──────────────────
        if [[ "$line" =~ //[[:space:]]*no-excuse-ok:[[:space:]]*.+ ]]; then
            continue
        fi

        # ── Rule: no `_ = err` (silent error swallow) ────────────────────
        # The errcheck linter catches most of these but the `_ = err` form
        # specifically slips through if used with named returns.
        if [[ "$code_only" =~ ^[[:space:]]*_[[:space:]]*=[[:space:]]*err[[:space:]]*$ ]] ||
           [[ "$code_only" =~ ^[[:space:]]*_[[:space:]]*=[[:space:]]*err[[:space:]]*[^a-zA-Z0-9_].*$ ]]; then
            if [ "$in_test" -eq 0 ]; then
                report "$file" "$line_no" "silent-err" "discarding err with '_ = err' - handle the error"
            fi
        fi

        # ── Rule: no `panic(` in non-test, non-main code ─────────────────
        # Allowed in main(), allowed in tests, allowed with explicit marker.
        if [[ "$code_only" =~ [^a-zA-Z0-9_]panic\( ]] || [[ "$code_only" =~ ^[[:space:]]*panic\( ]]; then
            if [ "$in_test" -eq 0 ]; then
                # main package main.go is the one exception
                if [[ "$package_name" != "main" ]]; then
                    report "$file" "$line_no" "panic-in-lib" "panic outside main/test - return error instead"
                fi
            fi
        fi

        # ── Rule: no `log.Fatal` / `log.Panic` in library code ───────────
        if [[ "$code_only" =~ log\.(Fatal|Panic)(f|ln)?\( ]]; then
            if [ "$in_test" -eq 0 ]; then
                if [[ "$package_name" != "main" ]]; then
                    report "$file" "$line_no" "log-fatal-in-lib" "log.Fatal/Panic outside main - return error"
                fi
            fi
        fi

        # ── Rule: no init() functions ─────────────────────────────────
        # init() ruins testability and creates hidden global state.
        # Exception: //go:build constraint files and generated code.
        if [[ "$code_only" =~ ^func[[:space:]]+init\(\)[[:space:]]*\{ ]]; then
            report "$file" "$line_no" "no-init-func" "init() ruins testability - use explicit constructor"
        fi

        # ── Rule: no `time.Sleep` in non-test code ──────────────────────
        if [[ "$code_only" =~ time\.Sleep\( ]]; then
            if [ "$in_test" -eq 0 ]; then
                report "$file" "$line_no" "time-sleep" "time.Sleep in production code - use ticker/timer with ctx"
            fi
        fi

        # ── Rule: no `context.Background()` inside functions (only in main/init/test) ──
        if [[ "$code_only" =~ context\.Background\(\) ]]; then
            if [ "$in_test" -eq 0 ]; then
                if [[ "$package_name" != "main" ]]; then
                    report "$file" "$line_no" "ctx-background-in-lib" "context.Background() outside main - propagate ctx as parameter"
                fi
            fi
        fi

        # ── Rule: no `interface{}` (use `any`, the alias from Go 1.18+) ──
        if [[ "$code_only" =~ interface\{\} ]]; then
            report "$file" "$line_no" "old-interface-empty" "use 'any' instead of 'interface{}' (Go 1.18+)"
        fi

        # ── Rule: no bare `fmt.Println` for logging (use slog) ───────────
        # Acceptable in main.go (CLI output) and tests. Reject in libraries.
        if [[ "$code_only" =~ fmt\.(Print|Println|Printf)\( ]]; then
            if [ "$in_test" -eq 0 ]; then
                if [[ "$package_name" != "main" ]]; then
                report "$file" "$line_no" "fmt-print-in-lib" "fmt.Print* in library - use slog for structured logs"
                fi
            fi
        fi

        # ── Rule: no `nolint` directive without reason ───────────────────
        if [[ "$line" =~ //nolint(:|$| ) ]]; then
            if ! [[ "$line" =~ //nolint:[a-zA-Z0-9_,-]+[[:space:]]+//[[:space:]]*[^[:space:]] ]]; then
                report "$file" "$line_no" "nolint-no-reason" "//nolint requires a // reason after the linter list"
            fi
        fi

        # ── Rule: no TODO / FIXME without an issue link or owner ─────────
        # Check the full line - TODOs live in comments, which $code_only has stripped.
        if echo "$line" | grep -qE '(TODO|FIXME|XXX)([[:space:]]|:)'; then
            if ! echo "$line" | grep -qE '(TODO|FIXME|XXX).*[(@[]'; then
                report "$file" "$line_no" "todo-no-owner" "TODO/FIXME requires (#issue) or @owner attribution"
            fi
        fi
    done < "$file"
done

if [ "$violations" -gt 0 ]; then
    echo "" >&2
    echo "go-programmer: $violations violation(s). Run also:" >&2
    echo "  gofumpt -l ." >&2
    echo "  golangci-lint run --timeout 5m ./..." >&2
    echo "  nilaway ./..." >&2
    echo "  go test -race -shuffle=on -count=1 ./..." >&2
    exit 1
fi

echo "go-programmer: no-excuse rules passed for $# file(s)."
