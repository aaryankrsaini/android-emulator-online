// All settings live here. Every value can be overridden with an environment variable.
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);
const DATA_DIR = path.resolve(process.env.HANDSET_DATA || path.join(ROOT, 'data'));
// This computer's own settings, without environment variables: data/settings.json, e.g. { "WARM_DEVICES": 0 }.
// Environment variables still win. (data/ is never committed.)
let local = {};
try {
  local = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'settings.json'), 'utf8')) || {};
} catch {}
const env = (key, fallback) => {
  const v = process.env[key] !== undefined && process.env[key] !== '' ? process.env[key] : local[key];
  return v === undefined || v === null || v === '' ? fallback : v;
};
// A setting that is not a number (a typo) uses its default: NaN would silently break every comparison made with it.
const num = (key, fallback) => {
  const n = Number(env(key, fallback));
  return Number.isFinite(n) ? n : fallback;
};
const bool = (key, fallback) => /^(1|true|yes|on)$/i.test(String(env(key, fallback)));

function findSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    path.join(os.homedir(), 'Library', 'Android', 'sdk'),
    path.join(os.homedir(), 'Android', 'Sdk'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(path.join(p, 'platform-tools', exe('adb')))) || null;
}

function findAapt2(sdk) {
  const dir = path.join(sdk, 'build-tools');
  if (!fs.existsSync(dir)) return null;
  const versions = fs
    .readdirSync(dir)
    .filter((v) => fs.existsSync(path.join(dir, v, exe('aapt2'))))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return versions.length ? path.join(dir, versions[0], exe('aapt2')) : null;
}

const SDK = env('ANDROID_SDK', findSdk());
if (!SDK && !process.env.HANDSET_ALLOW_NO_SDK) {
  console.error('Android SDK not found. Set ANDROID_HOME to your SDK folder.');
  process.exit(1);
}

const DATA = DATA_DIR;

// How phones draw their screen. `npm run setup` picks the fastest mode that works on this machine and
// saves it here, because a snapshot only loads with the same graphics mode it was saved with.
const EMULATOR_FILE = path.join(DATA, 'emulator.json');
let emulatorMode = { gpu: 'swiftshader_indirect', window: 'none', features: '' };
try {
  emulatorMode = { ...emulatorMode, ...JSON.parse(fs.readFileSync(EMULATOR_FILE, 'utf8')) };
} catch {}
if (process.env.EMULATOR_GPU) emulatorMode.gpu = process.env.EMULATOR_GPU;

// Kinds of phone visitors can choose between, each its own emulator profile, from data/emulator.json "phones",
// e.g. { "standard": "handset-3g3c", "light": "handset-atd" }. Without it there is one kind: the profile in "avd".
const PHONES = process.env.HANDSET_AVD
  ? { standard: process.env.HANDSET_AVD }
  : emulatorMode.phones && typeof emulatorMode.phones === 'object' && Object.keys(emulatorMode.phones).length
    ? emulatorMode.phones
    : { standard: emulatorMode.avd || 'handset-base' };
// Computers with less than 12 GB start with the Light phone (about 3 GB instead of 4), when there is one.
const SMALL_PC = os.totalmem() < 12 * 1024 ** 3;
const DEFAULT_KIND = env('DEFAULT_PHONE', SMALL_PC && PHONES.light ? 'light' : 'standard');
const DEFAULT_PHONE = PHONES[DEFAULT_KIND] ? DEFAULT_KIND : Object.keys(PHONES)[0];

// A low-end PC: 4 processor threads or fewer, or less than 10 GB of memory (an 8 GB laptop reports about 7.8 GB).
// There the phone, its video encoder, the browser decoding the video and the server all share very little, so these
// defaults change (each can still be set on its own, and LOW_END_PC=0 or 1 overrides the detection):
//   video: 720 px long edge (instead of 1024), 30 frames a second (instead of 60), 4 Mbit/s (instead of 8). The phone
//   encodes the video in software, so this is about a quarter of the pixels a second to encode and decode;
//   spares: only of the kind used last, with only the most recently used app installed in advance (installing an
//   80 MB app took 13-16 s of CPU even on a 6-core PC);
//   a phone whose tab is in the background is paused after 20 s instead of 60 s.
// Processor threads. os.cpus() is empty on some Linux and ARM systems; that is not a 1-thread PC.
const THREADS = (os.availableParallelism && os.availableParallelism()) || os.cpus().length || 4;
const LOW_END_AUTO = THREADS <= 4 || os.totalmem() < 10 * 1024 ** 3;
const LOW_END = env('LOW_END_PC', '') === '' ? LOW_END_AUTO : bool('LOW_END_PC', false);
const lowEnd = (normal, low) => (LOW_END ? low : normal);

