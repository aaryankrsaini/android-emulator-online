// The Developer phone: an empty phone with no app of its own, which stays awake while someone codes.
const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-test-'));
Object.assign(process.env, { HANDSET_DATA: DATA, HANDSET_ALLOW_NO_SDK: '1', IDLE_SECONDS: '120', PAUSE_HIDDEN_SECONDS: '60', DEV_IDLE_MINUTES: '30' });
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

// adb stands in for a real phone here: it records what it is asked to do.
const ran = [];
let answers = [];
const adbModule = require('../server/adb');
adbModule.adb = async (serial, args) => (ran.push(args.join(' ')), { stdout: 'Success', stderr: '' });
adbModule.shell = async (serial, cmd) => {
  ran.push(cmd);
  const hit = answers.find(([re]) => re.test(cmd));
  return hit ? hit[1] : '';
};
const cfg = require('../server/config');
const store = require('../server/store');
const { SessionManager, newestApp } = require('../server/sessions');
console.log = () => {}; // the server's log lines

const phone = (extra = {}) => ({ serial: 'emulator-5620', avd: cfg.AVD, state: 'busy', startedAt: 1, installedApps: {}, ...extra });

class Pool extends EventEmitter {
  constructor(...phones) {
    super();
    this.next = phones;
    this.devices = [];
    this.waiters = [];
    this.paused = [];
    this.released = [];
  }
  async acquire() {
    const d = this.next.shift();
    this.devices.push(d);
    return d;
  }
  release(d) {
    this.released.push(d.serial);
    this.devices = this.devices.filter((x) => x !== d);
  }
  async pause(d) {
    this.paused.push(d.serial);
  }
  async resume() {}
  async deviceAbis() {
    return ['x86_64'];
  }
  adopted(serial) {
    return this.devices.find((d) => d.serial === serial) || null;
  }
  knownAbis() { return null; }
  stats() { return { booting: 0, full: false }; }
  position() { return 0; }
  startInfo() { return null; }
  canServe() { return true; }
  cancel() {}
  maintain() {}
  save() {}
  startHelper() {}
  finishPostLaunch() {}
  releaseUnclaimed() {}
}
const portsStub = () => {
  const on = new Map();
  return { on, watch: (serial, cb) => on.set(serial, cb), unwatch: (serial) => on.delete(serial) };
};
const socket = () => Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, sent: [], send(m) { this.sent.push(m); }, close() {} });
const until = async (ok) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(ok(), 'did not happen');
};
async function open(pool, opts = {}) {
  ran.length = 0;
  const ports = portsStub();
  const sessions = new SessionManager(pool, { ports });
  sessions.startStream = () => {};
  const s = sessions.create(store.get(store.DEV_PHONE), '127.0.0.1', null, { local: true, ...opts });
  await until(() => s.state === 'running' || s.state === 'ended');
  return { sessions, s, ports };
}
const stop = (sessions) => sessions.active().forEach((s) => sessions.end(s));

test('it is an app of its own that never shows up among the uploaded apps', () => {
  const app = store.publicView(store.get(store.DEV_PHONE));
  assert.equal(app.name, 'Developer phone');
  assert.equal(app.dev, true);
  assert.deepEqual(store.listLocal(), []);
  assert.deepEqual(store.recent(), []);
});

test('it opens without installing or starting any app', async () => {
  const { sessions, s } = await open(new Pool(phone()));
  assert.equal(s.state, 'running');
  assert.deepEqual(ran.filter((c) => /^install|monkey|am start/.test(c)), []);
  stop(sessions);
});

test('apps installed in advance on a spare phone are gone before it is handed over', async () => {
  const d = phone({ installedApps: { 'com.example.shop': 'abc123' } });
  const { sessions } = await open(new Pool(d));
  assert.ok(ran.some((c) => c.includes("pm uninstall 'com.example.shop'")));
  assert.deepEqual(d.installedApps, {});
  stop(sessions);
});

