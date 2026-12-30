// Which of this PC's servers a Developer phone gets as localhost, and how they get there.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
process.env.HANDSET_ALLOW_NO_SDK = '1'; // these tests need no phone, so no Android SDK either
const { parseListeners, mirrorable, PortMirror } = require('../server/devports');
const { reverse } = require('../server/adb');

const WINDOWS = `
Active Connections

  Proto  Local Address          Foreign Address        State
  TCP    0.0.0.0:8000           0.0.0.0:0              LISTENING
  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING
  TCP    127.0.0.1:8080         127.0.0.1:61000        ESTABLISHED
  TCP    192.168.1.5:139        0.0.0.0:0              ABHÖREN
  TCP    192.168.1.5:9000       0.0.0.0:0              LISTENING
  TCP    [::]:8000              [::]:0                 LISTENING
  TCP    [::1]:5173             [::]:0                 LISTENING
  UDP    0.0.0.0:5353           *:*
`;

test('Windows netstat: servers reachable as localhost, and whether only over IPv6', () => {
  assert.deepEqual(parseListeners(WINDOWS), [
    { port: 5173, v4: false },
    { port: 8000, v4: true },
    { port: 8080, v4: true },
  ]);
});

test('Linux ss and macOS netstat are read the same way', () => {
  const ss = 'LISTEN 0 511 127.0.0.1:3001 0.0.0.0:*\nLISTEN 0 511 *:8080 *:*\nLISTEN 0 511 [::1]:5173 [::]:*\nLISTEN 0 5 10.0.0.4:9000 0.0.0.0:*';
  assert.deepEqual(parseListeners(ss), [{ port: 3001, v4: true }, { port: 5173, v4: false }, { port: 8080, v4: true }]);
  const mac = 'tcp4  0 0  127.0.0.1.3001  *.*  LISTEN\ntcp46 0 0  *.8080  *.*  LISTEN\ntcp6  0 0  ::1.5173  *.*  LISTEN\ntcp4 0 0 10.0.0.4.9000 *.* LISTEN';
  assert.deepEqual(parseListeners(mac), [{ port: 3001, v4: true }, { port: 5173, v4: false }, { port: 8080, v4: true }]);
});

test('the tools that control the phones are never put on a phone', () => {
  // This website, adb, the phones' control ports, the radio service, forwarded helper/video ports, temporary ports.
  for (const port of [3000, 5037, 5554, 5620, 5683, 6402, 27100, 27999, 49152, 65535]) assert.equal(mirrorable(port, 3000), false, `port ${port}`);
});

test('ordinary development ports are put on the phone, Windows services are not', () => {
  for (const port of [80, 443, 4200, 5000, 5173, 8000, 8080, 8081, 9000]) assert.equal(mirrorable(port, 3000), true, `port ${port}`);
  for (const port of [22, 135, 139, 445, 5040, 5357, 7680, 42050]) assert.equal(mirrorable(port, 3000), false, `port ${port}`);
});

test('port 3000 is available to a backend when this website runs on another port', () => {
  assert.equal(mirrorable(3000, 3001), true);
  assert.equal(mirrorable(3001, 3001), false);
});

// A phone's mirrored ports, as adb keeps them.
function phone() {
  const on = new Map();
  const reverseCmd = async (_serial, cmd) => {
    if (cmd === 'list-forward') return [...on].map(([from, to]) => `host-1 tcp:${from} tcp:${to}\n`).join('');
    let m = /^forward:norebind:tcp:(\d+);tcp:(\d+)$/.exec(cmd);
    if (m) {
      if (on.has(+m[1])) throw Object.assign(new Error('cannot rebind existing socket'), { refused: true }); // as adb.reverse reports a FAIL
      on.set(+m[1], +m[2]);
      return '';
    }
    m = /^killforward:tcp:(\d+)$/.exec(cmd);
    assert.ok(m, `unexpected command ${cmd}`);
    on.delete(+m[1]);
    return '';
  };
  return { on, reverseCmd };
}
const line = (port, host = '127.0.0.1') => `  TCP    ${host}:${port}    ${host === '[::1]' ? '[::]' : '0.0.0.0'}:0    LISTENING\n`;

test('a server started later appears on the phone, and a stopped one leaves it', async () => {
  const p = phone();
  let listening = line(8000);
  const seen = [];
  const mirror = new PortMirror({ sitePort: 3000, list: async () => listening, reverse: p.reverseCmd, every: 0 });
  mirror.watch('emulator-5620', (ports) => seen.push(ports));
  await mirror.tick();
  listening = line(8000) + line(8080);
  await mirror.tick();
  listening = line(8080);
  await mirror.tick();
  assert.deepEqual(seen, [[8000], [8000, 8080], [8080]]);
  assert.deepEqual([...p.on], [[8080, 8080]]);
  mirror.stop();
});