// The video's long edge: the most the stream may use, and the least it is lowered to for a small window. The least
// never goes above the most: VIDEO_MAX_SIZE=480 used to be ignored (every stream stayed at 640), so lowering it on a
// slow PC did nothing.
const VIDEO_MAX = num('VIDEO_MAX_SIZE', lowEnd(1024, 720));
const VIDEO_MIN = Math.min(num('VIDEO_MIN_SIZE', lowEnd(640, 480)), VIDEO_MAX);
const phoneKind = (kind) => (PHONES[kind] ? kind : DEFAULT_PHONE);

function emulatorDisplayArgs(mode = emulatorMode) {
  return [
    ...(mode.window === 'hidden' ? ['-qt-hide-window'] : ['-no-window']),
    '-gpu', mode.gpu,
    ...(mode.features ? ['-feature', mode.features] : []),
  ];
}

module.exports = {
  ROOT,
  DATA,
  APPS_DIR: path.join(DATA, 'apps'),
  PUBLIC_DIR: path.join(ROOT, 'public'),

  // true on a low-end PC (see LOW_END_AUTO above): lighter defaults for video and spare phones.
  LOW_END,
  THREADS,

  PORT: num('PORT', 3000),
  // Only this PC can open it (127.0.0.1). It used to listen on every network the PC is on, so anyone on the same
  // Wi-Fi could open it and start phones here. Set HOST=0.0.0.0 to open it to your network on purpose.
  HOST: env('HOST', '127.0.0.1'),

  SDK,
  ADB: SDK ? path.join(SDK, 'platform-tools', exe('adb')) : null,
  EMULATOR: SDK ? path.join(SDK, 'emulator', exe('emulator')) : null,
  AAPT2: SDK ? env('AAPT2', findAapt2(SDK)) : null,

  // The "-secure" build is scrcpy-server 5.0.1 with one change (vendor/scrcpy-server-v5.0.1-secure.patch): running as
  // root, as it does on these phones, it captures through a secure display, so screens an app marks as secure (login,
  // PIN and OTP screens with FLAG_SECURE) show instead of black. If Android refuses, it captures as before.
  SCRCPY_SERVER: env('SCRCPY_SERVER', [path.join(ROOT, 'vendor', 'scrcpy-server-v5.0.1-secure'), path.join(ROOT, 'vendor', 'scrcpy-server-v5.0.1')].find((p) => fs.existsSync(p))),
  SCRCPY_VERSION: env('SCRCPY_VERSION', '5.0.1'),

  // The emulator profile and clean snapshot every session starts from (created by `npm run setup`).
  // The default kind's profile; spare phones are always of this kind.
  AVD: PHONES[DEFAULT_PHONE],
  PHONES,
  phoneKind,
  avdFor: (kind) => PHONES[phoneKind(kind)],
  SNAPSHOT: env('HANDSET_SNAPSHOT', 'handset_clean'),
  EMULATOR_FILE,
  emulatorMode,
  emulatorDisplayArgs,

  // How many phones may run at once. 0 = as many as this computer's memory allows: another phone starts only if its
  // memory fits while MEMORY_RESERVE_MB stays free for Windows and other programs.
  MAX_DEVICES: num('MAX_DEVICES', 0),
  // An eighth of the computer's memory, at most 2 GB: 2 GB on 16 GB or more, 1 GB on 8 GB.
  MEMORY_RESERVE_MB: num('MEMORY_RESERVE_MB', Math.min(2048, Math.round(os.totalmem() / 1024 ** 2 / 8))),
  // The emulator only accepts even console ports up to 5682, which caps the number of phone slots.
  MAX_SLOTS: Math.max(1, Math.floor((5682 - num('EMULATOR_BASE_PORT', 5620)) / 2) + 1),
  // Spare phones kept ready for the next visitor. With FREEZE_SPARE they are paused and their memory handed back
  // to Windows while they wait (measured: ~0% CPU, ~0 MB RAM in use), and wake in ~1.5 s when someone arrives.
  WARM_DEVICES: num('WARM_DEVICES', 1),
  FREEZE_SPARE: bool('FREEZE_SPARE', true),
  // Besides the WARM_DEVICES spares of the kind used last, one frozen spare of every other kind (Standard, Light),
  // so switching kinds is as fast as staying on one instead of starting a phone from scratch (38 s on a 6-core PC).
  SPARE_EVERY_KIND: bool('SPARE_EVERY_KIND', lowEnd(true, false)),
  // Spares get the most recently used apps installed before they are frozen, so opening one of those skips the
  // install (13-16 s for an 80 MB app on a busy 6-core PC). 0 = off.
  PREINSTALL_APPS: num('PREINSTALL_APPS', lowEnd(3, 1)),
  // While its tab is in the background, a phone keeps running and streaming this long, so switching back is
  // instant; then it is paused (0% CPU) until the visitor returns. A closed tab pauses it after 3 s.
  PAUSE_HIDDEN_SECONDS: num('PAUSE_HIDDEN_SECONDS', lowEnd(60, 20)),
  // Switch off apps visitors' apps don't need (YouTube, Gmail, Maps…) on every phone to cut background load.
  STRIP_EXTRAS: bool('STRIP_EXTRAS', true),
  // With 2+ phones busy, give each its own share of CPU cores so they don't interrupt each other.
  PIN_CORES: bool('PIN_CORES', true),
  // Uploaded apps draw through ANGLE inside the phone (OpenGL ES -> Vulkan) instead of the emulator's SwiftShader
  // OpenGL ES library, whose generated code crashed phones while apps drew (the emulator offers no other software
  // OpenGL ES renderer on Windows: -gpu swangle and lavapipe both fall back to it).
  GUEST_ANGLE: bool('GUEST_ANGLE', true),
  // Phones go online over mobile data instead of the emulator's Wi-Fi. Measured: the emulator's Wi-Fi drops ~10 s
  // after a frozen phone wakes (apps say "You're offline" for ~5 s) and does not come back; mobile data stays up.
  PHONE_WIFI: bool('PHONE_WIFI', false),
  BASE_PORT: num('EMULATOR_BASE_PORT', 5620),
  BOOT_TIMEOUT_MS: num('BOOT_TIMEOUT_SECONDS', 150) * 1000,

  // 0 = no time limit: a session lasts as long as the tab stays open.
  SESSION_MINUTES: num('SESSION_MINUTES', 0),
  // After the tab closes (or loses connection), keep the phone this long so a refresh or a dropped
  // connection picks up the same phone. Then it is shut down to free the memory.
  IDLE_SECONDS: num('IDLE_SECONDS', 120),
  // A Developer phone keeps running this long after its tab closes (someone may still be coding on it, or the browser
  // put its tab to sleep). 0 = until it is ended.
  DEV_IDLE_MINUTES: num('DEV_IDLE_MINUTES', 120),
  MAX_SESSIONS_PER_IP: num('MAX_SESSIONS_PER_IP', 2),
  // Behind a reverse proxy: visitors are told apart by the address it adds. Read like every setting (it was only read
  // from the environment, so data/settings.json could not set it).
  TRUST_PROXY: bool('TRUST_PROXY', false),
  MAX_UPLOAD_MB: num('MAX_UPLOAD_MB', 1024),

  // Video stream. Each browser asks for the size it actually displays; these are the bounds (long edge, px).
  // Measured on a 6-core i5 with software rendering, while scrolling: 720 -> 43 fps, 1024 -> 37 fps, 1600 -> 21 fps.
  MAX_SIZE: VIDEO_MAX,
  MIN_SIZE: VIDEO_MIN,
  VIDEO_BITRATE: num('VIDEO_BITRATE', lowEnd(8000000, 4000000)),
  MAX_FPS: num('VIDEO_MAX_FPS', lowEnd(60, 30)),

  // Grant every runtime permission at install. Off by default so permission prompts appear like on a real phone.
  GRANT_PERMISSIONS: bool('GRANT_PERMISSIONS', false),

  // Fill sign-in fields through the accessibility helper in vendor/appium-uia2 (instant), instead of typing.
  FAST_FILL: bool('FAST_FILL', true),

  // Anyone using Android Emulator Online on this PC (http://localhost) can manage every app's accounts, from any browser. Visitors
  // from other machines or through a tunnel still need the uploader's browser.
  LOCAL_ADMIN: bool('LOCAL_ADMIN', true),

  // Keep phones and sessions running across server restarts (people reconnect instead of losing their session).
  KEEP_PHONES_ON_RESTART: bool('KEEP_PHONES_ON_RESTART', true),

  // Ask GitHub now and then (while the home page is open on this PC) whether a newer version is out.
  CHECK_UPDATES: bool('CHECK_UPDATES', true),
};
