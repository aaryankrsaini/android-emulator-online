// "localhost" on a Developer phone: this PC's development servers, mirrored into the phone with adb reverse. An app
// there reaches http://localhost:8000 as if it ran on this PC, with nothing to set up. Servers that start or stop
// later follow within a few seconds.
const net = require('net');
const cfg = require('./config');
const adb = require('./adb');
const { run, log, freePort, FORWARD_PORTS } = require('./util');

// What an app on a phone must never reach: adb (it controls every phone, and real ones on USB), this website (it would
// count the app as the PC's owner), the phones' own control ports, the emulator's radio service, the screen helpers'
// and video's forwarded ports, and temporary ports. pool.isolate blocks the same list on every phone.
const privateRanges = (sitePort = cfg.PORT) => [[5037, 5037], [sitePort, sitePort], [5554, 5683], [6402, 6402], FORWARD_PORTS, [49152, 65535]];
// Services of Windows itself (and OneDrive, 42050): nothing a developer started.
const SYSTEM = new Set([5040, 5357, 5358, 5985, 5986, 7680, 42050, 47001]);

function mirrorable(port, sitePort = cfg.PORT) {
  if (port < 1024) return port === 80 || port === 443;
  return !SYSTEM.has(port) && !privateRanges(sitePort).some(([lo, hi]) => port >= lo && port <= hi);
}

