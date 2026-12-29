// Lighter defaults for low-end PCs, and the fixes that came with them (2026-12-29).
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-test-'));
Object.assign(process.env, { HANDSET_DATA: DATA, HANDSET_ALLOW_NO_SDK: '1', WARM_DEVICES: '0', HANDSET_AVD: 'no-such-phone', ANDROID_AVD_HOME: DATA });
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));
console.log = () => {}; // the server's log lines

// The settings as a fresh server would read them with these environment variables.
function settings(env) {
  const code = "const c = require('./server/config'); process.stdout.write(JSON.stringify({ LOW_END: c.LOW_END, MAX_SIZE: c.MAX_SIZE, MIN_SIZE: c.MIN_SIZE, MAX_FPS: c.MAX_FPS, VIDEO_BITRATE: c.VIDEO_BITRATE, SPARE_EVERY_KIND: c.SPARE_EVERY_KIND, PREINSTALL_APPS: c.PREINSTALL_APPS, PAUSE_HIDDEN_SECONDS: c.PAUSE_HIDDEN_SECONDS }))";
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VIDEO_|LOW_END_PC|SPARE_EVERY_KIND|PREINSTALL_APPS|PAUSE_HIDDEN_SECONDS)/.test(k)));
  return JSON.parse(execFileSync(process.execPath, ['-e', code], { cwd: ROOT, env: { ...clean, ...env } }).toString());
}

test('a low-end PC gets lighter video and fewer spares; LOW_END_PC=0 keeps the usual ones', () => {
  assert.deepEqual(settings({ LOW_END_PC: '1' }), { LOW_END: true, MAX_SIZE: 720, MIN_SIZE: 480, MAX_FPS: 30, VIDEO_BITRATE: 4000000, SPARE_EVERY_KIND: false, PREINSTALL_APPS: 1, PAUSE_HIDDEN_SECONDS: 20 });
  assert.deepEqual(settings({ LOW_END_PC: '0' }), { LOW_END: false, MAX_SIZE: 1024, MIN_SIZE: 640, MAX_FPS: 60, VIDEO_BITRATE: 8000000, SPARE_EVERY_KIND: true, PREINSTALL_APPS: 3, PAUSE_HIDDEN_SECONDS: 60 });
});

test('a setting given on its own still wins on a low-end PC', () => {
  const s = settings({ LOW_END_PC: '1', VIDEO_MAX_FPS: '60', SPARE_EVERY_KIND: 'true' });
  assert.equal(s.MAX_FPS, 60);
  assert.equal(s.SPARE_EVERY_KIND, true);
});

test('VIDEO_MAX_SIZE below the smallest size is no longer ignored', () => {
  const s = settings({ LOW_END_PC: '0', VIDEO_MAX_SIZE: '480' });
  assert.equal(s.MAX_SIZE, 480);
  assert.equal(s.MIN_SIZE, 480); // was 640, so every stream stayed at 640
});

// A stand-in for the adb server on this PC, answering one request with `answer`.
function fakeAdb(answer) {
  return new Promise((resolve) => {
    const asked = [];
    const srv = net.createServer((sock) => {
      sock.on('data', (d) => {
        asked.push(d.toString());
        sock.end(answer);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, asked }));
  });
}

test("the phones are asked of the adb server directly, without starting adb", async () => {
  const { devices } = require('../server/adb');
  const list = 'emulator-5620\tdevice\nemulator-5622\toffline\n';
  const { srv, port, asked } = await fakeAdb(`OKAY${Buffer.byteLength(list).toString(16).padStart(4, '0')}${list}`);
  try {
    assert.equal(await devices({ port }), list);
    assert.deepEqual(asked, ['000chost:devices']);
  } finally {
    srv.close();
  }
});

test('an adb server that refuses, or none at all, is an error (the pool then starts adb)', async () => {
  const { devices } = require('../server/adb');
  const { srv, port } = await fakeAdb('FAIL0004nope');
  try {
    await assert.rejects(devices({ port }), /nope/);
  } finally {
    srv.close();
  }
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const freePort = closed.address().port;
  await new Promise((r) => closed.close(r));
  await assert.rejects(devices({ port: freePort }));
});

test('a frozen phone counts as having given its memory back only on Windows', async () => {
  const { DevicePool } = require('../server/pool');
  const p = new DevicePool();
  Object.assign(p, { mobileDataOnly: async () => {}, emuPause: async () => ({ stdout: 'OK' }), winProcess: async () => true, pinCores: () => {}, save: () => {} });
  const freeze = async (platform) => {
    const was = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      const d = { serial: 'emulator-5620', state: 'ready', avd: 'no-such-phone' };
      p.devices = [d];
      await p.pauseNow(d, { trim: true });
      return d;
    } finally {
      Object.defineProperty(process, 'platform', was);
    }
  };
  const mac = await freeze('darwin');
  assert.equal(mac.paused, true);
  assert.equal(mac.trimmed, false); // was true: counted twice when deciding whether another phone fits
  assert.equal((await freeze('win32')).trimmed, true);
});

test('an account with more steps than can be saved is refused with the reason, not cut short', () => {
  const store = require('../server/store');
  const id = 'lowendapp1';
  fs.mkdirSync(path.join(DATA, 'apps', id), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'apps', id, 'meta.json'), JSON.stringify({ id, name: 'Test', package: 'com.test', files: [], accounts: [] }));
  const steps = (n) => Array.from({ length: n }, (_, i) => ({ label: `Step ${i + 1}`, value: String(i + 1) }));
  assert.equal(store.setAccounts(id, null, [{ label: 'Admin', username: 'a', password: 'b', extras: steps(store.MAX_EXTRAS) }], { admin: true })[0].extras.length, store.MAX_EXTRAS);
  assert.throws(() => store.setAccounts(id, null, [{ label: 'Admin', username: 'a', password: 'b', extras: steps(store.MAX_EXTRAS + 1) }], { admin: true }), /Admin.*5 steps.*up to 4/);
  assert.equal(store.ownerAccounts(id, null, { admin: true })[0].extras.length, store.MAX_EXTRAS); // the saved ones are kept
});

test('the page files are answered with "not modified" when the browser already has them', async () => {
  const port = 39000 + Math.floor(Math.random() * 500);
  const { spawn } = require('child_process');
  const srv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], { env: { ...process.env, PORT: String(port), CHECK_UPDATES: '0' }, stdio: 'ignore' });
  try {
    const url = `http://127.0.0.1:${port}/assets/player.js`;
    let first;
    for (let i = 0; i < 100 && !first; i++) first = await fetch(url).catch(() => new Promise((r) => setTimeout(r, 50)));
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag && first.headers.get('last-modified'));
    assert.ok((await first.arrayBuffer()).byteLength > 1000);
    const again = await fetch(url, { headers: { 'If-None-Match': etag } });
    assert.equal(again.status, 304);
    assert.equal((await again.arrayBuffer()).byteLength, 0);
    const byDate = await fetch(url, { headers: { 'If-Modified-Since': first.headers.get('last-modified') } });
    assert.equal(byDate.status, 304);
    const changed = await fetch(url, { headers: { 'If-None-Match': 'W/"other"' } });
    assert.equal(changed.status, 200);
  } finally {
    srv.kill();
  }
});