test('the page is told which phone to connect to and which local servers it reaches', async () => {
  const { sessions, s, ports } = await open(new Pool(phone()));
  ports.on.get('emulator-5620')([5173, 8000]);
  assert.deepEqual(s.status().dev, { serial: 'emulator-5620', ports: [5173, 8000], idleMinutes: 30 });
  stop(sessions);
  assert.equal(ports.on.size, 0);
});

test('an ordinary app session does not get the PC’s servers', () => {
  const { Session } = require('../server/sessions');
  const s = new Session({ id: 'app1', name: 'Shop', package: 'com.example.shop' }, '127.0.0.1');
  assert.equal(s.status().dev, undefined);
});

test('it stays awake with its tab hidden, closed, and for DEV_IDLE_MINUTES after that', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pool = new Pool(phone());
  const { sessions, s } = await open(pool);
  const ws = socket();
  sessions.attach(s, ws);
  sessions.onVisibility(s, true);
  t.mock.timers.tick(10 * 60000);
  assert.deepEqual(pool.paused, []);
  ws.emit('close');
  t.mock.timers.tick(29 * 60000);
  assert.deepEqual(pool.paused, []);
  assert.equal(s.state, 'running');
  t.mock.timers.tick(60000);
  assert.equal(s.state, 'ended');
});

test('a phone nobody ever looked at is still given back quickly', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessions = new SessionManager(new Pool(), { ports: portsStub() });
  sessions.run = async () => {};
  const s = sessions.create(store.get(store.DEV_PHONE), '127.0.0.1', null, { local: true });
  t.mock.timers.tick(120000);
  assert.equal(s.state, 'ended');
});

test('opening another app never ends a Developer phone to make room', async () => {
  const pool = new Pool(phone());
  const { sessions, s } = await open(pool);
  s.seen = true; // its tab was closed
  pool.canServe = () => false;
  sessions.run = async () => {};
  sessions.create({ id: 'app1', name: 'Shop', package: 'com.example.shop' }, '127.0.0.1', null, { local: true });
  assert.equal(s.state, 'running');
  stop(sessions);
});

test('after a crash it carries on as an empty Developer phone', async () => {
  const pool = new Pool(phone(), phone({ serial: 'emulator-5622', startedAt: 2 }));
  const { sessions, s, ports } = await open(pool);
  const ws = socket();
  sessions.attach(s, ws);
  pool.emit('died', s.device);
  await until(() => s.state === 'running' && s.device.serial === 'emulator-5622');
  assert.deepEqual([...ports.on.keys()], ['emulator-5622']);
  assert.ok(ws.sent.some((m) => /"notice".*Run your app again/.test(m)));
  stop(sessions);
});

test('it survives a server restart with its local servers', async () => {
  const d = phone();
  const pool = new Pool(d);
  const first = await open(pool);
  first.sessions.persist();
  const ports = portsStub();
  const again = new SessionManager(pool, { ports });
  again.restore();
  const s = again.get(first.s.id);
  assert.equal(s.state, 'running');
  assert.deepEqual([...ports.on.keys()], ['emulator-5620']);
  for (const m of [first.sessions, again]) stop(m);
});

test('the app someone is developing is the one installed last, never our own helper', () => {
  const list = '1700000100 com.example.old\n1700000300 com.example.new\n1700000900 io.appium.uiautomator2.server\n';
  assert.equal(newestApp(list), 'com.example.new');
  assert.equal(newestApp(''), null);
});

test('Home on a phone without a home screen brings that app back', async () => {
  const { sessions, s } = await open(new Pool(phone({ emptyHome: true })));
  answers = [[/pm list packages -3/, '1700000300 com.example.new\n'], [/resolve-activity/, 'priority=0\ncom.example.new/.MainActivity\n']];
  await sessions.bringToFront(s);
  answers = [];
  assert.ok(ran.some((c) => /am start .*-n 'com\.example\.new\/\.MainActivity'/.test(c)));
  stop(sessions);
});
