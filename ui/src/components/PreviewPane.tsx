/**
 * A browser in the pane — the real one.
 *
 * A Chromium on this machine, driven over CDP, streamed in as frames with your
 * clicks and keys sent back (`LiveBrowserSurface`). It has a persistent
 * profile, so a site you are logged into stays logged in, which is what makes
 * reading a pull request, opening Files changed and leaving a comment possible
 * beside the terminal that produced them.
 *
 * There were two other ways to get a page here, and both are gone:
 *
 *   - **direct** — the URL straight into an iframe. Native rendering and no
 *     cost, but not a browser: no session of yours, forms that went nowhere,
 *     nothing at all on a site that refuses to be framed (github answers
 *     `X-Frame-Options: deny`), and `localhost:3000` meaning the phone you
 *     were holding rather than this machine.
 *   - **via sheepit** — a one-document proxy that stripped the headers which
 *     refused the frame. It showed a page; it could not log in, submit
 *     anything, or run an app. It also made sheepit an open web proxy for
 *     anything that could reach it, and that surface is now gone entirely
 *     rather than merely bounded.
 *
 * More than one answer to "show me this page" cost a probe on every open and
 * could still land on the crippled one. **Chromium is assumed present** —
 * Chrome, Brave, Edge or Chromium, or `SHEEPIT_BROWSER` pointing at one. Where
 * there is none the pane says so, rather than degrading into something that
 * looks like a browser and is not.
 *
 * Sheepit's own files (an `.html` opened from the tree) are fetched by that
 * browser over loopback, because it runs here — which is the same reason a
 * `localhost` port works whatever device you are looking from.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCw, ExternalLink, ArrowLeft, ArrowRight, ShieldAlert, Lock, Camera, Check, Minus, Plus, Search, ChevronUp, ChevronDown, X, Download, Copy } from 'lucide-react';
import { externalClick } from '../openExternal';
import { copyText } from '../utils';

// Chrome's own zoom steps, trimmed to the useful range.
const ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const DEFAULT_ZOOM = 0.9;
import LiveBrowserSurface, { type BrowserDownload, type LiveBrowserCommands, type LiveBrowserState } from './LiveBrowserSurface';
import NativeBrowserSurface, { desktopBrowser } from './NativeBrowserSurface';
import useStore from '../store';
import { preferences } from '../preferences';


/** Where a pane's last page is remembered, one key per pane.
 *
 *  Its own key rather than a shared map: the profile is shared by every
 *  browser looking at this machine and a single blob is last-writer-wins, so
 *  two tabs each browsing in a different pane would take turns erasing each
 *  other's page. See "One key per pen" in CLAUDE.md. */
function urlKey(sessionId: string): string {
  return `sheepit:pane-url:${sessionId}`;
}

function rememberedUrl(sessionId: string): string | null {
  try { return preferences.getItem(urlKey(sessionId)) || null; } catch { return null; }
}

