export function resolveOutputs(
  options: Readonly<Record<string, string | undefined>>,
): { readonly output: string } & Readonly<Record<string, string | Readonly<Record<string, string>>>>
