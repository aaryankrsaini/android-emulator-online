// `npm run update` on throwaway copies: a git clone gets the new version, keeps the owner's edits, and restarts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { currentVersion, checkForUpdate } = require('../server/version');
const { copyOver } = require('../scripts/update');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'handset update-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const put = (dir, name, text) => (fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }), fs.writeFileSync(path.join(dir, name), text));
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

// The real updater, with a live.js that only notes what it was asked: a real one would stop this PC's own phones.
const origin = path.join(TMP, 'origin');
fs.mkdirSync(origin);
for (const f of ['scripts/update.js', 'server/version.js', 'server/config.js', 'server/util.js']) put(origin, f, read(ROOT, f));
put(origin, 'scripts/live.js', `module.exports = { runningPort: async () => (process.env.TEST_PORT ? +process.env.TEST_PORT : null) };
if (require.main === module) require('fs').appendFileSync(require('path').join(process.env.HANDSET_DATA, 'live.txt'), process.argv.slice(2).join(' ') + '\\n');`);
put(origin, 'package.json', '{"name":"t","version":"1.0.0","private":true}');
put(origin, 'a.txt', 'one\n\n\n\n\nend\n');
put(origin, '.gitignore', 'data/\npackage-lock.json\n');
git(origin, 'init', '-q', '-b', 'main');
git(origin, 'add', '.');
git(origin, 'commit', '-qm', 'one');

function clone(name) {
  const dir = path.join(TMP, name);
  execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@t', origin, dir]);
  return dir;
}
function update(dir, ...args) {
  const data = path.join(dir, 'data');
  const env = { ...process.env, HANDSET_DATA: data, CI: '1' };
  const r = spawnSync(process.execPath, ['scripts/update.js', ...args], { cwd: dir, encoding: 'utf8', env });
  return { ...r, state: JSON.parse(read(data, 'update.json')), live: fs.existsSync(path.join(data, 'live.txt')) ? read(data, 'live.txt') : '' };
}
const plain = clone('plain');
const edited = clone('edited');
const clash = clone('clash');
const diverged = clone('diverged');
const stuck = clone('stuck');
put(origin, 'a.txt', 'two\n\n\n\n\nend\n');
git(origin, 'commit', '-qam', 'two');

test('a clone sees the new version, gets it and starts it', async () => {
  assert.equal((await checkForUpdate(plain)).available, true);
  const r = update(plain, '--from-page');
  assert.equal(r.state.state, 'done', r.stdout + r.stderr);
  assert.equal(read(plain, 'a.txt'), 'two\n\n\n\n\nend\n');
  assert.equal(r.live, 'start --no-open\n');
  assert.equal(await currentVersion(plain), git(origin, 'rev-parse', 'HEAD'));
  assert.equal((await checkForUpdate(plain)).available, false);
});

test('edits that fit the new version are kept in place', () => {
  put(edited, 'a.txt', 'one\n\n\n\n\nmine\n');
  assert.equal(update(edited).state.state, 'done');
  assert.equal(read(edited, 'a.txt'), 'two\n\n\n\n\nmine\n');
});

test('edits that clash are set aside, never lost or left half merged', () => {
  put(clash, 'a.txt', 'mine\n\n\n\n\nend\n');
  assert.equal(update(clash).state.state, 'done');
  assert.equal(read(clash, 'a.txt'), 'two\n\n\n\n\nend\n');
  assert.match(git(clash, 'stash', 'show', '-p'), /\+mine/);
});

test('a copy that cannot be updated says so, and nothing is stopped', () => {
  put(diverged, 'b.txt', 'own commit');
  git(diverged, 'add', '.');
  git(diverged, 'commit', '-qm', 'own');
  put(diverged, 'a.txt', 'mine\n');
  const r = update(diverged);
  assert.equal(r.status, 1);
  assert.equal(r.state.state, 'failed');
  assert.equal(r.live, '');
  assert.equal(read(diverged, 'a.txt'), 'mine\n');
});

// Last of the clone tests: it rewrites the published history.
test('after the published history was rewritten, a copy stuck in a failed "git pull" still updates', () => {
  git(stuck, 'pull', '-q', '--ff-only');
  git(origin, 'reset', '-q', '--hard', 'HEAD~1');
  put(origin, 'a.txt', 'three\n\n\n\n\nend\n');
  git(origin, 'commit', '-qam', 'three');
  put(stuck, 'data/apps.txt', 'kept');
  assert.throws(() => git(stuck, 'pull', '--no-rebase'));
  assert.match(read(stuck, 'a.txt'), /<<<<<<</);
  const r = update(stuck);
  assert.equal(r.state.state, 'done', r.stdout + r.stderr);
  assert.equal(read(stuck, 'a.txt'), 'three\n\n\n\n\nend\n');
  assert.equal(read(stuck, 'data/apps.txt'), 'kept');
  assert.equal(git(stuck, 'rev-parse', 'HEAD'), git(origin, 'rev-parse', 'HEAD'));
});

test('a ZIP copy: replaced files are backed up, data is left alone, an unmarked copy is never updated', async () => {
  const [from, to, backup] = ['new', 'old', 'backup'].map((n) => path.join(TMP, n));
  put(from, 'sub/a.txt', 'new');
  put(from, 'data/x', 'new');
  put(to, 'sub/a.txt', 'old');
  put(to, 'data/x', 'old');
  copyOver(from, to, backup);
  assert.equal(read(to, 'sub/a.txt'), 'new');
  assert.equal(read(backup, 'sub/a.txt'), 'old');
  assert.equal(read(to, 'data/x'), 'old');
  put(to, '.version', '$Format:%H$\n');
  assert.equal(await currentVersion(to), null);
  await assert.rejects(checkForUpdate(to), /which version/);
});
