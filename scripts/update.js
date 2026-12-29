// Updates Android Emulator Online to the latest version and starts it again.   npm run update
// The Update button on the home page runs this too (with --from-page). Works for a git clone and for a downloaded ZIP.
// Uploaded apps, accounts and settings (data/) and the built phones are never touched. The site keeps running until
// the new version is downloaded and installed, so a failed download changes nothing.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
process.env.HANDSET_ALLOW_NO_SDK = '1';
const cfg = require('../server/config');
const { writeFileSafe } = require('../server/util');
const { REPO, isClone, git, currentVersion, checkForUpdate } = require('../server/version');
const { runningPort } = require('./live');

const ROOT = path.join(__dirname, '..');
const STATE = path.join(cfg.DATA, 'update.json'); // read by the home page while it waits
const LOG = path.join(cfg.DATA, 'logs', 'update.log');
const fromPage = process.argv.includes('--from-page');

function say(text) {
  console.log(text);
  fs.appendFileSync(LOG, `${new Date().toISOString()} ${text}\n`);
}
const state = (value, message = '') => writeFileSafe(STATE, JSON.stringify({ state: value, message, at: Date.now() }));

// The commit the running site was started with (null: not running, '' : running, but too old to say).
async function runningVersion() {
  const port = await runningPort();
  if (!port) return null;
  try {
    const host = cfg.HOST === '0.0.0.0' || cfg.HOST === '::' ? '127.0.0.1' : cfg.HOST;
    return (await (await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${port}/api/status`)).json()).version || '';
  } catch {
    return '';
  }
}

// Your own edits to the project's files are set aside and put back on top of the new version.
async function updateClone() {
  // No commits of its own: this copy's commit was once the published one. (When the history on GitHub is rewritten,
  // such a copy can't be merged with it, but can simply move to the new version.)
  const head = await git(ROOT, ['rev-parse', 'HEAD']);
  const unchanged = (await git(ROOT, ['merge-base', '--fork-point', '@{u}', 'HEAD']).catch(() => '')) === head;
  // A "git pull" that stopped halfway on a conflict blocks everything else: undo it first.
  if (unchanged && (await git(ROOT, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => ''))) await git(ROOT, ['merge', '--abort']);
  const edited = Boolean(await git(ROOT, ['status', '--porcelain', '--untracked-files=no']));
  if (edited) await git(ROOT, ['stash', 'push', '-m', 'before npm run update']);
  let failure = null;
  try {
    // --keep refuses, like a merge, to write over files of yours that git does not know.
    await git(ROOT, unchanged ? ['reset', '--keep', '@{u}'] : ['merge', '--ff-only', '@{u}']);
  } catch (e) {
    failure = e;
  }
  if (edited) {
    try {
      await git(ROOT, ['stash', 'pop']);
    } catch {
      // They clash with the new version: run the new version as it is. Git keeps the edits in the stash.
      await git(ROOT, ['reset', '--hard', 'HEAD']);
      say('Your own edits clash with the new version, so they were set aside. "git stash pop" brings them back.');
    }
  }
  if (failure) throw new Error(`Git could not update this copy: ${String(failure.stderr || failure.message).trim()}`);
}

// Copies the new files over the old ones. Any file it replaces with different content is kept in `backup`.
function copyOver(from, to, backup, rel = '') {
  for (const entry of fs.readdirSync(path.join(from, rel), { withFileTypes: true })) {
    const name = path.join(rel, entry.name);
    if (!rel && ['data', 'node_modules', '.git'].includes(entry.name)) continue;
    if (entry.isDirectory()) copyOver(from, to, backup, name);
    else if (entry.isFile()) {
      const target = path.join(to, name);
      const next = fs.readFileSync(path.join(from, name));
      if (fs.existsSync(target)) {
        if (fs.readFileSync(target).equals(next)) continue;
        fs.mkdirSync(path.dirname(path.join(backup, name)), { recursive: true });
        fs.copyFileSync(target, path.join(backup, name));
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, next);
    }
  }
}

async function updateZip(latest) {
  const work = path.join(cfg.DATA, 'update');
  const backup = path.join(cfg.DATA, 'update-backup');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, 'new'), { recursive: true });
  try {
    const res = await fetch(`https://codeload.github.com/${REPO}/tar.gz/${latest}`, { signal: AbortSignal.timeout(300000) });
    if (!res.ok) throw new Error(`The download failed (${res.status}).`);
    fs.writeFileSync(path.join(work, 'new.tar.gz'), Buffer.from(await res.arrayBuffer()));
    // Windows 10+, macOS and Linux all come with tar.
    const r = spawnSync('tar', ['-xzf', 'new.tar.gz', '-C', 'new', '--strip-components=1'], { cwd: work, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`The download could not be unpacked: ${r.error ? r.error.message : r.stderr}`);
    if ((await currentVersion(path.join(work, 'new'))) !== latest) throw new Error('The download is not the version that was asked for.');
    fs.rmSync(backup, { recursive: true, force: true });
    copyOver(path.join(work, 'new'), ROOT, backup);
    say(`The files it replaced are kept in ${backup}`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function installPackages() {
  process.env.PATH = path.dirname(process.execPath) + path.delimiter + (process.env.PATH || '');
  const r = spawnSync('npm install --no-audit --no-fund', { cwd: ROOT, shell: true, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`"npm install" failed. Run "npm run update" to try again.\n${r.stderr || ''}`);
}

const live = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'live.js'), ...args], { cwd: ROOT, stdio: 'inherit' }).status === 0;

async function main() {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  state('running');
  say('Looking for a new version…');
  const { available, latest } = await checkForUpdate(ROOT);
  if (available) {
    say('Downloading it…');
    await (isClone(ROOT) ? updateClone() : updateZip(latest));
  }
  say('Checking the packages…');
  installPackages();
  const running = await runningVersion();
  // Also after a plain "git pull": the files are new, but the site still runs the old version.
  if (running !== null && running === (await currentVersion(ROOT))) say('You already have the latest version, and it is running.');
  else {
    if (running !== null) {
      say('Restarting…');
      live('stop');
    }
    if (!live('start', ...(fromPage ? ['--no-open'] : []))) throw new Error('The new version is installed but did not start. Open it from your desktop, or run "npm start" to see why.');
    say('Done: you have the latest version.');
  }
  state('done');
}

module.exports = { copyOver };

if (require.main === module) {
  main().catch((e) => {
    say(`Not updated: ${e.message}`);
    state('failed', e.message.split('\n')[0]);
    process.exitCode = 1;
  });
}
