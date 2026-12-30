// Bugs found in the full test of 2026-12-29: each test fails on the code from before its fix.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-test-'));
Object.assign(process.env, { HANDSET_DATA: DATA, HANDSET_ALLOW_NO_SDK: '1', WARM_DEVICES: '0', HANDSET_AVD: 'no-such-phone', ANDROID_AVD_HOME: DATA });
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));
console.log = () => {}; // the server's log lines

test('the sign-in helper: a connection lost halfway through an answer ends the request', async () => {
  const { A11y } = require('../server/a11y');
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '1000' });
    res.write('{"value":');
    setTimeout(() => res.socket.destroy(), 50); // the helper stops before the rest
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const helper = Object.assign(Object.create(A11y.prototype), { port: srv.address().port });
  const outcome = await Promise.race([helper.req('GET', '/status').then(() => 'answered', (e) => e.message), new Promise((r) => setTimeout(() => r('still waiting'), 2000))]);
  srv.close();
  assert.equal(outcome, 'helper connection lost'); // was: still waiting, for good
});

test('the sign-in helper finds an e-mail box that is an AutoCompleteTextView', () => {
  const { A11y } = require('../server/a11y');
  const { parseHierarchy } = require('../server/autologin');
  const ui = parseHierarchy(`<hierarchy width="1080" height="2400">
    <android.widget.AutoCompleteTextView class="android.widget.AutoCompleteTextView" text="" hint="Email" bounds="[0,100][1080,200]" />
    <android.widget.EditText class="android.widget.EditText" text="" hint="Password" password="true" bounds="[0,300][1080,400]" />
  </hierarchy>`);
  const email = ui.nodes.find((n) => /AutoComplete/.test(n.cls));
  // Numbered among both kinds of box, as parseHierarchy numbers them: the first box, not the password box.
  assert.match(A11y.prototype.xpathFor.call({}, email), /AutoCompleteTextView/);
});

test('labels of an app\'s sign-in screen are still learned after 60', () => {
  const store = require('../server/store');
  const id = 'labelsapp1';
  fs.mkdirSync(path.join(DATA, 'apps', id), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'apps', id, 'meta.json'), JSON.stringify({ id, name: 'T', package: 'com.t', files: [], accounts: [] }));
  store.rememberLoginTexts(id, Array.from({ length: 60 }, (_, i) => `Label ${i}`));
  store.rememberLoginTexts(id, ['Welcome back']);
  assert.ok(store.get(id).loginTexts.includes('Welcome back'));
});

test('a Developer phone port is offered again after adb did not answer in time', async () => {
  const { PortMirror } = require('../server/devports');
  const on = new Map();
  let slow = true;
  const reverse = async (_serial, cmd) => {
    if (cmd === 'list-forward') return [...on].map(([a, b]) => `host-1 tcp:${a} tcp:${b}\n`).join('');
    const m = /^forward:norebind:tcp:(\d+);tcp:(\d+)$/.exec(cmd);
    if (m && slow) throw new Error('adb did not answer'); // not a refusal
    if (m) on.set(+m[1], +m[2]);
    return '';
  };
  const listening = '  TCP    127.0.0.1:8000    0.0.0.0:0    LISTENING\n';
  const mirror = new PortMirror({ sitePort: 3000, list: async () => listening, reverse, every: 0 });
  mirror.watch('emulator-5620', () => {});
  await mirror.tick();
  slow = false;
  await mirror.tick();
  assert.deepEqual([...on], [[8000, 8000]]); // was: never tried again
  mirror.stop();
});
