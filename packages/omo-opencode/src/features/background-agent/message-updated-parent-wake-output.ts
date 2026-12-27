import { isEmptyNoProgressAssistantTurnInfo } from "./empty-assistant-turn"

export function messageUpdatedInfoHasParentWakeOutput(info: Record<string, unknown>, role: unknown): boolean {
  if (role === "tool") {
    return true
  }
  if (role !== "assistant") {
    return false
  }
  // An update without a finish reason is a turn that has produced nothing yet; its parts report real output.
  if (info.error || info.finish === undefined) {
    return false
  }
  return !isEmptyNoProgressAssistantTurnInfo(info)
}
