// A stand-in Android app for the sign-in engine: screens as plain data, drawn as the accessibility helper's XML,
// with the helper's calls (read the screen, fill a box, click) answered the way a phone does, after realistic
// delays. Used by signin.test.js and by scripts that time sign-ins. Not a test file itself.
const PKG = 'com.demo.app';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// app: { start: 'screenName', screens: { name: { nodes: [...], loading?: true } }, delays?: {...} }
// node: { kind: 'text' | 'edit' | 'button' | 'image', label, hint, password, id, cls, go: 'screen' | fn(app) }
// A box ('edit') may also have: custom (drawn by the app, not an Android text box, as in Flutter or Compose apps),
// format: 'phone' (the app groups the digits as they are typed: 98765 43210) and prefill (what it already holds, like
// the last account an app remembers).
const formats = { phone: (v) => { const d = v.replace(/\D/g, ''); return d.length > 5 ? `${d.slice(0, 5)} ${d.slice(5)}` : d; } };
function fakeApp(spec) {
  const d = { read: 150, fill: 250, click: 120, nav: 350, server: 900, ...(spec.delays || {}) };
  const app = { screen: spec.start, values: {}, focused: null, reads: 0, fills: 0, clicks: 0, log: [], spec, timers: [] };
  const nodesOf = (name) => (spec.screens[name] || { nodes: [] }).nodes;
  const prefill = (name) => nodesOf(name).forEach((n, i) => n.prefill && app.values[`${name}:${i}`] === undefined && (app.values[`${name}:${i}`] = n.prefill));
  prefill(spec.start);
  const nodeOfKey = (key) => { const [scr, i] = key.split(':'); return nodesOf(scr)[Number(i)]; };
  const put = (key, v) => { const n = nodeOfKey(key); app.values[key] = n && n.format ? formats[n.format](v) : v; };
  const layout = () => {
    let y = 200;
    return nodesOf(app.screen).map((n, i) => {
      const h = n.kind === 'edit' ? 140 : n.kind === 'button' ? 130 : 90;
      const b = n.bounds || [60, y, 1020, y + h];
      y += h + 30;
      return { ...n, i, b, key: `${app.screen}:${i}` };
    });
  };
  const xml = () => {
    const rows = layout().map((n) => {
      const cls = n.cls || (n.kind === 'edit' ? (n.custom ? 'android.view.View' : 'android.widget.EditText') : n.kind === 'button' ? 'android.widget.Button' : n.kind === 'image' ? 'android.widget.ImageView' : 'android.widget.TextView');
      const value = n.kind === 'edit' ? app.values[n.key] || '' : '';
      const shown = n.kind === 'edit' ? (n.password ? '•'.repeat(value.length) : value) : n.label || '';
      const showingHint = n.kind === 'edit' && !value && n.hint;
      if (n.custom) return `<node class="${cls}" package="${PKG}" resource-id="${esc(n.id || `${PKG}:id/input_${n.i}`)}" text="${esc(value ? shown : n.placeholder === false ? '' : n.hint)}" hint="" content-desc="" clickable="true" focusable="false" focused="false" password="false" enabled="true" scrollable="false" bounds="[${n.b[0]},${n.b[1]}][${n.b[2]},${n.b[3]}]" />`;
      return `<node class="${cls}" package="${PKG}" resource-id="${esc(n.id || '')}" text="${esc(showingHint ? n.hint : shown)}" hint="${esc(n.hint || '')}" showing-hint="${showingHint ? 'true' : 'false'}" content-desc="${esc(n.desc || '')}" clickable="${n.kind === 'button' || n.kind === 'edit' || n.clickable ? 'true' : 'false'}" focusable="${n.kind === 'edit' ? 'true' : 'false'}" focused="${app.focused === n.key ? 'true' : 'false'}" password="${n.password ? 'true' : 'false'}" enabled="true" scrollable="false" bounds="[${n.b[0]},${n.b[1]}][${n.b[2]},${n.b[3]}]" />`;
    });
    return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0" width="1080" height="2400">${rows.join('')}</hierarchy>`;
  };
  // The engine's node -> the app's node: a box by its order among boxes, anything else by where it is.
  const find = (node) => {
    const all = layout();
    if (node.ei && node.editable && !node.customInput) return all.filter((n) => n.kind === 'edit' && !n.custom)[node.ei - 1] || null;
    const bounds = node.bounds && node.bounds.match(/\d+/g).map(Number);
    return all.find((n) => bounds && n.b.every((v, i) => v === bounds[i])) || all.find((n) => n.label && n.label === node.label) || null;
  };
  const go = (to, after = d.nav) => {
    const t = setTimeout(() => {
      if (typeof to === 'function') to = to(app);
      if (!to) return;
      app.log.push(`screen ${to}`);
      app.screen = to;
      app.focused = null;
      prefill(to);
      const next = spec.screens[to];
      if (next && next.then) go(next.then, next.after || d.nav);
    }, after);
    app.timers.push(t);
  };
  const click = async (node) => {
    await sleep(d.click);
    app.clicks++;
    const n = find(node);
    if (!n) throw new Error('element not found');
    app.log.push(`click ${n.label || n.hint}`);
    if (n.kind === 'edit') app.focused = n.key;
    if (n.go) go(n.go, n.server ? d.server : d.nav);
  };
  const io = {
    a11y: {
      ready: true,
      source: async () => {
        await sleep(d.read);
        app.reads++;
        return xml();
      },
    },
    setText: async (node, text) => {
      await sleep(d.fill);
      const n = find(node);
      if (!n || n.kind !== 'edit' || n.custom) throw new Error('field not found');
      app.fills++;
      app.focused = n.key;
      put(n.key, text);
      app.log.push(`fill ${n.hint || n.label}`);
      // The helper reads the box back and fails when it holds something else (an app that groups digits, say).
      if (!n.password && !require('../server/autologin').sameValue(app.values[n.key], text)) throw new Error('the field did not take the value');
    },
    click,
    focus: click,
    fieldState: async (node) => {
      await sleep(40);
      const n = find(node);
      if (!n) throw new Error('field not found');
      return { focused: app.focused === n.key, text: app.values[n.key] || '' };
    },
    tap: (node) => click(node),
    text: async (v) => {
      if (app.focused) put(app.focused, (app.values[app.focused] || '') + v);
      app.log.push(`type ${v}`);
    },
    // Delete keys, at the end of the box (the engine moves there first).
    del: async (count = 1) => {
      if (app.focused) put(app.focused, (app.values[app.focused] || '').slice(0, Math.max(0, (app.values[app.focused] || '').length - count)));
    },
    clear: async () => {},
    key: async (code) => {
      app.log.push(`key ${code}`);
    },
    swipe: async () => {},
    hideKeyboard: async () => {},
    settle: async (min = 250) => sleep(min),
  };
  // The person: types into a box and presses a button, as someone at the phone would.
  app.person = { fill: (hint, v) => { const n = layout().find((x) => x.hint === hint); if (n) app.values[n.key] = v; }, press: (label) => { const n = layout().find((x) => x.label === label); if (n && n.go) go(n.go, n.server ? d.server : d.nav); } };
  app.io = io;
  if (spec.screens[spec.start] && spec.screens[spec.start].then) go(spec.screens[spec.start].then, spec.screens[spec.start].after || d.nav);
  app.value = (screen, hint) => { const i = nodesOf(screen).findIndex((n) => n.hint === hint); return app.values[`${screen}:${i}`]; };
  app.stop = () => app.timers.forEach(clearTimeout);
  return app;
}

