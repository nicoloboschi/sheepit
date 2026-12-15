const { app, BrowserWindow, WebContentsView, dialog, ipcMain, nativeImage, shell } = require('electron');
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');

const isDev = process.env.SHEEPIT_DESKTOP_DEV === '1';
const rootDir = path.resolve(__dirname, '..');

// Packaged, the bundle is Sheepit and carries icon.icns. In dev the binary is
// node_modules/.../Electron.app, so macOS reads *its* name and icon — the
// window you use all day says Electron. Naming the app and setting the dock
// icon fixes what a running process can fix; the bundle itself is Electron's,
// so the menu bar may still say so in dev.
app.setName('Sheepit');
// Every page sees plain Chrome, like the streamed browser does: Google refuses
// to sign in to a browser that names itself Electron. App-wide, because a
// sign-in popup does not inherit a session's agent.
app.userAgentFallback = app.userAgentFallback.replace(/ (Electron|sheepit)\/\S+/gi, '');
const backendPort = Number(process.env.SHEEPIT_DESKTOP_PORT ?? 4445);
const vitePort = Number(process.env.SHEEPIT_VITE_PORT ?? 4444);

/** @type {import('child_process').ChildProcess[]} */
const ownedProcesses = [];
let mainWindow = null;

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(250, () => done(false));
  });
}

async function waitForPort(port, label) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await canConnect(port)) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`${label} did not start on port ${port}`);
}

function start(command, args, env) {
  const child = spawn(command, args, {
    // Packaged, rootDir is inside app.asar — a file, not a directory — and a
    // spawn with it as cwd never starts, so the app sat on "failed to start".
    cwd: isDev ? rootDir : app.getPath('home'),
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  ownedProcesses.push(child);
  return child;
}

async function ensureBackend() {
  if (await canConnect(backendPort)) return;

  if (isDev) {
    const node = process.env.SHEEPIT_NODE_BINARY || process.env.npm_node_execpath || 'node';
    start(node, [
      path.join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      'watch', '--clear-screen=false', '--ignore', 'ui/**', '--ignore', 'bench/**',
      '--ignore', '*.md', '--ignore', 'branding-preview.html',
      'src/index.ts', '--port', String(backendPort), '--log-level', 'debug',
    ], { NODE_ENV: 'development', SHEEPIT_HOST: '127.0.0.1' });
  } else {
    start(process.execPath, [path.join(app.getAppPath(), 'dist', 'index.js'),
      '--host', '127.0.0.1', '--port', String(backendPort)], {
      ELECTRON_RUN_AS_NODE: '1',
      NODE_ENV: 'production',
      SHEEPIT_HOST: '127.0.0.1',
    });
  }
  await waitForPort(backendPort, 'Sheepit backend');
}

async function ensureVite() {
  if (await canConnect(vitePort)) return;
  const node = process.env.SHEEPIT_NODE_BINARY || process.env.npm_node_execpath || 'node';
  start(node, [path.join(rootDir, 'ui', 'node_modules', 'vite', 'bin', 'vite.js'),
    '--host', '127.0.0.1', '--port', String(vitePort)], { NODE_ENV: 'development' });
  await waitForPort(vitePort, 'Vite');
}

async function createWindow() {
  // The sheep on its pasture plate — the same icon the PWA and the packaged
  // app use. Dev only: packaged, the bundle's own icon is already right.
  if (isDev && app.dock) {
    const icon = nativeImage.createFromPath(path.join(rootDir, 'ui', 'public', 'icon-512.png'));
    if (!icon.isEmpty()) app.dock.setIcon(icon);
  }
  await ensureBackend();
  if (isDev) await ensureVite();

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0c0c0c',
    titleBarStyle: 'hiddenInset',
    // Centred on the sidebar header; preload.cjs pads the header to clear them.
    trafficLightPosition: { x: 16, y: 18 },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  // **Nothing in the UI may open a window of this app.** Electron's default for
  // `window.open` and `target="_blank"` is a bare BrowserWindow — a second
  // frame with no address bar, no tabs, and none of the user's logins — and
  // that default, not the buttons, is what made "open in your own browser"
  // produce another Electron window.
  //
  // Handling it here rather than only at the call sites is the point: the UI is
  // shared with the browser build, where `_blank` is exactly right, so a call
  // site will eventually be written (or hot-reloaded, as this one was) without
  // the helper. This makes the shell answer for the rule instead of trusting
  // every caller to remember it.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: 'deny' };
  });
  await mainWindow.loadURL(isDev
    ? `http://127.0.0.1:${vitePort}`
    : `http://127.0.0.1:${backendPort}`);
}