test('mirrored ports come back after adb restarts and forgets them', async () => {
  const p = phone();
  const mirror = new PortMirror({ sitePort: 3000, list: async () => line(8000), reverse: p.reverseCmd, every: 0 });
  mirror.watch('emulator-5620', () => {});
  await mirror.tick();
  p.on.clear();
  await mirror.tick();
  assert.deepEqual([...p.on], [[8000, 8000]]);
  mirror.stop();
});

test('a mapping the developer made by hand is left alone', async () => {
  const p = phone();
  p.on.set(8081, 9999);
  let listening = line(8081);
  const mirror = new PortMirror({ sitePort: 3000, list: async () => listening, reverse: p.reverseCmd, every: 0 });
  mirror.watch('emulator-5620', () => {});
  await mirror.tick();
  listening = '';
  await mirror.tick();
  assert.deepEqual([...p.on], [[8081, 9999]]);
  mirror.stop();
});

test('a server that only listens on IPv6 (Vite on Windows) is reachable too', async (t) => {
  const server = net.createServer((s) => s.end('from ipv6'));
  const ok = await new Promise((r) => server.once('error', () => r(false)).listen(0, '::1', () => r(true)));
  if (!ok) return t.skip('no IPv6 on this computer');
  const port = server.address().port;
  const p = phone();
  const mirror = new PortMirror({ sitePort: 3000, list: async () => line(port, '[::1]'), reverse: p.reverseCmd, every: 0, allow: () => true });
  mirror.watch('emulator-5620', () => {});
  await mirror.tick();
  const target = p.on.get(port);
  assert.notEqual(target, port);
  const text = await new Promise((resolve, reject) => {
    let out = '';
    net.connect(target, '127.0.0.1').on('data', (d) => (out += d)).on('end', () => resolve(out)).on('error', reject);
  });
  assert.equal(text, 'from ipv6');
  mirror.stop();
  server.close();
});

test('relays left on the phone by an earlier run of this server are replaced', async () => {
  const p = phone();
  p.on.set(5173, 27100); // that relay ended with the server
  p.on.set(4200, 27101); // and this server is gone too
  const mirror = new PortMirror({ sitePort: 3000, list: async () => line(5173), reverse: p.reverseCmd, every: 0 });
  mirror.watch('emulator-5620', () => {});
  await mirror.tick();
  assert.deepEqual([...p.on], [[5173, 5173]]);
  mirror.stop();
});

test('two phones share one relay to the same server', async () => {
  const phones = { 'emulator-5620': phone(), 'emulator-5622': phone() };
  const mirror = new PortMirror({ sitePort: 3000, list: async () => line(5173, '[::1]'), reverse: (serial, cmd) => phones[serial].reverseCmd(serial, cmd), every: 0 });
  for (const serial of Object.keys(phones)) mirror.watch(serial, () => {});
  await mirror.tick();
  assert.equal(phones['emulator-5620'].on.get(5173), phones['emulator-5622'].on.get(5173));
  mirror.stop();
});

// adb's own protocol: "host:transport:<serial>", then the request, each answered with OKAY or FAIL.
function adbServer(answer) {
  const asked = [];
  const srv = net.createServer((s) => {
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      while (buf.length >= 4 && buf.length >= 4 + parseInt(buf.slice(0, 4), 16)) {
        const n = parseInt(buf.slice(0, 4), 16);
        const req = buf.slice(4, 4 + n);
        buf = buf.slice(4 + n);
        asked.push(req);
        if (req.startsWith('host:transport:')) s.write('OKAY');
        else s.end(answer);
      }
    });
    s.on('error', () => {});
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, asked, port: srv.address().port })));
}

test('reverse() asks adb about one phone and returns its answer', async () => {
  const text = 'host-1 tcp:8000 tcp:8000\n';
  const { srv, asked, port } = await adbServer(`OKAY${text.length.toString(16).padStart(4, '0')}${text}`);
  assert.equal(await reverse('emulator-5620', 'list-forward', { port }), text);
  assert.deepEqual(asked, ['host:transport:emulator-5620', 'reverse:list-forward']);
  srv.close();
});

test('reverse() reports why adb refused', async () => {
  const why = 'cannot bind listener: Address already in use';
  const { srv, port } = await adbServer(`OKAYFAIL${why.length.toString(16).padStart(4, '0')}${why}`);
  await assert.rejects(reverse('emulator-5620', 'forward:norebind:tcp:1;tcp:1', { port }), /Address already in use/);
  srv.close();
});
