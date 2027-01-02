import { parseAgreementsLedger, sortAgreements } from "./format"
import { AGREEMENTS_PATH, type AgreementItem } from "./types"

const PREAMBLE =
  "Standing agreements with your person: [scope] [author] [recorded count N] text. The count is how many reports of a breach were recorded, not proof of one. NEEDS-HUMAN means the count reached the threshold: follow the rule; if the task requires otherwise, stop and ask."

export function renderAgreementsSection(body: string): string {
  const { items } = parseAgreementsLedger(body)
  if (items.length === 0) return ""
  return [
    "<agreements>",
    `<projection>$MEMORY_DIR/${AGREEMENTS_PATH}</projection>`,
    PREAMBLE,
    ...sortAgreements(items).map(renderLine),
    "</agreements>",
  ].join("\n")
}

function renderLine(item: AgreementItem): string {
  const flag = item.status === "needs-human" ? " NEEDS-HUMAN:" : ""
  return `- [${item.scope}] [${item.by}] [recorded count ${item.n}]${flag} ${item.text}`
}

export interface AgreementRefusal {
  readonly eventKey?: string | undefined
  readonly text: string
  readonly maxItems: number
}

export function renderAgreementRefusal({ text, maxItems }: AgreementRefusal): string {
  return `Could not keep “${text}”. The agreement list is full (${maxItems}). /agreements shows the list. /agreements drop <id> makes room.`
}
