// A GPT model edits with `apply_patch` where other models use `edit` and `write`, and it creates and
// changes files, so a child denied either of them is denied it too.
export function withPatchToolDenied(denied: readonly string[]): readonly string[] {
  const deniesEditing = denied.includes("edit") || denied.includes("write")
  return deniesEditing && !denied.includes("apply_patch") ? [...denied, "apply_patch"] : denied
}