// ── Main-process health ──────────────────────────────────────────────────────
// Window events, native view placement and every IPC message are handled on
// this process's event loop, so a stall here is input lag the renderer cannot
// see or measure — it is not the one that is blocked. The renderer's own
// numbers live in ui/src/perf.ts; this is the half of the picture only the main
// process has, and it is reported into the same place via `main:lag`.
const LAG_TICK_MS = 250;
const LAG_REPORT_MS = 50;
const mainLag = { ticks: 0, stalls: 0, worstMs: 0, totalExcessMs: 0, ipc: {} };

function watchMainLag() {
  let expected = Date.now() + LAG_TICK_MS;
  setInterval(() => {
    const drift = Date.now() - expected;
    expected = Date.now() + LAG_TICK_MS;
    mainLag.ticks++;
    if (drift > LAG_REPORT_MS) {
      mainLag.stalls++;
      mainLag.totalExcessMs += drift;
      if (drift > mainLag.worstMs) mainLag.worstMs = drift;
    }
  }, LAG_TICK_MS).unref?.();
}

/** Time an IPC handler, so a slow native call is named rather than guessed at. */
function timedIpc(channel, handler) {
  ipcMain.on(channel, (...args) => {
    const t0 = Date.now();
    try { handler(...args); } finally {
      const dt = Date.now() - t0;
      const s = mainLag.ipc[channel] || (mainLag.ipc[channel] = { n: 0, totalMs: 0, maxMs: 0 });
      s.n++; s.totalMs += dt; if (dt > s.maxMs) s.maxMs = dt;
    }
  });
}

// The renderer asks for this once per perf window and folds it into its own
// snapshot, so there is still exactly one place to read.
ipcMain.handle('perf:main', () => {
  const out = JSON.parse(JSON.stringify(mainLag));
  // What the shell is holding, beside how it is coping: native browser views
  // against the renderer processes that back them. A view the UI forgot to
  // close is a ~90MB renderer nobody can see, so the two numbers drifting
  // apart from the UI's own `browserPanes` is what a leak here looks like.
  out.views = views.size;
  out.memMb = {};
  for (const m of app.getAppMetrics()) {
    const k = m.type === 'Tab' ? 'renderer' : m.type.toLowerCase();
    out.memMb[k] = (out.memMb[k] || 0) + Math.round((m.memory?.workingSetSize || 0) / 1024);
  }
  mainLag.ticks = mainLag.stalls = mainLag.worstMs = mainLag.totalExcessMs = 0;
  mainLag.ipc = {};
  return out;
});

// ── Native browser views ─────────────────────────────────────────────────────
// A pane's browser, as a real Chromium view laid over the pane's box — not the
// headless browser streamed as frames. It is in a window you are looking at, so
// it gets the priority, input, IME and clipboard of any browser tab. The UI
// owns the placement (it knows where the pane is); this side only obeys.

/** @type {Map<string, { view: import('electron').WebContentsView, win: BrowserWindow, owner: import('electron').WebContents }>} */
const views = new Map();
const watchedOwners = new WeakSet();
const watchedDownloadSessions = new WeakSet();
let nextDownloadId = 1;
/** ⌘-chords that belong to sheepit even while a page has focus (App.tsx). */
const APP_SHORTCUTS = new Set(['j', 'k', 'n', 'ArrowUp', 'ArrowDown']);

/** What the pane draws from: the page's state plus a pending basic-auth ask. */
function browserState(entry) {
  const { view, error, auth } = entry;
  const wc = view.webContents;
  return {
    url: wc.getURL(),
    title: wc.getTitle(),
    loading: wc.isLoading(),
    canGoBack: wc.navigationHistory.canGoBack(),
    canGoForward: wc.navigationHistory.canGoForward(),
    error: error ?? null,
    auth: auth ?? null,
    audible: wc.isCurrentlyAudible(),
  };
}

