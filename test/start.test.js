// A phone that will not start: the page must learn how long it has taken and why it failed, and get an end to it.
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-test-'));
Object.assign(process.env, { HANDSET_DATA: DATA, HANDSET_ALLOW_NO_SDK: '1', MAX_DEVICES: '1', WARM_DEVICES: '0', HANDSET_AVD: 'no-such-phone', ANDROID_AVD_HOME: DATA });
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));
const { DevicePool, failureReason } = require('../server/pool');
const { SessionManager } = require('../server/sessions');
const store = require('../server/store');
console.log = () => {}; // the server's log lines

// The emulator program is the one part replaced: each start does what the test says.
function pool(start) {
  const p = new DevicePool();
  p.kill = async () => {};
  p.cleanTempFilesSoon = () => {};
  p.spawnEmulator = start;
  return p;
}

test('a start that keeps failing ends with the reason instead of being tried forever', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0;
  const p = pool(async () => {
    starts++;
    throw new Error('emulator exited (the emulator said: x86_64 emulation currently requires hardware acceleration!)');
  });
  await assert.rejects(p.acquire({ phone: 'standard' }), /3 times.*requires hardware acceleration/s);
  assert.equal(starts, 3);
});

test('while it is tried again, the last failure and the try are known', async () => {
  let fail;
  const p = pool(() => new Promise((_, reject) => (fail = reject)));
  p.acquire({ phone: 'standard' }).catch(() => {});
  const first = p.startInfo('no-such-phone');
  assert.equal(first.tries, 0);
  assert.equal(first.reason, '');
  assert.ok(Date.now() - first.since < 5000);
  const before = fail;
  fail(new Error('timed out'));
  while (fail === before) await new Promise((r) => setImmediate(r));
  assert.equal(p.startInfo('no-such-phone').tries, 1);
  assert.match(p.startInfo('no-such-phone').reason, /did not finish starting/);
});

test('the reason given is the emulator’s error, not the hint printed under it', () => {
  const said = 'INFO         | Android emulator version 36\nERROR        | Unknown AVD name [no-such-phone], use -list-avds to see valid list.\nERROR        | (Note: Directories are searched in the order $ANDROID_AVD_HOME and $HOME)\n';
  assert.match(failureReason(said), /^Unknown AVD name \[no-such-phone\]/);
});

test('nothing starting: there is nothing to tell', () => {
  assert.equal(pool(async () => 1).startInfo('no-such-phone'), null);
});

test('the page is told when a start fails, without anything else changing', () => {
  const p = Object.assign(new EventEmitter(), { stats: () => ({ booting: 1, full: false }), position: () => 1, canServe: () => true, acquire: () => new Promise(() => {}), knownAbis: () => null, cancel() {}, info: { since: Date.now() - 65000, tries: 0, reason: '' }, startInfo() { return this.info; } });
  const sessions = new SessionManager(p, { ports: { watch() {}, unwatch() {} } });
  const s = sessions.create(store.get(store.DEV_PHONE), '127.0.0.1', null, { local: true });
  const sent = [];
  s.client = { readyState: 1, send: (m) => sent.push(JSON.parse(m)) };
  p.emit('change');
  p.emit('change');
  assert.equal(sent.length, 1);
  assert.ok(sent[0].starting.elapsed >= 65000 && sent[0].starting.elapsed < 70000);
  p.info = { since: Date.now(), tries: 1, reason: 'no hardware acceleration' };
  p.emit('change');
  assert.equal(sent.length, 2);
  assert.deepEqual([sent[1].starting.tries, sent[1].starting.reason], [1, 'no hardware acceleration']);
  s.client = null;
  sessions.end(s);
});
