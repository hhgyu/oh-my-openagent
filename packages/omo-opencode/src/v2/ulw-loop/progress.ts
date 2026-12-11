import type { LoopStatus } from "@oh-my-opencode/omo-codex/ulw-loop-session-sdk/loop-continuation"
import { z } from "zod"
import type { UlwLoopProgress } from "../rpc/ulw-loop"

const statusSchema = z.object({
  plan: z.object({
    activeGoalId: z.string().optional(),
    goals: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        status: z.string(),
        successCriteria: z.array(z.object({ status: z.string() })),
      }),
    ),
  }),
})

type Plan = z.infer<typeof statusSchema>["plan"]

function activeGoal(plan: Plan): string | null {
  return (
    plan.goals.find((goal) => goal.id === plan.activeGoalId)?.title ??
    plan.goals.find((goal) => goal.status === "in_progress")?.title ??
    plan.goals.find((goal) => goal.status === "pending")?.title ??
    null
  )
}

export function loopProgress(status: Pick<LoopStatus, "raw" | "plan">): UlwLoopProgress | undefined {
  // A plan is only set after the status JSON parsed, so the raw text is valid JSON here.
  if (status.plan === undefined) return undefined
  const parsed = statusSchema.safeParse(JSON.parse(status.raw))
  if (!parsed.success) return undefined
  const plan = parsed.data.plan
  const criteria = { pass: 0, fail: 0, pending: 0, blocked: 0 }
  for (const goal of plan.goals) {
    for (const { status: criterion } of goal.successCriteria) {
      if (criterion === "pass" || criterion === "fail" || criterion === "blocked") criteria[criterion]++
      else criteria.pending++
    }
  }
  return {
    goalsDone: plan.goals.filter((goal) => goal.status === "complete").length,
    goalsTotal: plan.goals.length,
    ...criteria,
    activeGoal: activeGoal(plan),
  }
}
