// ─────────────────────────────────────────────────────────────
//  Soil — Git access
//  Every simple-git instance is created here so the bundled binary and the
//  Overleaf token are handled the same way everywhere.
// ─────────────────────────────────────────────────────────────
const { simpleGit } = require('simple-git');

const OVERLEAF_GIT = 'https://git.overleaf.com';

// Set by the user's shell for their own use; simple-git refuses to pass them on
const GUARDED_ENV = /^(GIT_.*|EDITOR|VISUAL|PAGER|SSH_ASKPASS|PREFIX)$/i;

/**
 * @param {object}  opts
 * @param {string}  [opts.baseDir] – repository folder
 * @param {string}  [opts.binary]  – Git executable
 * @param {string}  [opts.token]   – Overleaf Git token, for commands that use the network
 * @param {string}  [opts.host]    – server the token belongs to
 */
function createGit ({ baseDir, binary = 'git', token, host = OVERLEAF_GIT } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!GUARDED_ENV.test(key)) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';           // fail instead of waiting for a prompt nobody can see
  env.GIT_OPTIONAL_LOCKS  = '0';           // background queries must not block a commit

  const allowEnvironment = ['GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS'];
  const allowConfig      = [];
  if (token) {
    // Passed through the environment: not stored in .git/config, not visible in
    // the process list, and only ever sent to this host.
    const header = 'Authorization: Basic ' + Buffer.from(`git:${token}`).toString('base64');
    const config = { [`http.${host}/.extraheader`]: header, [`credential.${host}.helper`]: '' };
    Object.entries(config).forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`]   = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
      allowEnvironment.push(`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`);
      allowConfig.push(key);
    });
    env.GIT_CONFIG_COUNT = String(Object.keys(config).length);
    allowEnvironment.push('GIT_CONFIG_COUNT');
  }

  return simpleGit({
    baseDir,
    binary,
    allowEnvironment,
    allowConfig,
    // Give up when Git hangs, but not on a big transfer over a slow connection:
    // having a progress handler makes Git report steadily, which resets the timer
    timeout: { block: 180_000 },
    progress: () => {},
    // The path is Soil's own; simple-git rejects ones with spaces or accents
    // ("C:\Users\Jane Doe\…") unless told that is fine.
    unsafe: { allowUnsafeCustomBinary: true }
  }).env(env);
}

/**
 * Split credentials out of a Git URL, tolerating a pasted "git clone …" command.
 * @returns {{ url: string, token: string|null, isOverleaf: boolean }}
 */
function parseGitUrl (input) {
  const text = String(input).trim().replace(/^git\s+clone\s+/i, '').split(/\s+/)[0] || '';
  let url;
  try { url = new URL(text); } catch { return { url: text, token: null, isOverleaf: false }; }
  const isOverleaf = url.origin === OVERLEAF_GIT;
  if (!isOverleaf) return { url: text, token: null, isOverleaf };
  const token = decodeURIComponent(url.password) || null;
  url.username = '';
  url.password = '';
  return { url: url.href.replace(/\/$/, ''), token, isOverleaf };
}

/** Did Git fail because the server refused the credentials? */
function isAuthError (err) {
  return /Authentication failed|could not read (Username|Password)|terminal prompts disabled|returned error: 40[13]|Invalid credentials/i
    .test(err?.message || '');
}

module.exports = { createGit, parseGitUrl, isAuthError, OVERLEAF_GIT };
