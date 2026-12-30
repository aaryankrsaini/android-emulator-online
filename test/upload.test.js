// Faster loading after an upload (2026-12-30): the same file again, installs that stop for a newer upload, and how
// long an install is expected to take. Each test fails on the code from before.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-test-'));
Object.assign(process.env, { HANDSET_DATA: DATA, HANDSET_ALLOW_NO_SDK: '1', WARM_DEVICES: '0', HANDSET_AVD: 'no-such-phone', ANDROID_AVD_HOME: DATA });
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));
console.log = () => {};

const apk = require('../server/apk');
const store = require('../server/store');
const { SessionManager } = require('../server/sessions');

// A small file that starts like a zip (APKs are zips), sent as the browser sends it.
const FILE = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(4000, 7)]);
const request = (buf) => Object.assign(Readable.from([buf]), { headers: { 'content-length': String(buf.length) } });

test('the same file uploaded again is not read again, and is ready at once', async () => {
  let reads = 0;
  const badging = apk.badging;
  const extractIcon = apk.extractIcon;
  apk.badging = async () => {
    reads++;
    return { package: 'com.demo.app', name: 'Demo', versionName: '1.0', versionCode: '1', abis: [], icons: [], split: null, activity: 'com.demo.app.Main' };
  };
  apk.extractIcon = async () => null;
  try {
    const seen = [];
    const first = await store.createFromUpload(request(FILE), 'demo.apk', { onRead: (m) => seen.push(m.id) });
    const again = await store.createFromUpload(request(FILE), 'demo.apk', { onRead: (m) => seen.push(m.id) });
    assert.equal(reads, 1); // was: read again (aapt2 started again, and the icon pulled out again)
    assert.notEqual(again.app.id, first.app.id); // still its own upload, with its own owner key
    assert.deepEqual(seen, [first.app.id, again.app.id]); // installing began as soon as each was read
    const a = store.get(first.app.id);
    const b = store.get(again.app.id);
    assert.equal(b.hash, a.hash);
    assert.equal(b.package, 'com.demo.app');
    assert.ok(fs.existsSync(store.installFiles(b)[0]));
    assert.equal(store.sameBuild(a.id, b), true); // a phone that has the first one has this one
    // A different file of the same app is a new build: it is read and installed.
    const other = await store.createFromUpload(request(Buffer.concat([FILE, Buffer.from('x')])), 'demo.apk');
    assert.equal(reads, 2);
    assert.equal(store.sameBuild(a.id, store.get(other.app.id)), false);
  } finally {
    apk.badging = badging;
    apk.extractIcon = extractIcon;
  }
});

// installOn without a real phone: its install step is a stand-in that takes `ms` and can be stopped.
function manager() {
  const installs = [];
  const m = Object.create(SessionManager.prototype);
  Object.assign(m, { pool: { save() {} }, installSpeed: 0 });
  m.noteInstall = () => {};
  m.installNow = (device, app, plan, timeout, onChild) => {
    const job = { app: app.id, killed: false };
    installs.push(job);
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 300);
      onChild && onChild({ kill: () => { job.killed = true; clearTimeout(t); reject(new Error('killed')); } });
    });
  };
  return { m, installs };
}
const metaOf = (id, hash) => ({ id, package: 'com.demo.app', hash, files: [] });

test('a phone that has an upload installed does not install the same file uploaded again', async () => {
  const { m, installs } = manager();
  const device = {};
  const badging = apk.badging;
  apk.badging = async () => ({ package: 'com.demo.two', name: 'Two', versionName: '1', versionCode: '1', abis: [], icons: [], split: null });
  const extractIcon = apk.extractIcon;
  apk.extractIcon = async () => null;
  try {
    const file = Buffer.concat([FILE, Buffer.from('two')]);
    const a = store.get((await store.createFromUpload(request(file), 'two.apk')).app.id);
    const b = store.get((await store.createFromUpload(request(file), 'two.apk')).app.id);
    await m.installOn(device, a, {});
    const again = await m.installOn(device, b, {});
    assert.equal(again.already, true); // was: installed a second time (25 s for a big app on a busy PC)
    assert.equal(installs.length, 1);
  } finally {
    apk.badging = badging;
    apk.extractIcon = extractIcon;
  }
});

test('an install ahead of time of an older upload stops when a newer upload of the app needs the phone', async () => {
  const { m, installs } = manager();
  const device = {};
  const older = metaOf('cccccc3', 'old');
  const newer = metaOf('dddddd4', 'new');
  const ahead = m.installOn(device, older, {}, { advance: true }).catch((e) => e.message);
  await new Promise((r) => setTimeout(r, 50));
  const t0 = Date.now();
  await m.installOn(device, newer, {});
  assert.ok(Date.now() - t0 < 450); // was: waited for the older install to finish first
  assert.equal(installs[0].killed, true);
  assert.match(await ahead, /killed/);
  assert.equal(device.installedApps['com.demo.app'], 'dddddd4');
});

test('install time is learned from this PC\'s own installs and shown as an estimate', () => {
  const m = Object.create(SessionManager.prototype);
  m.installSpeed = 0;
  const big = { id: 'eeeeee5', size: 80 * 1024 * 1024, files: [] };
  assert.equal(m.expectedInstallMs(big), null); // nothing timed yet: no guess
  m.noteInstall(big, 16000);
  const ms = m.expectedInstallMs(big);
  assert.ok(Math.abs(ms - 16000) < 50, String(ms));
  assert.ok(m.expectedInstallMs({ ...big, size: 40 * 1024 * 1024 }) < ms);
  m.noteInstall({ ...big, size: 1024 }, 3000); // a tiny app is mostly fixed cost: not counted
  assert.equal(m.expectedInstallMs(big), ms);
});

test('a program started for an install can be stopped by its caller', async () => {
  const { run } = require('../server/util');
  let child = null;
  const p = run(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { onChild: (c) => (child = c) });
  assert.ok(child);
  child.kill();
  await assert.rejects(p);
});

test('the spare phone starts waking as soon as an upload begins, not once it has been read', async () => {
  const woken = [];
  const spare = { state: 'ready', avd: 'base', paused: true };
  const m = Object.create(SessionManager.prototype);
  m.pool = { devices: [spare], spareAvd: 'base', resume: async (d) => woken.push(d), pause: () => {} };
  m.wakeForUpload();
  assert.deepEqual(woken, [spare]);
  clearTimeout(spare.uploadWake); // it would freeze again in a minute if nothing took it
  m.pool.devices = [{ ...spare, paused: false }];
  m.wakeForUpload(); // already awake: nothing to do
  assert.equal(woken.length, 1);
});
