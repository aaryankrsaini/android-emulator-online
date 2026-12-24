const net = require('net');
const { ADB } = require('./config');
const { run } = require('./util');

// One install at a time per phone. Two side by side on one phone (an app installed in advance and the sign-in
// helper) hung for minutes or failed with no reason given (seen 2026-12-10, 80 MB app on a busy PC).
const installQueue = new Map(); // serial -> promise of the install running last

function adb(serial, args, opts) {
  const call = () => run(ADB, serial ? ['-s', serial, ...args] : args, opts);
  if (!serial || !/^install(-multiple)?$/.test(args[0])) return call();
  const before = installQueue.get(serial) || Promise.resolve();
  const mine = before.catch(() => {}).then(call);
  const tail = mine.catch(() => {});
  installQueue.set(serial, tail);
  tail.then(() => installQueue.get(serial) === tail && installQueue.delete(serial));
  return mine;
}

const shell = async (serial, cmd, opts) => (await adb(serial, ['shell', cmd], opts)).stdout;

// Runs a command on the phone through the adb server already running on this PC (port 5037), without starting
// adb.exe. Starting a program took 1-5 s while a phone kept the CPU busy (measured 2026-12-11: `adb version` 1.1 s,
// on a loaded PC 5 s), most of a screenshot's time; the screenshot itself takes 0.2-0.4 s on the phone.
function execOut(serial, command, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(5037, '127.0.0.1');
    const chunks = [];
    let stage = 0; // 0: switching to the phone, 1: starting the command, 2: reading its output
    let buf = Buffer.alloc(0);
    const fail = (err) => {
      sock.destroy();
      reject(err);
    };
    const request = (s) => sock.write(`${Buffer.byteLength(s).toString(16).padStart(4, '0')}${s}`);
    sock.setTimeout(timeoutMs, () => fail(new Error('adb did not answer')));
    sock.on('error', fail);
    // A connection that closes without an error or a clean end (adb restarted) would otherwise never settle.
    sock.on('close', () => fail(new Error('adb closed the connection')));
    sock.on('connect', () => request(`host:transport:${serial}`));
    sock.on('data', (d) => {
      if (stage === 2) return chunks.push(d);
      buf = Buffer.concat([buf, d]);
      if (buf.length < 4) return;
      const status = buf.subarray(0, 4).toString();
      if (status !== 'OKAY') return fail(new Error(`adb: ${buf.subarray(8).toString() || status}`));
      buf = buf.subarray(4);
      if (stage === 0) {
        stage = 1;
        request(`exec:${command}`);
      } else {
        stage = 2;
        if (buf.length) chunks.push(buf);
      }
    });
    sock.on('end', () => (stage === 2 ? resolve(Buffer.concat(chunks)) : fail(new Error('adb closed the connection'))));
  });
}

// One adb reverse request about a phone ("list-forward", "forward:norebind:tcp:1;tcp:1", "killforward:tcp:1"), asked
// directly for the same reason as execOut: a Developer phone's ports are looked at every few seconds (devports.js).
function reverse(serial, command, { port = 5037, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    let sent = false;
    const request = (s) => sock.write(`${Buffer.byteLength(s).toString(16).padStart(4, '0')}${s}`);
    const done = (err, text) => {
      sock.destroy();
      if (err) reject(err);
      else resolve(text);
    };
    // The phone's answer: OKAY, for a list followed by its length and text; or FAIL, a length and the reason.
    const finish = () => {
      const text = buf.toString();
      const fail = /FAIL[0-9a-f]{4}([\s\S]*)/i.exec(text);
      if (fail) return done(new Error(fail[1].trim() || 'adb refused'));
      if (!text.startsWith('OKAY')) return done(new Error('adb closed the connection'));
      done(null, text.replace(/^(OKAY)+/, '').replace(/^[0-9a-f]{4}/i, ''));
    };
    sock.setTimeout(timeoutMs, () => done(new Error('adb did not answer')));
    sock.on('error', done);
    sock.on('connect', () => request(`host:transport:${serial}`));
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (sent || buf.length < 4) return;
      if (buf.subarray(0, 4).toString() !== 'OKAY') return finish();
      buf = buf.subarray(4);
      sent = true;
      request(`reverse:${command}`);
    });
    sock.on('end', finish);
  });
}

async function screencap(serial) {
  try {
    const png = await execOut(serial, 'screencap -p');
    if (png.length > 8 && png[0] === 0x89 && png[1] === 0x50) return png; // a PNG
  } catch {}
  const { stdout } = await adb(serial, ['exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 15000 });
  return stdout;
}

module.exports = { adb, shell, screencap, reverse };