function closeView(id) {
  const entry = views.get(id);
  if (!entry) return;
  entry.authCallback?.();
  views.delete(id);
  if (!entry.win.isDestroyed()) entry.win.contentView.removeChildView(entry.view);
  if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
}

/** A UI reload (HMR's full reload, ⌘R) never runs React's unmount, so the views
 *  that UI placed are closed here instead, or they would float over the new page. */
function watchOwner(owner) {
  if (watchedOwners.has(owner)) return;
  watchedOwners.add(owner);
  const closeAll = () => { for (const [id, e] of views) if (e.owner === owner) closeView(id); };
  owner.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) closeAll();
  });
  owner.on('destroyed', closeAll);
}

const viewOf = id => views.get(id)?.view;

function downloadData(downloadId, startedAt, item, state) {
  const total = item.getTotalBytes?.() ?? 0;
  const received = item.getReceivedBytes?.() ?? 0;
  const pathName = item.getSavePath?.() || path.join(app.getPath('downloads'), item.getFilename?.() || 'download');
  return {
    id: downloadId,
    name: item.getFilename?.() || path.basename(pathName) || 'download',
    url: item.getURL?.() || '',
    path: pathName,
    state,
    receivedBytes: received,
    totalBytes: total,
    startedAt,
    endedAt: state === 'inProgress' ? undefined : Date.now(),
  };
}

function ensureDownloadWatcher(ses) {
  if (watchedDownloadSessions.has(ses)) return;
  watchedDownloadSessions.add(ses);
  ses.on('will-download', (_event, item, wc) => {
    const entry = [...views.entries()].find(([, e]) => e.view.webContents === wc);
    if (!entry) return;
    const [viewId, viewEntry] = entry;
    const downloadId = `download-${nextDownloadId++}`;
    const startedAt = Date.now();
    const send = state => {
      if (!viewEntry.owner.isDestroyed() && views.has(viewId)) {
        viewEntry.owner.send('browser:download', viewId, downloadData(downloadId, startedAt, item, state));
      }
    };
    send('inProgress');
    item.on('updated', (_e, state) => send(state === 'interrupted' ? 'canceled' : 'inProgress'));
    item.once('done', (_e, state) => send(state === 'completed' ? 'completed' : 'canceled'));
  });
}

