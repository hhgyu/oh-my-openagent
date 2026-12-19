import { expect, test } from "bun:test"

import { describeRecordError, RecordDiagnostic } from "./record-error"

test("#given arbitrary persistence errors #when described #then only structured fields are public", () => {
  const cause = Object.assign(new Error("John Doe\\AppData\\private opaque-secret"), { code: "EACCES", errno: -13 })
  expect(describeRecordError(cause)).toBe("EACCES errno=-13")
  expect(describeRecordError(new Error("opaque-secret"))).toBe("Error")
  expect(describeRecordError("opaque-secret")).toBe("Unknown record error")
})

test("#given quoted paths containing spaces #when described #then only the file name remains", () => {
  const error = new RecordDiagnostic(
    "rename 'C:\\Users\\John Doe\\AppData\\Roaming\\senpi\\task.json' -> '/home/john doe/.senpi/task.json'",
  )

  const described = describeRecordError(error)

  expect(described).toBe("Error: rename 'task.json' -> 'task.json'")
})

test("#given unquoted absolute paths #when described #then they are reduced to file names", () => {
  expect(describeRecordError(new RecordDiagnostic("cannot open C:\\Users\\bob\\a.json or /var/tmp/b.json"))).toBe(
    "Error: cannot open a.json or b.json",
  )
})

test("#given ordinary text with slashes #when described #then it is preserved", () => {
  expect(describeRecordError(new RecordDiagnostic("failed during read/write; retry and/or abort"))).toBe(
    "Error: failed during read/write; retry and/or abort",
  )
})
