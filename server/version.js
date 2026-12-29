// Which version this copy is, and whether a newer one is out. Used by the Update button on the home page
// (server/index.js) and by `npm run update` (scripts/update.js).
//   A git clone: its commit, compared with the branch it follows.
//   A downloaded ZIP: the commit GitHub wrote into .version when it made the ZIP (see .gitattributes).
//   Anything else (a hand-made copy): unknown, so it is never offered an update that would replace its files.
const fs = require('fs');
const path = require('path');
const { run } = require('./util');

const REPO = 'aaryankrsaini/android-emulator-online';
const BRANCH = 'main';
const SHA = /^[0-9a-f]{40}$/;

// Never wait for a password or a sign-in window: nobody may be there to answer it.
const quiet = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' };
const isClone = (root) => fs.existsSync(path.join(root, '.git'));
async function git(root, args, timeout = 60000) {
  Object.assign(process.env, quiet);
  return (await run('git', ['-C', root, ...args], { timeout })).stdout.trim();
}

async function currentVersion(root) {
  try {
    const v = isClone(root) ? await git(root, ['rev-parse', 'HEAD']) : fs.readFileSync(path.join(root, '.version'), 'utf8').trim();
    return SHA.test(v) ? v : null;
  } catch {
    return null;
  }
}

// { available, latest }. Throws when it cannot tell (offline, no git, a branch that follows nothing).
async function checkForUpdate(root) {
  if (isClone(root)) {
    await git(root, ['fetch', '--quiet']);
    const behind = Number(await git(root, ['rev-list', '--count', 'HEAD..@{u}']));
    return { available: behind > 0, latest: await git(root, ['rev-parse', '@{u}']) };
  }
  const current = await currentVersion(root);
  if (!current) throw new Error('This copy does not say which version it is, so it cannot be updated automatically.');
  const res = await fetch(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`, {
    headers: { Accept: 'application/vnd.github.sha', 'User-Agent': 'node' },
    signal: AbortSignal.timeout(20000),
  });
  const latest = (await res.text()).trim();
  if (!res.ok || !SHA.test(latest)) throw new Error(`GitHub did not say what the latest version is (${res.status}).`);
  return { available: latest !== current, latest };
}

module.exports = { REPO, isClone, git, currentVersion, checkForUpdate };
