// The automatic sign-in on a stand-in app (test/fakeapp.js): what it must get right that it got wrong before.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-test-'));
Object.assign(process.env, { HANDSET_DATA: DATA, HANDSET_ALLOW_NO_SDK: '1' });
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));
console.log = () => {};
const { signIn } = require('../server/autologin');
const { fakeApp, APPS, PKG } = require('./fakeapp');

const FIELDS = (password = 'secret1') => [{ label: 'Username', value: 'aryan@example.com', secret: false }, { label: 'Password', value: password, secret: true }];
// Signs in on one stand-in app. `person` runs once the sign-in asks for them, as someone at the phone would.
async function run(name, { password, person, pausable = true } = {}) {
  const app = fakeApp(APPS[name]());
  const steps = [];
  const pauses = [];
  const res = await signIn({
    serial: 'emulator-5620', pkg: PKG, fields: FIELDS(password), io: app.io,
    prepare: async () => {}, launch: async () => {}, onLoginScreen: async () => {}, cancelled: () => false,
    onStep: (s) => steps.push(s),
    onPause: pausable ? (m) => { pauses.push(m); if (m && person) setTimeout(() => person(app), 300); } : undefined,
  });
  app.stop();
  return { res, app, steps, pauses };
}

test('a wrong password shown after a loading screen is not reported as signed in', async () => {
  const { res, app } = await run('spinnerWrong', { password: 'wrong' });
  assert.equal(res.ok, false); // was: ok, while the spinner was still on screen
  assert.match(res.message, /Incorrect username or password/);
  assert.equal(app.screen, 'loginError');
});

test('a right password behind a loading screen is signed in once the app shows its home', async () => {
  const { res, app } = await run('spinner');
  assert.equal(res.ok, true);
  assert.equal(app.screen, 'home');
});

test('a CAPTCHA is left to the person; nothing is sent without it, and the sign-in carries on after', async () => {
  const { res, app, pauses } = await run('captcha', {
    person: (a) => {
      a.person.fill('Enter the characters shown', 'x7k2p');
      a.person.press('Login');
    },
  });
  assert.ok(pauses[0] && /CAPTCHA/.test(pauses[0]));
  assert.ok(!app.log.some((l) => l === 'click Login')); // never pressed by the sign-in itself
  assert.ok(!app.log.some((l) => /fill Enter the characters/.test(l))); // never typed into
  assert.equal(res.ok, true);
  assert.equal(app.screen, 'home');
});

test('a one-time code waits for the person, then carries on to the signed-in app', async () => {
  const { res, app, pauses } = await run('otp', {
    person: (a) => {
      a.person.fill('Code', '123456');
      a.person.press('Verify');
    },
  });
  assert.match(pauses[0], /one-time code/);
  assert.equal(pauses[pauses.length - 1], null); // the page is told the wait is over
  assert.equal(res.ok, true);
  assert.equal(app.screen, 'home');
});

test('without a page to show the wait on, a one-time code is handed over as before', async () => {
  const { res } = await run('otp', { pausable: false });
  assert.equal(res.handOver, true);
});

test('an update pop-up is closed with "Later", not left to time out', async () => {
  const { res, app } = await run('updateDialog');
  assert.equal(res.ok, true); // was: gave up after 30 s
  assert.ok(app.log.includes('click Later') && !app.log.includes('click Update'));
});

test('an error pop-up is reported with its message, not only its title', async () => {
  const { res } = await run('errorDialog');
  assert.equal(res.ok, false);
  assert.match(res.message, /Invalid email or password/);
});

test('"Continue with Google" is never chosen over the e-mail sign-in', async () => {
  const { res, app } = await run('socialFirst');
  assert.equal(res.ok, true);
  assert.ok(!app.log.some((l) => /Google|Facebook/.test(l)));
});

// Switching accounts (2026-12-30): the next account's details on sign-in screens that remember the last one, group a
// phone number's digits, or draw their own boxes. Each must end signed in, with the box holding exactly this account's
// value, and the form sent once. Before the fix: the number typed two or three times, or the form sent with the
// previous account's username.
async function runUser(name) {
  const spec = APPS[name]();
  const app = fakeApp(spec);
  const res = await signIn({
    serial: 'emulator-5620', pkg: PKG, io: app.io,
    fields: [{ label: 'Username', value: spec.user, secret: false }, { label: 'Password', value: 'secret1', secret: true }],
    prepare: async () => {}, launch: async () => {}, onLoginScreen: async () => {}, cancelled: () => false, onStep: () => {}, onPause: () => {},
  });
  app.stop();
  const box = spec.screens.login.nodes[1].hint;
  return { res, app, shown: app.value('login', box), sends: app.log.filter((l) => l === 'click Log in').length };
}

for (const [name, shown, what] of [
  ['phone', '98765 43210', 'a phone number the app groups as it is typed'],
  ['customPhoneBare', '98765 43210', 'a phone number in a box the app draws itself'],
  ['remembered', 'aryan@example.com', 'an e-mail box that still holds the previous account'],
  ['customRemembered', 'aryan@example.com', 'a box the app draws that still holds the previous account'],
  ['customUser', 'aryan@example.com', 'an empty box the app draws, showing "Username"'],
]) {
  test(`switching accounts: ${what} gets this account's value once, and signs in`, async () => {
    const { res, app, shown: got, sends } = await runUser(name);
    assert.equal(got, shown); // was: 98765 4321098765432109876543210, or old.user@example.com
    assert.equal(sends, 1); // never sent twice, never sent with someone else's username
    assert.equal(res.ok, true);
    assert.equal(app.screen, 'home');
  });
}

test('switching accounts: a box for something else that the app filled in (an organisation code) is left alone', async () => {
  const spec = APPS.orgCode();
  spec.screens.login.nodes[1].prefill = 'ACME';
  const app = fakeApp(spec);
  await signIn({
    serial: 'emulator-5620', pkg: PKG, io: app.io, fields: FIELDS(),
    prepare: async () => {}, launch: async () => {}, onLoginScreen: async () => {}, cancelled: () => false, onStep: () => {}, onPause: () => {},
  });
  app.stop();
  assert.equal(app.value('login', 'Organisation code'), 'ACME');
  assert.equal(app.value('login', 'Username'), 'aryan@example.com');
});
