import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { commit, createRepo, removeTempDirs } from "./hooks.test-support"
import { redactSecretLikeMaterial, scanSecretLikeMaterial } from "../sync/redact"

afterEach(removeTempDirs)

if (process.platform === "win32") setDefaultTimeout(30000)

// The hook and the TypeScript gates must agree (#10385, #11130): a note that only refers to a credential commits
// through the hook exactly as the reflection gate accepts it, and a real value is still refused by both. Each line
// runs through the scanner and through the installed pre-commit hook on a real commit.
const references = [
  'secret: "<your-key>"',
  'client_secret: "a b c"',
  'client_secret: "abcde"',
  'password=""',
  'password="   "',
  '{"password":"***"}',
  'const body = JSON.stringify({ password: process.env.TH_PASSWORD || "" })',
  "client_secret=[FILTERED]",
  "Authorization: Bearer <key>",
  "token: $GITHUB_TOKEN",
  "token: process.env.GITHUB_TOKEN",
  'secret: os.environ["SECRET"]',
  "api_key: env.API_KEY",
  "Authorization: Bearer $TOKEN",
  // single-quoted lookups, quoted references and comma-separated assignments (#11130)
  "api_key = os.environ.get('OPENAI_API_KEY')",
  "token: os.environ['X']",
  'TOKEN="$GITHUB_TOKEN"',
  "token=$FOO,api_key=$BAR",
  "Authorization: Bearer '$TOKEN'",
  // a reference ends at a closing bracket, so what follows it is not part of the value (#11130)
  "token: $FOO}realsecret",
  "token: ${FOO}}realsecret",
  "token: [REDACTED]]realsecret",
  "token={{ secrets.GITHUB_TOKEN }}",
]

const credentials = [
  'secret: "<your-key> literal"',
  'client_secret: "a b cd"',
  'password="process.env.KEY literal"',
  '"t o k e n":"abcdef1234"',
  'password="  sensitiveValue"',
  `password="${"x".repeat(270)} sensitiveValue"`,
  'password="*** literal"',
  "password: hunter2Abrx9",
  '"password": "hunter2Abrx9"',
  "'api_key': 'Qx9realSecretVal'",
  '"token":"Qx9realSecretVal"',
  "token=nullable-9fQ2xK7",
  "Authorization: Bearer abcdef123456",
  // a reference-looking tail after the real value must not hide it (#10528 review)
  "password=hunter2Xyz9Qreal:true",
  "api_key=Qx9realSecretVal=env.",
  "token=s3cr3tRealValue:$HOME",
  // a value that only STARTS with a reference token still carries a literal secret
  "password=process.env.X||hunter2real",
  "token={{x}}realsecretvalue",
  // a literal glued after a balanced reference (#10528 delta review)
  "token: ${FOO}realsecret",
  "token: ${FOO}${BAR}realsecret",
  "token: [FILTERED]realsecret",
  // a real value next to a reference is still refused (#11130)
  "token=$FOO,api_key=Qx9realSecretVal",
  "token: os.environ['X'],password=hunter2Abrx9",
  "api_key = os.environ.get(OPENAI_API_KEY)",
  "Authorization: Bearer $TOKEN,token=hunter2Abrx9",
  "token={{ unclosed",
  // a keyword glued to a word prefix carries a credential of six characters or more (#11130)
  "client_secret=abcDEF123456",
  "mytoken=s3cr3tRealValue",
]

async function hookRefuses(line: string): Promise<boolean> {
  const dir = await createRepo()
  const result = await commit(dir, { "reference/note.md": `---\ndescription: Note\n---\n\n${line}\n` })
  if (result.code === 0) return false
  expect(result.stderr).toContain("secret-like content")
  return true
}

const gluedLiterals = [
  'password=process.env.X"literal"',
  "password=env.X'literal'",
  'token=$FOO"literal"',
  'token=${FOO}"literal"',
  "api_key=os.environ['X']'literal'",
  'secret=os.environ.get("X")"literal"',
  'client_secret=process.env.X"abcDEF123456"',
]

const paddedReferences = [
  'password: " ${FOO} "',
  'password: "  process.env.X  "',
  'token: " {{ secrets.TOKEN }} "',
  'secret: " <your-key> "',
  'client_secret: "  $GITHUB_TOKEN"',
]

const paddedCredentials = ['password: " ${FOO} literal"', 'password: " process.env.X || sensitiveValue "']

describe("pre-commit hook on references glued to quoted literals and padded references", () => {
  for (const line of gluedLiterals) {
    it(`#given ${JSON.stringify(line)} #when committed #then the hook refuses the literal suffix`, async () => {
      expect(redactSecretLikeMaterial(line)).not.toMatch(/literal|abcDEF123456/)
      expect(await hookRefuses(line)).toBe(true)
    })
  }

  for (const line of ['"password=process.env.X"', "token=$FOO''", 'token=process.env.X""']) {
    it(`#given ${JSON.stringify(line)} #when committed #then a closing or empty quote alone is accepted`, async () => {
      expect(await hookRefuses(line)).toBe(false)
    })
  }

  for (const line of paddedReferences) {
    it(`#given padded reference ${JSON.stringify(line)} #when committed #then the hook accepts it`, async () => {
      expect(await hookRefuses(line)).toBe(false)
    })
  }

  for (const line of paddedCredentials) {
    it(`#given ${JSON.stringify(line)} #when committed #then the hook still refuses it`, async () => {
      expect(await hookRefuses(line)).toBe(true)
    })
  }
})

describe("pre-commit hook diagnostics for overlapping credential classes", () => {
  async function refusedClasses(line: string): Promise<string[]> {
    const dir = await createRepo()
    const result = await commit(dir, { "reference/note.md": `---\ndescription: Note\n---\n\n${line}\n` })
    return [...result.stderr.matchAll(/\((\w+)\)/g)].map((match) => match[1] ?? "")
  }

  for (const [line, classes] of [
    ["password: hunter2Abrx9", ["credential_assignment"]],
    ['{"token":"Qx9realSecretVal"}', ["credential_assignment"]],
    ["client_secret=abcDEF123456", ["split_credential_assignment"]],
    ["pass word: hunter2Abrx9", ["split_credential_assignment"]],
    ["Authorization=abcdef123456", ["split_credential_assignment"]],
    ["to ken: hunter2Abrx9 and password: hunter2Abrx9", ["credential_assignment", "split_credential_assignment"]],
  ] as const) {
    it(`#given ${JSON.stringify(line)} #when committed #then each class is reported once`, async () => {
      expect(await refusedClasses(line)).toEqual([...classes])
    })
  }
})

describe("pre-commit hook and TypeScript scanner parity on credential references", () => {
  for (const reference of ["${FOO}", "[FILTERED]", "{{ secrets.TOKEN }}", "${FOO}${BAR}"]) {
    it(`#given a literal attached to ${reference} #then masking removes it through the next separator`, () => {
      expect(redactSecretLikeMaterial(`token=${reference}realsecret,keep=visible`)).toBe("***,keep=visible")
    })
  }

  for (const [line, refused] of [
    ...references.map((line) => [line, false] as const),
    ...credentials.map((line) => [line, true] as const),
  ]) {
    it(`#given ${JSON.stringify(line)} #when scanned and committed #then both gates ${refused ? "refuse" : "accept"} it`, async () => {
      expect({ scanner: scanSecretLikeMaterial(line).length > 0, hook: await hookRefuses(line) }).toEqual({
        scanner: refused,
        hook: refused,
      })
    })
  }
})
