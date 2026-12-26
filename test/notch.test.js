// The Pixel 7 profile brings a camera notch measured for a 1080-pixel screen. These phones are 464 pixels wide, so it
// lies outside the screen, but apps still kept 136 pixels free for it after a switch from Tablet back to Phone. The
// status bar of a Standard phone has a setting of its own for it, and was 136 pixels tall from the start.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'handset-test-'));
Object.assign(process.env, { HANDSET_DATA: DATA, HANDSET_ALLOW_NO_SDK: '1', HANDSET_AVD: 'no-such-phone', ANDROID_AVD_HOME: DATA });
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

// adb stands in for a real phone: it answers that Android is up, and records what it is asked to do.
let ran = [];
let broken = false;
let says = 'notch_off'; // what the phone answers once its screen has no strip any more
const adbModule = require('../server/adb');
adbModule.adb = async () => ({ stdout: '', stderr: '' });
adbModule.shell = async (_serial, cmd) => {
  ran.push(cmd);
  if (broken && /cmd overlay/.test(cmd)) throw new Error('device offline');
  if (/cmd overlay/.test(cmd)) return says;
  return /sys\.boot_completed/.test(cmd) ? '1' : /echo ok/.test(cmd) ? 'ok' : '0';
};
const { DevicePool, Device } = require('../server/pool');
console.log = () => {}; // the server's log lines

function setUp() {
  ran = [];
  broken = false;
  says = 'notch_off';
  const pool = new DevicePool();
  // Nothing here may start, end or look for a real program on this computer.
  for (const m of ['kill', 'attachQemu', 'setPriority', 'pinCores', 'maintain', 'startHelper', 'pushScrcpy', 'addTestMedia', 'freezeWhenSettled', 'winProcess', 'waitForInternet', 'save']) pool[m] = async () => {};
  const device = Object.assign(new Device(0), { pid: process.pid, qemuPid: process.pid });
  pool.devices.push(device);
  return { pool, device };
}
const notchOff = () => ran.filter((c) => c.includes('cmd overlay disable com.android.internal.emulation.pixel_7')).length;

test('a new phone has its notch off before an app may open on it', async () => {
  const { pool, device } = setUp();
  await pool.waitForBoot(device);
  await device.setupDone;
  assert.equal(notchOff(), 1);
});

test('the status bar made tall for the notch goes back to its normal height too', async () => {
  const { pool, device } = setUp();
  await pool.noNotch(device);
  assert.match(ran.join('\n'), /cmd overlay disable com\.android\.systemui\.emulation\.pixel_7/);
});

test('a phone whose strip did not go away is not taken for repaired', async () => {
  const { pool, device } = setUp();
  says = '';
  await pool.noNotch(device);
  says = 'notch_off';
  await pool.noNotch(device);
  await pool.noNotch(device);
  assert.equal(notchOff(), 2);
});

test('a Light phone has no status bar: nothing to wait for', async () => {
  const { pool, device } = setUp();
  pool.isAtd = () => true;
  await pool.noNotch(device);
  assert.equal(notchOff(), 1);
  assert.doesNotMatch(ran.join('\n'), /systemui|sleep/);
});

test('a phone from before this fix loses it when it wakes up, once', async () => {
  const { pool, device } = setUp();
  for (let i = 0; i < 2; i++) {
    device.paused = true;
    await pool.resumeNow(device);
  }
  assert.equal(notchOff(), 1);
});

test('a phone that did not answer is asked again the next time', async () => {
  const { pool, device } = setUp();
  broken = true;
  await pool.noNotch(device);
  broken = false;
  await pool.noNotch(device);
  await pool.noNotch(device);
  assert.equal(notchOff(), 2);
});
