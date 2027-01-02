// Credentials that let a process act on the user's repositories or code-hosting account. A reflection or dream
// child edits only its memory worktree and the parent commits for it (#16172), so none of these may reach it.
// Model provider keys stay: the child needs them to run its model.
const REPOSITORY_CREDENTIAL_NAMES = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GITLAB_TOKEN",
  "SSH_AUTH_SOCK",
  "SSH_ASKPASS",
])

// What git and the memory hooks need to run: finding programs, a temp folder, and the user's git config files.
const COMMIT_ENVIRONMENT_NAMES = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PROGRAMFILES",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "XDG_CONFIG_HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
])

/** The environment the parent commits the child's text with: nothing beyond what git and the hooks need. */
export function childCommitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0" }
  for (const [name, value] of Object.entries(env)) {
    if (COMMIT_ENVIRONMENT_NAMES.has(name.toUpperCase())) kept[name] = value
  }
  return kept
}

export function withoutRepositoryCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (REPOSITORY_CREDENTIAL_NAMES.has(name.toUpperCase()) || name.toUpperCase().startsWith("GIT_")) continue
    scrubbed[name] = value
  }
  return scrubbed
}
