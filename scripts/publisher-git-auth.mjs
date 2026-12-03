// Phase 0.2 Phase E (PR-B): per-command GitHub credentials for the trusted publishers. The candidate worktree is checked out
// WITHOUT persisted credentials, so no token sits in .git/config while candidate-derived content (the applied patch) is on
// disk. Only the single network write (`git push`) receives the App token, through the environment of that one child
// process, scoped to https://github.com/ (the same header actions/checkout would have written). Pure: no I/O.

const TOKEN = /^[A-Za-z0-9_-]{20,1024}$/
const INHERITED_GIT_CONFIG = /^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/

/**
 * @param {string|undefined} token  GitHub App installation token (GH_TOKEN); empty means "no credential" (a push to GitHub then fails closed)
 * @param {Record<string, string|undefined>} baseEnv
 * @returns {Record<string, string|undefined>} a copy of baseEnv without inherited GIT_CONFIG_* injection, plus the scoped header
 */
export function gitHubPushEnv(token, baseEnv = process.env) {
  const env = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !INHERITED_GIT_CONFIG.test(key)))
  if (token == null || token === '') return env
  if (typeof token !== 'string' || !TOKEN.test(token)) throw new Error('publisher git auth: the token has an unexpected form')
  return {
    ...env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  }
}