ipcMain.on('browser:open', (event, id, url) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || views.has(id)) return;
  const view = new WebContentsView({
    // Its own persistent profile: logins survive restarts, and never mix with
    // the UI's own origin.
    webPreferences: { partition: 'persist:sheepit-browser', sandbox: true, contextIsolation: true },
  });
  ensureDownloadWatcher(view.webContents.session);
  view.setVisible(false); // until the UI says where the pane is
  win.contentView.addChildView(view);
  views.set(id, { view, win, owner: event.sender });
  watchOwner(event.sender);

  const push = () => {
    if (!event.sender.isDestroyed() && views.has(id)) {
      event.sender.send('browser:state', id, browserState(views.get(id)));
    }
  };
  for (const name of ['did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading', 'page-title-updated', 'audio-state-changed']) {
    view.webContents.on(name, () => {
      // A new navigation clears the last failure: whatever happens now is the
      // page's answer, not the previous one's.
      if (name === 'did-start-loading' || name === 'did-navigate') {
        const entry = views.get(id);
        if (entry) entry.error = null;
      }
      push();
    });
  }
  // **A page that redirects forever is stopped.** Chromium caps HTTP
  // redirects (ERR_TOO_MANY_REDIRECTS) but not a page that sends itself on
  // with script or a meta refresh — and each of those loads pulls macOS focus
  // into the view, so the whole app stopped taking keys while that pane was
  // shown. Past LOOP_LOADS page loads in LOOP_MS it goes blank with a reason.
  // An OAuth bounce is ~5 loads; nothing real is 12 in 8s.
  const LOOP_LOADS = 12, LOOP_MS = 8000;
  let loads = [];
  view.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument || details.url === 'about:blank') return;
    const now = Date.now();
    loads = loads.filter(t => now - t < LOOP_MS);
    loads.push(now);
    if (loads.length <= LOOP_LOADS) return;
    loads = [];
    const wc = view.webContents;
    wc.stop();
    wc.loadURL('about:blank').catch(() => {}).finally(() => {
      const entry = views.get(id);
      if (entry) entry.error = `Stopped: the page kept reloading itself (more than ${LOOP_LOADS} loads in ${LOOP_MS / 1000}s). Last: ${details.url}`;
      push();
    });
  });
  // A load that failed. Electron leaves the view blank for most of these — no
  // Chromium error page — so the pane has to say what happened itself.
  view.webContents.on('did-fail-load', (_e, errorCode, errorDescription, _url, isMainFrame) => {
    // -3 is ERR_ABORTED: a navigation replaced by the next one, which is what
    // clicking a second link during a load looks like. Not a failure.
    if (!isMainFrame || errorCode === -3) return;
    const entry = views.get(id);
    if (entry) entry.error = errorDescription || `Load failed (${errorCode})`;
    push();
  });
  // A target=_blank link stays in the pane rather than opening a bare window.
  // A real popup (`window.open` with features: "Continue with Google" and
  // every other OAuth flow) opens as one: it hands its result back through
  // `window.opener`, so loading it in the pane dead-ends the sign-in.
  view.webContents.setWindowOpenHandler(({ url: next, disposition }) => {
    if (disposition === 'new-window' && /^https?:/i.test(next)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520, height: 680, parent: win, autoHideMenuBar: true,
          webPreferences: { partition: 'persist:sheepit-browser', sandbox: true, contextIsolation: true },
        },
      };
    }
    view.webContents.loadURL(next).catch(() => {});
    return { action: 'deny' };
  });
  // Sheepit's own shortcuts, taken back from the page. A focused view gets
  // every key before the UI does, so without this ⌘K did nothing while you
  // were reading a page. Only chords a page has no use for: ⌘←/→ stay with it
  // (line start/end in a text field), as do ⌘+/−/0 and every editing chord.
  // What the page found, on its way to the pane's find bar.
  // A site behind HTTP basic auth. Electron draws no prompt of its own and,
  // left alone, cancels: the page shows its 401 body and nothing asks you.
  // The pane draws the form (it covers the view, so the view hides) and the
  // answer comes back through `browser:auth`.
  view.webContents.on('login', (loginEvent, details, authInfo, callback) => {
    loginEvent.preventDefault();
    const entry = views.get(id);
    if (!entry) return callback();
    entry.authCallback?.(); // a newer challenge replaces one never answered
    entry.authCallback = callback;
    entry.auth = { host: authInfo.host + (authInfo.port && ![80, 443].includes(authInfo.port) ? `:${authInfo.port}` : ''), realm: authInfo.realm || '', proxy: !!authInfo.isProxy };
    push();
  });
  view.webContents.on('found-in-page', (_e, result) => {
    if (event.sender.isDestroyed() || !views.has(id)) return;
    event.sender.send('browser:find-result', id, { matches: result.matches, active: result.activeMatchOrdinal });
  });
  view.webContents.on('before-input-event', (inputEvent, input) => {
    // The mic key is the user's choice (Settings → Shortcuts), so it can't be
    // in APP_SHORTCUTS; the UI tells us what it is (`voice-shortcut`).
    if (input.type === 'keyDown' && voiceShortcut) {
      const combo = [input.control && 'Ctrl', input.alt && 'Alt', input.shift && 'Shift', input.meta && 'Meta', input.code].filter(Boolean).join('+');
      if (combo === voiceShortcut && !event.sender.isDestroyed()) {
        inputEvent.preventDefault();
        event.sender.send('browser:voice-key', { code: input.code, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift, metaKey: input.meta });
        return;
      }
    }
    if (input.type !== 'keyDown' || !input.meta || input.control || input.alt) return;
    // ⌘F is the page's, not the app's: it opens the find bar of the pane
    // showing it. Chromium has find-in-page and no UI for it here, so the bar
    // is the UI and this is the only way to reach it while the page has focus.
    if (input.key === 'f') {
      inputEvent.preventDefault();
      if (event.sender.isDestroyed()) return;
      event.sender.focus();
      event.sender.send('browser:find-open', id);
      return;
    }
    if (!APP_SHORTCUTS.has(input.key)) return;
    inputEvent.preventDefault();
    if (event.sender.isDestroyed()) return;
    // The UI takes the focus back first: ⌘K opens a search box that has to
    // receive the next keystroke, not the page underneath it.
    event.sender.focus();
    event.sender.send('browser:shortcut', { key: input.key, shiftKey: input.shift });
  });
  if (url) view.webContents.loadURL(url).catch(() => {});
});