// What a sign-in screen says, for the apps below.
const T = (label, extra = {}) => ({ kind: 'text', label, ...extra });
const E = (hint, extra = {}) => ({ kind: 'edit', hint, ...extra });
const B = (label, go, extra = {}) => ({ kind: 'button', label, go, ...extra });
const HOME = { nodes: [T('Home'), T('Your projects'), T('Recent activity'), T('Settings'), B('New project', null)] };
const passwordOk = (app, screen = 'login') => (app.value(screen, 'Password') === 'secret1' ? 'home' : 'loginError');

const APPS = {
  simple: () => ({ start: 'login', screens: {
    login: { nodes: [T('Welcome back'), E('Email'), E('Password', { password: true }), B('Log in', (a) => passwordOk(a), { server: true }), T('Forgot password?')] },
    loginError: { nodes: [T('Welcome back'), E('Email'), E('Password', { password: true }), T('Invalid email or password'), B('Log in', null)] },
    home: HOME } }),
  twoStep: () => ({ start: 'email', screens: {
    email: { nodes: [T('Sign in'), E('Email address'), B('Next', 'password', { server: true })] },
    password: { nodes: [T('Enter your password'), E('Password', { password: true }), B('Sign in', (a) => (a.value('password', 'Password') === 'secret1' ? 'home' : null), { server: true }), T('Forgot password?')] },
    home: HOME } }),
  welcome: () => ({ start: 'splash', screens: {
    splash: { nodes: [{ kind: 'image', label: '' }], then: 'welcome', after: 900 },
    welcome: { nodes: [T('Plan your week with ease'), B('Get started', 'signup'), B('I already have an account', 'login')] },
    signup: { nodes: [T('Create your account'), E('Name'), E('Email'), E('Password', { password: true }), E('Confirm password', { password: true }), B('Sign up', null)] },
    login: { nodes: [T('Log in'), E('Email'), E('Password', { password: true }), B('Log in', (a) => passwordOk(a), { server: true })] },
    home: HOME } }),
  spinner: () => ({ start: 'login', delays: { server: 300 }, screens: {
    login: { nodes: [T('Login'), E('Username'), E('Password', { password: true }), B('Login', 'loading', { server: true })] },
    loading: { nodes: [{ kind: 'image', label: '' }], then: 'home', after: 2000 },
    home: HOME } }),
  wrongPassword: () => APPS.simple(),
  errorDialog: () => ({ start: 'login', screens: {
    login: { nodes: [T('Sign in'), E('Email'), E('Password', { password: true }), B('Sign in', 'dialog', { server: true })] },
    dialog: { nodes: [T('Login failed', { id: 'android:id/alertTitle' }), T('Invalid email or password. Please try again.', { id: 'android:id/message' }), B('OK', 'login')] },
    home: HOME } }),
  otp: () => ({ start: 'login', screens: {
    login: { nodes: [T('Sign in'), E('Email'), E('Password', { password: true }), B('Sign in', 'code', { server: true })] },
    code: { nodes: [T('Enter the 6-digit code sent to your phone'), E('Code'), B('Verify', (a) => (a.value('code', 'Code') === '123456' ? 'home' : null), { server: true })] },
    home: HOME } }),
  captcha: () => ({ start: 'login', screens: {
    login: { nodes: [T('Member login'), E('Email'), E('Password', { password: true }), { kind: 'image', label: '', desc: 'CAPTCHA image' }, E('Enter the characters shown'), B('Login', (a) => (a.value('login', 'Enter the characters shown') === 'x7k2p' && a.value('login', 'Password') === 'secret1' ? 'home' : null), { server: true })] },
    home: HOME } }),
  orgCode: () => ({ start: 'login', screens: {
    login: { nodes: [T('Sign in to your workspace'), E('Organisation code'), E('Username'), E('Password', { password: true }), B('Sign in', (a) => passwordOk(a), { server: true })] },
    loginError: { nodes: [T('Sign in to your workspace'), T('Invalid details'), B('Sign in', null)] },
    home: HOME } }),
  spinnerWrong: () => ({ start: 'login', delays: { server: 300 }, screens: {
    login: { nodes: [T('Login'), E('Username'), E('Password', { password: true }), B('Login', 'loading', { server: true })] },
    loading: { nodes: [{ kind: 'image', label: '' }], then: 'loginError', after: 2000 },
    loginError: { nodes: [T('Login'), T('Incorrect username or password'), E('Username'), E('Password', { password: true }), B('Login', null)] },
    home: HOME } }),
  socialFirst: () => ({ start: 'choose', screens: {
    choose: { nodes: [T('Welcome to Demo'), B('Continue with Google', 'google'), B('Continue with Facebook', 'google'), B('Continue with email', 'login')] },
    google: { nodes: [T('Choose an account'), T('to continue to Demo'), B('Use another account', null)] },
    login: { nodes: [T('Log in with email'), E('Email'), E('Password', { password: true }), B('Log in', (a) => passwordOk(a), { server: true })] },
    home: HOME } }),
  onboarding: () => ({ start: 'page1', screens: {
    page1: { nodes: [T('Track every task'), T('Stay on top of your work, wherever you are.'), B('Skip', 'login'), B('Next', 'page2')] },
    page2: { nodes: [T('Work together'), T('Share projects with your team.'), B('Skip', 'login'), B('Next', 'page3')] },
    page3: { nodes: [T('Get reminders'), T('Never miss a deadline.'), B('Get started', 'login')] },
    login: { nodes: [T('Sign in'), E('Email'), E('Password', { password: true }), B('Sign in', (a) => passwordOk(a), { server: true })] },
    home: HOME } }),
  updateDialog: () => ({ start: 'update', screens: {
    update: { nodes: [T('Update available', { id: 'android:id/alertTitle' }), T('A new version of Demo is available. Update now for the latest features.', { id: 'android:id/message' }), B('Update', 'store'), B('Later', 'login')] },
    store: { nodes: [T('Google Play'), T('Demo'), B('Install', null)] },
    login: { nodes: [T('Log in'), E('Email'), E('Password', { password: true }), B('Log in', (a) => passwordOk(a), { server: true })] },
    home: HOME } }),
  consent: () => ({ start: 'consent', screens: {
    consent: { nodes: [T('We value your privacy'), T('We use cookies to improve your experience.'), B('Manage options', null), B('Accept all', 'login')] },
    login: { nodes: [T('Log in'), E('Email'), E('Password', { password: true }), B('Log in', (a) => passwordOk(a), { server: true })] },
    home: HOME } }),
  permission: () => ({ start: 'perm', screens: {
    perm: { nodes: [T('Allow Demo to send you notifications?', { id: 'com.android.permissioncontroller:id/permission_message' }), B('Allow', 'login', { id: 'com.android.permissioncontroller:id/permission_allow_button' }), B("Don't allow", 'login', { id: 'com.android.permissioncontroller:id/permission_deny_button' })] },
    login: { nodes: [T('Log in'), E('Email'), E('Password', { password: true }), B('Log in', (a) => passwordOk(a), { server: true })] },
    home: HOME } }),
  // Sign-in screens from account switching: the app may remember the last account, group a phone number's digits,
  // or draw its own boxes. Each signs in only with exactly `user` and secret1.
  phone: () => userApp(E('Phone number', { format: 'phone' }), '9876543210'),
  remembered: () => userApp(E('Email', { prefill: 'old.user@example.com' }), 'aryan@example.com'),
  customUser: () => userApp(E('Username', { custom: true }), 'aryan@example.com'),
  customRemembered: () => userApp(E('Username', { custom: true, prefill: 'old.user@example.com' }), 'aryan@example.com'),
  customPhone: () => userApp(E('Mobile number', { custom: true, format: 'phone' }), '9876543210'),
  customPhoneBare: () => userApp(E('Mobile number', { custom: true, format: 'phone', placeholder: false }), '9876543210'),
};
function userApp(box, user) {
  const ok = (a) => ((a.value('login', box.hint) || '').replace(/\s/g, '') === user && a.value('login', 'Password') === 'secret1' ? 'home' : 'loginError');
  return { start: 'login', user, screens: {
    login: { nodes: [T('Log in to Demo'), box, E('Password', { password: true }), B('Log in', ok, { server: true }), T('Forgot password?')] },
    loginError: { nodes: [T('Log in to Demo'), T('Incorrect details'), B('Try again', 'login')] },
    home: HOME } };
}

module.exports = { fakeApp, APPS, PKG, sleep };