/** What someone typing in the address bar meant. */
function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  for (const unit of units) {
    if (v < 1024 || unit === 'GB') return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} ${unit}`;
    v /= 1024;
  }
  return `${Math.round(n)} B`;
}

function normalizeTyped(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  // A dev server is the common case here and it is not on https. Anything
  // loopback, or anything with an explicit port, is http; the rest of the web
  // is https.
  if (/^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i.test(trimmed)) return `http://${trimmed}`;
  if (/^[\w-]+(\.[\w-]+)*:\d+([/?#]|$)/.test(trimmed)) return `http://${trimmed}`;
  if (/^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(trimmed)) return `https://${trimmed}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

export default function PreviewPane({ sessionId, initialUrl, navSeq = 0 }: {
  sessionId: string;
  /** Opened from the file tree, e.g. an .html file, or clicked in the pane's
   *  own terminal — see handleWebLink in TerminalCell. */
  initialUrl?: string | null;
  /** Bumped on every open, so clicking the same link twice loads it twice.
   *  Without it, going back to a URL you had navigated away from inside the
   *  page would do nothing at all: the prop never changed. */
  navSeq?: number;
}): React.ReactElement {
  // The page this pane was last showing. Read once, synchronously: the browser
  // opens on it, so a reload of sheepit puts you back where you were rather
  // than on a blank pane you have to re-navigate.
  const [draft, setDraft] = useState(() => (initialUrl ? '' : rememberedUrl(sessionId) ?? ''));
  const [src, setSrc] = useState<string | null>(() => (initialUrl ? null : rememberedUrl(sessionId)));
  const [nav, setNav] = useState(0);
  const [live, setLive] = useState<LiveBrowserState | null>(null);
  const liveCommands = useRef<LiveBrowserCommands | null>(null);
  const [zoom, setZoom] = useState(DEFAULT_ZOOM);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [downloads, setDownloads] = useState<BrowserDownload[]>([]);
  const onDownload = useCallback((download: BrowserDownload) => {
    setDownloads(list => {
      const next = [download, ...list.filter(d => d.id !== download.id)];
      return next.sort((a, b) => b.startedAt - a.startedAt).slice(0, 12);
    });
    setDownloadsOpen(true);
  }, []);
  const activeDownloads = downloads.filter(d => d.state === 'inProgress').length;
  const stepZoom = (dir: 1 | -1) => setZoom(z => {
    const i = ZOOMS.indexOf(z);
    return ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + dir))] ?? z;
  });
  const addressRef = useRef<HTMLInputElement | null>(null);
  /** Sheepit's own port, so the browser on this machine can be pointed at
   *  sheepit's file endpoint over loopback; and whether there is a browser to
   *  run at all. */
  const [server, setServer] = useState<{ available: boolean; port: number | null }>({ available: true, port: null });

  useEffect(() => {
    let alive = true;
    fetch('/api/browser/status')
      .then(r => r.json())
      .then(d => { if (alive) setServer({ available: Boolean(d.available), port: d.serverPort ?? null }); })
      .catch(() => { /* stay optimistic; the surface reports the real error */ });
    return () => { alive = false; };
  }, []);

  /** Point the browser at something. A relative sheepit path becomes absolute
   *  on loopback: the browser is on this machine, so `/api/...` is this
   *  server's, never the phone's. */
  const go = useCallback((raw: string) => {
    const url = raw.trim();
    if (!url) return;
    const absolute = url.startsWith('/')
      ? `http://127.0.0.1:${server.port ?? window.location.port}${url}`
      : normalizeTyped(url);
    setSrc(absolute);
    setNav(n => n + 1);
    setDraft(absolute);
  }, [server.port]);

  // A link clicked in the terminal, or a file opened from the tree. A sheepit
  // path waits for the port: sent before it is known it would resolve against
  // the page's own port, which in dev is vite's and not the server's.
  useEffect(() => {
    if (!initialUrl) return;
    if (initialUrl.startsWith('/') && server.port === null) return;
    go(initialUrl);
  }, [initialUrl, navSeq, go, server.port]);

  // The page navigates on its own — every link you click is a navigation
  // nothing here initiated — so the bar follows it, except while you type.
  useEffect(() => {
    if (!live?.url || live.url === 'about:blank') return;
    // Only while you are actually typing there. In the desktop app a click in
    // the page moves focus to a native view and leaves `activeElement` on the
    // address bar, so that test alone froze it on the first URL typed.
    if (document.activeElement === addressRef.current && document.hasFocus()) return;
    setDraft(live.url);
  }, [live?.url]);

  // Tell the app where this pane is, so the URL can carry it (Back and Forward
  // then walk this pane's pages), and remember it for the next time sheepit is
  // opened. Both are the same fact, reported once.
  const setBrowserUrl = useStore(s => s.setBrowserUrl);
  useEffect(() => {
    const url = live?.url;
    if (!url || url === 'about:blank') return;
    setBrowserUrl(sessionId, url);
    try { preferences.setItem(urlKey(sessionId), url); } catch { /* quota */ }
  }, [live?.url, sessionId, setBrowserUrl]);

  // A pane that is not showing a browser has no page, and the URL must not
  // claim otherwise.
  useEffect(() => () => setBrowserUrl(sessionId, null), [sessionId, setBrowserUrl]);

  // Sound shows on the pane's card: a hidden page keeps playing.
  const setAudible = useStore(s => s.setAudible);
  useEffect(() => { setAudible(sessionId, !!live?.audible); }, [live?.audible, sessionId, setAudible]);
  useEffect(() => () => setAudible(sessionId, false), [sessionId, setAudible]);

  // The other direction: Back, Forward, or a link opened into this pane.
  const browserNav = useStore(s => s.browserNav);
  useEffect(() => {
    if (!browserNav || browserNav.sessionId !== sessionId) return;
    go(browserNav.url);
    // `seq` is in the deps on purpose — going back to the page you are already
    // on still has to navigate.
  }, [browserNav?.seq, browserNav?.sessionId, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Take a picture of the page, keep it, and put the path on the clipboard.
   *
   *  The path is the deliverable: the reason to screenshot a pane is almost
   *  always to show it to the agent in the terminal beside it, and what an
   *  agent wants is a file to read. The image itself would have to be pasted
   *  into something that accepts images, which a terminal does not. */
  const [shot, setShot] = useState<{ state: 'busy' | 'done' | 'failed'; path?: string } | null>(null);
  const shotTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (shotTimer.current) clearTimeout(shotTimer.current); }, []);
  const capture = useCallback(async () => {
    if (shot?.state === 'busy') return;
    setShot({ state: 'busy' });
    const flash = (next: { state: 'done' | 'failed'; path?: string }) => {
      setShot(next);
      if (shotTimer.current) clearTimeout(shotTimer.current);
      shotTimer.current = setTimeout(() => setShot(null), 2500);
    };
    try {
      const data = await liveCommands.current?.screenshot();
      if (!data) return flash({ state: 'failed' });
      // Named after the page and the moment, so a directory of them is
      // readable and two shots of the same page never collide.
      const host = (() => { try { return new URL(live?.url ?? '').hostname.replace(/^www\./, ''); } catch { return 'page'; } })();
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
      const name = `${host || 'page'}-${stamp}.png`;
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const res = await fetch(`/api/browser/screenshot?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes,
      });
      const { ok, path } = await res.json();
      if (!ok || !path) return flash({ state: 'failed' });
      flash({ state: (await copyText(path)) ? 'done' : 'failed', path });
    } catch {
      flash({ state: 'failed' });
    }
  }, [live?.url, shot?.state]);

  /* ── Find in the page ──────────────────────────────────────────────────────
     Chromium already has find-in-page — it highlights every match, walks them
     and counts them — and no UI for it in a view we place ourselves. So this
     is the UI, and it is a row of the pane's own chrome rather than something
     floating over the page: a native view sits above the whole window, so an
     overlay on the page is either invisible or (worse) covers the view and
     makes it hide itself. Desktop only; the streamed browser leaves
     `find` undefined and the bar never opens. */
  const [find, setFind] = useState<{ query: string; matches: number; active: number } | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const lastQueryRef = useRef('');
  const paneRef = useRef<HTMLDivElement | null>(null);

  const openFind = useCallback(() => {
    setFind(f => f ?? { query: '', matches: 0, active: 0 });
    // The input may be mounting in this very commit.
    requestAnimationFrame(() => { findInputRef.current?.focus(); findInputRef.current?.select(); });
  }, []);
  const closeFind = useCallback(() => {
    setFind(null);
    lastQueryRef.current = '';
    liveCommands.current?.stopFind?.();
  }, []);
  /** `findNext` is what tells Chromium "same query, step on" rather than
   *  "start again from the top". */
  const runFind = useCallback((query: string, forward = true) => {
    if (!query) { lastQueryRef.current = ''; liveCommands.current?.stopFind?.(); return; }
    const again = query === lastQueryRef.current;
    lastQueryRef.current = query;
    liveCommands.current?.find?.(query, forward, again);
  }, []);

  // ⌘F with the focus still in sheepit — the address bar, a button. The same
  // chord pressed inside the page is caught by the shell and arrives as
  // `onFindOpen` on the surface below.
  useEffect(() => {
    if (!desktopBrowser) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'f' || e.altKey || !(e.metaKey || e.ctrlKey)) return;
      const root = paneRef.current;
      if (!root || !document.activeElement || !root.contains(document.activeElement)) return;
      e.preventDefault();
      openFind();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [openFind]);

  return (
    <div className="preview-pane" ref={paneRef} onClick={e => e.stopPropagation()}>
      <div className="preview-bar">
        <button className="preview-btn" title="Back" disabled={!live?.canGoBack}
          onClick={() => liveCommands.current?.back()}><ArrowLeft size={12} /></button>
        <button className="preview-btn" title="Forward" disabled={!live?.canGoForward}
          onClick={() => liveCommands.current?.forward()}><ArrowRight size={12} /></button>
        <button className="preview-btn" title={live?.loading ? 'Loading…' : 'Reload'}
          onClick={() => liveCommands.current?.reload()}>
          <RotateCw size={12} className={live?.loading ? 'preview-spin' : undefined} />
        </button>
        <input
          className="preview-address"
          ref={addressRef}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          // Enter leaves the bar, as in Chrome, so a redirect on the way in
          // (github.com → github.com/login) reaches it too.
          onKeyDown={e => { if (e.key === 'Enter') { go(draft); e.currentTarget.blur(); } e.stopPropagation(); }}
          placeholder="localhost:3000, or any URL"
          spellCheck={false}
        />
        <button className="preview-btn" title="Zoom out" disabled={zoom <= 0.5}
          onClick={() => stepZoom(-1)}><Minus size={12} /></button>
        <button className="preview-btn" title="Reset zoom" style={{ width: 'auto', padding: '0 4px', fontSize: 11 }}
          onClick={() => setZoom(DEFAULT_ZOOM)}>{Math.round(zoom * 100)}%</button>
        <button className="preview-btn" title="Zoom in" disabled={zoom >= 2}
          onClick={() => stepZoom(1)}><Plus size={12} /></button>
        {/* A picture of the page, on disk, with its path on the clipboard —
            ready to paste to the agent in the terminal next door. */}
        <button
          className={`preview-btn${shot?.state === 'done' ? ' preview-btn-done' : ''}`}
          onClick={capture}
          disabled={shot?.state === 'busy'}
          title={
            shot?.state === 'done' ? `Path copied — ${shot.path}`
            : shot?.state === 'failed' ? 'Screenshot failed'
            : 'Screenshot: save the page and copy its path'
          }
        >
          {shot?.state === 'done' ? <Check size={12} /> : <Camera size={12} />}
        </button>

        <button
          className={`preview-btn${downloadsOpen ? ' preview-btn-active' : ''}`}
          onClick={() => setDownloadsOpen(v => !v)}
          title={downloads.length ? `${downloads.length} download${downloads.length === 1 ? '' : 's'}` : 'Downloads'}
        >
          <Download size={12} />
          {activeDownloads > 0 && <span className="preview-download-badge">{activeDownloads}</span>}
        </button>

        {/* Your own browser, for a password manager or a tab you want to keep. */}
        <a
          className="preview-btn"
          href={live?.url && live.url !== 'about:blank' ? live.url : undefined}
          target="_blank"
          rel="noopener noreferrer"
          onClick={externalClick(live?.url && live.url !== 'about:blank' ? live.url : undefined)}
          title="Open in your own browser"
        >
          <ExternalLink size={12} />
        </a>
        {/* Kill the page: blank it and forget it, so a page stuck in a loop
            (or just heavy) stops, and isn't reopened next time. */}
        <button className="preview-btn" title="Stop and close this page"
          disabled={!live?.url || live.url === 'about:blank'}
          onClick={() => {
            liveCommands.current?.navigate('about:blank');
            setDraft('');
            setBrowserUrl(sessionId, null);
            try { preferences.removeItem(urlKey(sessionId)); } catch { /* quota */ }
          }}>
          <X size={12} />
        </button>
      </div>

      {find && (
        <div className="preview-find">
          <Search size={12} style={{ flexShrink: 0, color: 'var(--muted-foreground)' }} />
          <input
            ref={findInputRef}
            className={`preview-find-input${find.query && find.matches === 0 ? ' preview-find-none' : ''}`}
            value={find.query}
            placeholder="Find in page"
            spellCheck={false}
            onChange={e => { const q = e.target.value; setFind(f => f && { ...f, query: q }); runFind(q); }}
            onKeyDown={e => {
              e.stopPropagation();
              if (e.key === 'Enter') { e.preventDefault(); runFind(find.query, !e.shiftKey); }
              if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
            }}
          />
          <span className="preview-find-count">{find.query ? `${find.active}/${find.matches}` : ''}</span>
          <button className="preview-btn" title="Previous match (⇧⏎)" onClick={() => runFind(find.query, false)}><ChevronUp size={12} /></button>
          <button className="preview-btn" title="Next match (⏎)" onClick={() => runFind(find.query, true)}><ChevronDown size={12} /></button>
          <button className="preview-btn" title="Close (Esc)" onClick={closeFind}><X size={12} /></button>
        </div>
      )}

      {downloadsOpen && (
        <div className="preview-downloads">
          <div className="preview-downloads-head">
            <span>Downloads</span>
            <button className="preview-btn" title="Clear downloads" onClick={() => setDownloads([])} disabled={!downloads.length}><X size={12} /></button>
          </div>
          {downloads.length === 0 ? (
            <div className="preview-download-empty">Downloaded files will land in your Downloads folder.</div>
          ) : downloads.map(d => {
            const pct = d.totalBytes > 0 ? Math.max(0, Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100))) : null;
            const detail = d.state === 'inProgress'
              ? (pct !== null ? `${pct}% · ${formatBytes(d.receivedBytes)} / ${formatBytes(d.totalBytes)}` : formatBytes(d.receivedBytes) || 'Downloading…')
              : d.state === 'completed' ? `Saved to ${d.path}` : 'Canceled';
            return (
              <div key={d.id} className={`preview-download preview-download-${d.state}`} title={d.path || d.url}>
                <Download size={13} className="preview-download-icon" />
                <div className="preview-download-main">
                  <div className="preview-download-name">{d.name}</div>
                  <div className="preview-download-detail">{detail}</div>
                  {d.state === 'inProgress' && pct !== null && <div className="preview-download-progress"><span style={{ width: `${pct}%` }} /></div>}
                </div>
                {d.path && (
                  <button className="preview-btn" title="Copy path" onClick={() => { void copyText(d.path); }}>
                    <Copy size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="preview-body">
        {server.available || desktopBrowser ? (
          <>
            {/* The page is a picture until its first frame lands, and a picture
                of the last page while the next one loads — so the only way to
                know something is happening is to say so. */}
            {live?.loading && <div className="preview-loading" />}
            {/* In the desktop app the page is a native view over the pane;
                everywhere else it is the headless browser, streamed. */}
            {/* A load that failed. The view behind this is blank — Electron
                shows no error page of its own — so without it a refused
                connection and a slow page look exactly alike. It covers the
                native view, which is what makes the view hide itself. */}
            {live?.status === 'error' && live.error && (
              <div className="preview-error">
                <ShieldAlert size={16} color="var(--destructive)" />
                <div className="preview-error-code">{live.error}</div>
                {live.url && live.url !== 'about:blank' && <div className="preview-error-url">{live.url}</div>}
                <button className="preview-error-retry" onClick={() => liveCommands.current?.reload()}>Try again</button>
              </div>
            )}
            {/* HTTP basic auth: the browser has no prompt of its own here.
                Like the error card, covering the native view hides it. */}
            {live?.auth && (
              <form
                className="preview-error"
                onSubmit={e => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  liveCommands.current?.answerAuth({ username: String(f.get('username') ?? ''), password: String(f.get('password') ?? '') });
                }}
              >
                <Lock size={16} color="var(--primary)" />
                <div className="preview-error-code">{live.auth.proxy ? 'Proxy' : live.auth.host} wants a username and password</div>
                {live.auth.realm && <div className="preview-error-url">“{live.auth.realm}”</div>}
                <input className="preview-auth-input" name="username" placeholder="Username" autoComplete="username" autoFocus />
                <input className="preview-auth-input" name="password" type="password" placeholder="Password" autoComplete="current-password" />
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="preview-error-retry" onClick={() => liveCommands.current?.answerAuth(null)}>Cancel</button>
                  <button type="submit" className="preview-error-retry">Sign in</button>
                </div>
              </form>
            )}
            {desktopBrowser
              ? <NativeBrowserSurface
                  url={src} navSeq={nav} zoom={zoom} onState={setLive} onDownload={onDownload} commands={liveCommands}
                  onFindOpen={openFind}
                  onFindResult={r => setFind(f => f && { ...f, matches: r.matches, active: r.active })}
                />
              : <LiveBrowserSurface url={src} navSeq={nav} zoom={zoom} onState={setLive} onDownload={onDownload} commands={liveCommands} />}
          </>
        ) : (
          <div className="preview-empty">
            <ShieldAlert size={14} />
            No Chromium-family browser found. Install Chrome, Brave, Edge or
            Chromium, or set SHEEPIT_BROWSER to one.
          </div>
        )}
      </div>
    </div>
  );
}