// The servers on this PC that answer on localhost, from Windows/macOS netstat or Linux ss. Listening lines are told by
// their empty other end: the word for it is translated on a Windows in another language. `v4: false` = only on ::1.
const LINES = [
  /^\s*TCP\s+(\S+):(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s/i, // Windows: TCP  127.0.0.1:8000  0.0.0.0:0  LISTENING
  /^LISTEN\s+\d+\s+\d+\s+(\S+):(\d+)\s/, // Linux: LISTEN 0 511 127.0.0.1:8000 0.0.0.0:*
  /^tcp\d+\s+\d+\s+\d+\s+(\S+)\.(\d+)\s+\*\.\*\s+LISTEN/, // macOS: tcp4 0 0 127.0.0.1.8000 *.* LISTEN
];
function parseListeners(text) {
  const found = new Map(); // port -> answers on 127.0.0.1
  for (const line of String(text).split(/\r?\n/)) {
    const m = LINES.map((re) => re.exec(line)).find(Boolean);
    if (!m) continue;
    const host = m[1].replace(/^\[|\]$/g, '');
    const v4 = ['0.0.0.0', '127.0.0.1'].includes(host) || (host === '*' && !line.startsWith('tcp6'));
    if (!v4 && !['::', '::1', '*'].includes(host)) continue; // only on the network, not on localhost
    found.set(+m[2], v4 || Boolean(found.get(+m[2])));
  }
  return [...found].map(([port, v4]) => ({ port, v4 })).sort((a, b) => a.port - b.port);
}

function listListeners() {
  const [file, args] = process.platform === 'win32' ? ['netstat', ['-an']]
    : process.platform === 'darwin' ? ['netstat', ['-an', '-p', 'tcp']] : ['ss', ['-ltnH']];
  return run(file, args, { timeout: 10000 }).then((r) => r.stdout);
}

const isRelay = (port) => port >= FORWARD_PORTS[0] && port <= FORWARD_PORTS[1];

class PortMirror {
  constructor({ sitePort = cfg.PORT, list = listListeners, reverse = adb.reverse, every = 3000, allow = (port) => mirrorable(port, sitePort) } = {}) {
    Object.assign(this, { list, reverse, every, allow });
    this.phones = new Map(); // serial -> { onChange, ours: ports mirrored by us, refused, shown }
    this.relays = new Map(); // port -> { server, port }: for servers that only listen on ::1
  }

  watch(serial, onChange) {
    this.phones.set(serial, { onChange, ours: new Set(), refused: new Set(), shown: null });
    if (this.every) this.loop();
  }

  unwatch(serial) {
    this.phones.delete(serial);
    if (!this.phones.size) this.stop();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    this.phones.clear();
    for (const { server } of this.relays.values()) server.close();
    this.relays.clear();
  }

  loop() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.ticking) return; // the look under way starts the next one
    this.ticking = this.tick()
      .catch((e) => log('ports', `could not read this PC's servers: ${e.message}`))
      .finally(() => {
        this.ticking = null;
        if (!this.phones.size) return;
        this.timer = setTimeout(() => this.loop(), this.every);
        this.timer.unref();
      });
  }

  async tick() {
    const listening = parseListeners(await this.list()).filter((l) => this.allow(l.port));
    if (!this.phones.size) return; // the last Developer phone closed while this looked: make no relays for nobody
    for (const [port, relay] of this.relays) {
      if (listening.some((l) => l.port === port && !l.v4)) continue;
      relay.server.close();
      this.relays.delete(port);
    }
    const want = new Map(); // port on the phone -> port on this PC
    for (const { port, v4 } of listening) want.set(port, v4 ? port : await this.relay(port));
    // Each phone by itself: one that does not answer (starting, closing) is looked at again next time.
    await Promise.all([...this.phones].map(([serial, phone]) => this.sync(serial, phone, want).catch(() => {})));
  }

  // Compared with what adb really has every time, not with what was asked before: adb forgets every mapping when it
  // restarts (another adb version on this PC does that). Mappings the developer made are left as they are.
  async sync(serial, phone, want) {
    const have = new Map([...String(await this.reverse(serial, 'list-forward')).matchAll(/ tcp:(\d+) tcp:(\d+)/g)].map((m) => [+m[1], +m[2]]));
    // Ours: made in this run, or pointing at a relay (an earlier run's relays ended with it).
    const ours = (port) => phone.ours.has(port) || isRelay(have.get(port));
    for (const port of have.keys()) {
      if (!ours(port) || have.get(port) === want.get(port)) continue;
      await this.reverse(serial, `killforward:tcp:${port}`);
      have.delete(port);
    }
    phone.ours = new Set([...phone.ours].filter((port) => have.has(port)));
    for (const port of [...phone.refused]) if (!want.has(port)) phone.refused.delete(port);
    for (const [port, target] of want) {
      if (have.has(port) || phone.refused.has(port)) continue;
      try {
        await this.reverse(serial, `forward:norebind:tcp:${port};tcp:${target}`);
        phone.ours.add(port);
      } catch (e) {
        // Only a real refusal (an app on the phone uses this port itself) is remembered. adb not answering in time
        // used to count too, and the port was then never offered again while the PC's server kept running.
        if (!e.refused) continue;
        phone.refused.add(port);
        log('ports', `${serial}: localhost:${port} is not available there (${e.message})`);
      }
    }
    if (this.phones.get(serial) !== phone) return;
    const ports = [...want.keys()].filter((port) => !phone.refused.has(port));
    if (String(ports) === String(phone.shown)) return;
    phone.shown = ports;
    phone.onChange(ports);
  }

  // adb connects to 127.0.0.1 only. A server that listens just on ::1 (Vite and other Node servers on Windows) gets a
  // small relay in between, on a port phones are blocked from reaching any other way.
  async relay(port) {
    if (this.relays.has(port)) return this.relays.get(port).port;
    const server = net.createServer((from) => {
      const to = net.connect(port, '::1');
      from.pipe(to).pipe(from);
      from.on('error', () => to.destroy());
      to.on('error', () => from.destroy());
    });
    const at = await freePort();
    await new Promise((resolve, reject) => server.once('error', reject).listen(at, '127.0.0.1', resolve));
    server.on('error', () => {});
    if (!this.phones.size || this.relays.has(port)) {
      server.close(); // stopped, or another look made one, while this one was starting
      return this.relays.has(port) ? this.relays.get(port).port : at;
    }
    server.unref();
    this.relays.set(port, { server, port: at });
    return at;
  }
}

module.exports = { PortMirror, parseListeners, mirrorable, privateRanges };
