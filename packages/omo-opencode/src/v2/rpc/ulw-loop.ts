import type { Rpc } from "@opencode/plugin"
import { z } from "zod"

const count = z.number().int().nonnegative()
const ulwLoopProgressSchema = z.object({
  goalsDone: count,
  goalsTotal: count,
  pass: count,
  fail: count,
  pending: count,
  blocked: count,
  activeGoal: z.string().nullable(),
})
export type UlwLoopProgress = z.infer<typeof ulwLoopProgressSchema>

export const ulwLoopStatusSchema = z.object({
  sessionID: z.string().min(1),
  active: z.boolean(),
  /** The Native goal UI's status text for the session's goal, when it has one. */
  goal: z.string().min(1).optional(),
  /** Goal and criterion counts of the session's active loop plan. */
  progress: ulwLoopProgressSchema.optional(),
})
export type UlwLoopStatus = z.infer<typeof ulwLoopStatusSchema>
export const ulwLoopNoticeSchema = z.object({ sessionID: z.string().min(1), text: z.string().min(1) })
export const ULW_LOOP_NOTICE_EVENT_TYPE = "rpc.omo.ulw-loop.notice"
export const ULW_LOOP_UPDATED_EVENT_TYPE = "rpc.omo.ulw-loop.updated"
export const ulwLoopStatusRpc = {
  id: "omo.ulw-loop",
  methods: { status: { input: z.object({ sessionID: z.string().min(1) }), output: ulwLoopStatusSchema } },
  events: { updated: { schema: ulwLoopStatusSchema }, notice: { schema: ulwLoopNoticeSchema } },
} satisfies Rpc.PortableDefinition