timedIpc('browser:bounds', (_event, id, rect) => {
  const view = viewOf(id);
  if (!view) return;
  if (!rect) { view.setVisible(false); return; }
  view.setBounds({
    x: Math.round(rect.x), y: Math.round(rect.y),
    width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)),
  });
  view.setVisible(true);
});

ipcMain.on('browser:close', (_event, id) => closeView(id));
let voiceShortcut = 'Shift+Meta+Space';
ipcMain.on('voice-shortcut', (_event, combo) => { voiceShortcut = String(combo); });
// The pane's answer to a `login`: credentials, or null to cancel.
ipcMain.on('browser:auth', (event, id, username, password) => {
  const entry = views.get(id);
  if (!entry?.authCallback) return;
  const callback = entry.authCallback;
  entry.authCallback = null;
  entry.auth = null;
  if (typeof username === 'string') callback(username, String(password ?? ''));
  else callback();
  if (!event.sender.isDestroyed()) event.sender.send('browser:state', id, browserState(entry));
});
// loadURL rejects when a navigation is superseded; that is not an error here.
ipcMain.on('browser:navigate', (_event, id, url) => viewOf(id)?.webContents.loadURL(url).catch(() => {}));
ipcMain.on('browser:back', (_event, id) => viewOf(id)?.webContents.navigationHistory.goBack());
ipcMain.on('browser:forward', (_event, id) => viewOf(id)?.webContents.navigationHistory.goForward());
ipcMain.on('browser:reload', (_event, id) => viewOf(id)?.webContents.reload());
ipcMain.on('browser:zoom', (_event, id, factor) => viewOf(id)?.webContents.setZoomFactor(factor));
// Chromium's own find-in-page: it highlights every match, scrolls to the
// active one and counts them, which is the whole feature. `findNext` means
// "same query, step on"; false restarts the search from the top.
ipcMain.on('browser:find', (_event, id, text, forward, findNext) => {
  const view = viewOf(id);
  if (!view) return;
  if (!text) { view.webContents.stopFindInPage('clearSelection'); return; }
  view.webContents.findInPage(text, { forward, findNext });
});
ipcMain.on('browser:stop-find', (_event, id) => viewOf(id)?.webContents.stopFindInPage('clearSelection'));

// "Open in your own browser" has to mean the user's own browser — Brave, Chrome,
// whatever the OS opens a link with. In a tab, `target="_blank"` already does
// that; inside this shell it opens another Electron window, which is the one
// place the button could not do the single thing it says.
//
// Guarded to web URLs on purpose. `shell.openExternal` hands the string to the
// OS, and the strings reaching it come from pull request bodies, CI links and
// terminal output — none of which we wrote. A `file://` or a custom scheme
// there would be the OS launching something rather than showing a page.
function openExternalUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') {
      shell.openExternal(u.href);
      return true;
    }
  } catch { /* not a URL at all */ }
  return false;
}

ipcMain.on('shell:open-external', (_event, url) => { openExternalUrl(url); });
ipcMain.handle('browser:screenshot', async (_event, id) => {
  const view = viewOf(id);
  if (!view) return '';
  return (await view.webContents.capturePage()).toPNG().toString('base64');
});

function stopOwnedProcesses() {
  for (const child of ownedProcesses) {
    if (!child.killed) child.kill('SIGTERM');
  }
}

watchMainLag();

app.whenReady().then(createWindow).catch((error) => {
  dialog.showErrorBox('Sheepit failed to start', error.stack || error.message);
  app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', stopOwnedProcesses);
