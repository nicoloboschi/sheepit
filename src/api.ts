import { Router } from 'express';
import { exec, execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { rgPath } from '@vscode/ripgrep';
import { existsSync, createReadStream, openSync, readSync, closeSync, readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, rmSync, unlinkSync, renameSync, copyFileSync } from 'fs';
import nodePath from 'path';
import os from 'os';
import { configDir, notesDir, screenshotsDir } from './paths.js';
import type { DirectBridge, AgentState } from './direct-bridge.js';
import { AGENT_STATES } from './direct-bridge.js';
import { readAgentInfo, type AgentInfo } from './agent-info.js';
import { listSlashCommands } from './slash-commands.js';
import { getPluginStatus, reinstallAgentPlugin } from './plugin-install.js';
import { recordHook, hookTrace, HOOK_TRACE_RETENTION_MS } from './hook-trace.js';
import { extractPrRefs } from './pr-refs.js';
import {
  parseQuery, matchFactsAll, bestPerGroup, snippetAround, transcriptLineText,
  transcriptScore, transcriptPattern, containsPattern, speakerOf,
  type MatchGroup, type Speaker,
} from './search.js';
import { CLEARED_SESSION_NAME, isRenameable } from './ai.js';
import { findBrowser } from './live-browser.js';
import type { LogBuffer } from './server.js';
import type { AIService } from './ai.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// ── UI performance snapshots ─────────────────────────────────────────────────
// What ui/src/perf.ts posts. An hour at one snapshot per 10s, in memory.
interface PerfStat { n: number; totalMs: number; maxMs: number }
interface PerfSnapshot {
  at: number; page?: string; secs: number; visibleSecs?: number; shell: string; fps: number; boot?: Record<string, number>;
  slowFrames: number; worstFrameMs: number; worstFrameBlame: string;
  longTasks: number; longTaskMs: number; worstLongTaskMs: number;
  spans: Record<string, PerfStat>; counts: Record<string, number>;
  terminals: number; browserPanes: number; domNodes: number;
  pens?: number; sheep?: number; cells?: number;
  heapMb: number | null; dpr: number;
  loaf?: { at: number; durationMs: number; blockingMs: number; styleAndLayoutMs: number;
           script: string; scriptMs: number; invoker: string }[];
  main?: { ticks: number; stalls: number; worstMs: number; totalExcessMs: number;
           ipc: Record<string, PerfStat> } | null;
}
const PERF_KEEP = 360;
const perfSnapshots: PerfSnapshot[] = [];

/** Every window folded into one answer. `shell` narrows it to 'electron' or
 *  'browser', which is how the two are compared — the same UI in two shells,
 *  so a span that only costs in one of them is the whole finding. */
export function foldPerf(snaps: PerfSnapshot[], shell: string, page = '') {
  const use = snaps.filter(s => (!shell || s.shell === shell) && (!page || s.page === page));
  if (!use.length) return { windows: 0 };
  const spans = new Map<string, PerfStat>();
  const counts = new Map<string, number>();
  let secs = 0, visible = 0, frames = 0, slow = 0, worstFrame = 0, worstBlame = '';
  let longTasks = 0, longMs = 0, worstLong = 0;
  const blame = new Map<string, number>();
  for (const s of use) {
    secs += s.secs;
    // Frames exist only while the window is on screen, so the fps average is
    // weighted by that and not by wall-clock.
    const vis = s.visibleSecs ?? s.secs;
    visible += vis; frames += s.fps * vis; slow += s.slowFrames;
    longTasks += s.longTasks; longMs += s.longTaskMs;
    if (s.worstFrameMs > worstFrame) { worstFrame = s.worstFrameMs; worstBlame = s.worstFrameBlame; }
    if (s.worstLongTaskMs > worstLong) worstLong = s.worstLongTaskMs;
    if (s.worstFrameBlame) blame.set(s.worstFrameBlame, (blame.get(s.worstFrameBlame) ?? 0) + 1);
    for (const [k, v] of Object.entries(s.spans)) {
      const m = spans.get(k);
      if (!m) spans.set(k, { ...v });
      else { m.n += v.n; m.totalMs += v.totalMs; m.maxMs = Math.max(m.maxMs, v.maxMs); }
    }
    for (const [k, v] of Object.entries(s.counts)) counts.set(k, (counts.get(k) ?? 0) + v);
  }
  const last = use[use.length - 1];
  // Every page that reported, so a fold mixing two windows is visible as such
  // rather than read as one slow app.
  const pages = [...new Set(snaps.map(s => s.page ?? '?'))].map(id => {
    const mine = snaps.filter(s => (s.page ?? '?') === id);
    const last = mine[mine.length - 1]!;
    return { page: id, shell: last.shell, windows: mine.length, domNodes: last.domNodes,
             terminals: last.terminals, browserPanes: last.browserPanes,
             pens: last.pens, sheep: last.sheep, cells: last.cells, boot: last.boot };
  });
  return {
    windows: use.length,
    pages,
    shells: [...new Set(snaps.map(s => s.shell))],
    seconds: Math.round(secs),
    fps: +(frames / Math.max(1, visible)).toFixed(1),
    // How much of the sample the window was actually on screen for. A low
    // number means most of it was spent behind something else, and the frame
    // figures speak for little of it.
    onScreenSeconds: Math.round(visible),
    slowFramesPerMin: +(slow / Math.max(1, secs / 60)).toFixed(1),
    worstFrameMs: +worstFrame.toFixed(1),
    worstFrameBlame: worstBlame,
    // Which span was open most often when a window's worst frame landed. '' is
    // "none of ours", which points at style, layout or paint.
    blame: [...blame].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, n]) => ({ name: name || '(none)', n })),
    longTasksPerMin: +(longTasks / Math.max(1, secs / 60)).toFixed(1),
    longTaskMsPerMin: Math.round(longMs / Math.max(1, secs / 60)),
    worstLongTaskMs: worstLong,
    // Worst total time first: what to go and fix.
    spans: [...spans].map(([name, v]) => ({
      name, n: v.n, totalMs: Math.round(v.totalMs), maxMs: +v.maxMs.toFixed(1),
      avgMs: +(v.totalMs / v.n).toFixed(2),
      msPerSec: +(v.totalMs / Math.max(1, secs)).toFixed(2),
    })).sort((a, b) => b.totalMs - a.totalMs),
    counts: [...counts].map(([name, n]) => ({ name, n, perSec: +(n / Math.max(1, secs)).toFixed(2) }))
      .sort((a, b) => b.n - a.n),
    // The worst long animation frames across every window, biggest first. This
    // is the first thing to read: it names the script and file the browser
    // itself blamed, so it finds stalls no span was written for.
    loaf: use.flatMap(s => s.loaf ?? []).sort((a, b) => b.durationMs - a.durationMs).slice(0, 15),
    // Electron only. A stall here is input lag the renderer could not see.
    main: (() => {
      const ms = use.map(s => s.main).filter(Boolean) as NonNullable<PerfSnapshot['main']>[];
      if (!ms.length) return null;
      const ipc = new Map<string, PerfStat>();
      for (const m of ms) for (const [k, v] of Object.entries(m.ipc)) {
        const e = ipc.get(k);
        if (!e) ipc.set(k, { ...v });
        else { e.n += v.n; e.totalMs += v.totalMs; e.maxMs = Math.max(e.maxMs, v.maxMs); }
      }
      return {
        stalls: ms.reduce((a, m) => a + m.stalls, 0),
        worstStallMs: Math.max(...ms.map(m => m.worstMs)),
        excessMsPerMin: Math.round(ms.reduce((a, m) => a + m.totalExcessMs, 0) / Math.max(1, secs / 60)),
        ipc: [...ipc].map(([name, v]) => ({ name, n: v.n, totalMs: Math.round(v.totalMs), maxMs: v.maxMs }))
          .sort((a, b) => b.totalMs - a.totalMs),
      };
    })(),
    holding: last && {
      terminals: last.terminals, browserPanes: last.browserPanes,
      domNodes: last.domNodes, pens: last.pens, sheep: last.sheep, cells: last.cells,
      heapMb: last.heapMb, dpr: last.dpr,
    },
  };
}

/** Every `gh` command, timed. GitHub is the slowest thing sheepit waits on, so
 *  each call says what it was and what it cost — `[gh]` in the log. */
let ghLog: (msg: string) => void = () => {};
function ghExec(cmd: string, opts: { cwd: string; maxBuffer?: number }) {
  const t0 = Date.now();
  // The command up to its first flag value: enough to tell calls apart
  // without logging a whole GraphQL query.
  const what = cmd.replace(/ -f query=.*/, ' (graphql)').replace(/ --json .*/, '').slice(0, 80);
  const p = execAsync(cmd, opts);
  p.then(
    () => ghLog(`[gh] run ${what} — ${Date.now() - t0}ms`),
    () => ghLog(`[gh] run ${what} — FAILED after ${Date.now() - t0}ms`),
  );
  return p;
}

// git with no shell in front of it. Output even on a non-zero exit: `git diff
// --no-index` exits 1 whenever the files differ, which is every time.
const git = (cwd: string, args: string[], maxBuffer = 10 * 1024 * 1024) =>
  execFileAsync('git', args, { cwd, maxBuffer }).then(r => r.stdout).catch((e: any) => e.stdout ?? '');

/** The working-tree diff shows at most this many untracked files, and stops
 *  adding them once the answer is this big — see the /diff route. */
const MAX_UNTRACKED_DIFFS = 300;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;

// The test git itself uses: a NUL in the first 8 KB means binary.
function looksBinary(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(8192);
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).includes(0);
  } catch { return true; } finally { if (fd !== undefined) closeSync(fd); }
}

// ── Per-working-directory coalescing ────────────────────────────────────────
// Every pane polls these endpoints for itself, and the panes of a pen nearly
// always sit in the same worktree — so without this, four panes fork four
// identical `git status` runs every 5s, and make four identical GitHub API
// calls every 30s. Keying on the directory collapses each set to one.
//
// Two things are shared, not one: a short result cache, and the in-flight
// promise. The promise matters more — the duplicate requests arrive together,
// so they would all miss a result cache that nothing has filled yet.
interface Coalescer<T> {
  cache: Map<string, { at: number; value: T }>;
  inFlight: Map<string, Promise<T>>;
  ttlMs: number;
}

function makeCoalescer<T>(ttlMs: number): Coalescer<T> {
  return { cache: new Map(), inFlight: new Map(), ttlMs };
}

/** Drop entries whose TTL has passed. Keys are working directories, so the set
 *  is small and bounded by live sessions — but the server outlives them, and a
 *  map that only ever grows is a leak however slow. */
function prune<T>(c: Coalescer<T>): void {
  const now = Date.now();
  for (const [k, v] of c.cache) if (now - v.at >= c.ttlMs) c.cache.delete(k);
}

async function coalesced<T>(c: Coalescer<T>, key: string, work: () => Promise<T>): Promise<T> {
  if (c.cache.size > 64) prune(c);
  const hit = c.cache.get(key);
  if (hit && Date.now() - hit.at < c.ttlMs) return hit.value;
  const pending = c.inFlight.get(key);
  if (pending) return pending;
  const p = work()
    .then(value => { c.cache.set(key, { at: Date.now(), value }); return value; })
    .finally(() => { c.inFlight.delete(key); });
  c.inFlight.set(key, p);
  return p;
}

/**
 * Stale-while-revalidate: answer from the cache however old it is, and refresh
 * behind the answer once it has gone stale.
 *
 * `coalesced` blocks on an expired entry, which is right for `git status` at
 * 30ms and wrong for `gh pr list` — measured at **10 seconds** on a large
 * repository. Against a 30s TTL that made the cache nearly pointless: the cost
 * landed in full on whoever opened a pane 31 seconds after the last one, which
 * reads as the list just being slow, every time.
 *
 * So the coalescer's `ttlMs` becomes how long an answer is *kept*, and
 * `freshMs` how long it is served without checking. Only a genuinely empty
 * cache waits for GitHub.
 *
 * `keep` decides whether a refreshed answer is worth storing. Without it a
 * background refresh that failed would quietly overwrite a good answer with an
 * error — the foreground path drops those explicitly, and the one running
 * behind the user's back must do the same.
 */
async function coalescedSWR<T>(
  c: Coalescer<T>, key: string, freshMs: number, keep: (v: T) => boolean, work: () => Promise<T>,
): Promise<T> {
  const hit = c.cache.get(key);
  if (!hit) return coalesced(c, key, work);

  if (Date.now() - hit.at >= freshMs && !c.inFlight.has(key)) {
    const p = work()
      .then(value => {
        if (keep(value)) c.cache.set(key, { at: Date.now(), value });
        return value;
      })
      .finally(() => { c.inFlight.delete(key); });
    c.inFlight.set(key, p);
    p.catch(() => { /* the stale answer stands */ });
  }
  return hit.value;
}

/** Is this GitHub answer worth caching? One definition, used by the foreground
 *  path to decide what to drop and by the background refresh to decide what to
 *  store — two rules here would diverge and cache a failure exactly once. */
function isGoodGh(value: unknown): boolean {
  const v = value as { error?: string; prs?: unknown; issues?: unknown } | null;
  if (!v || v.error) return false;
  // A list with a half nobody could fetch: `null` is "GitHub did not answer".
  if (v.prs === null || v.issues === null) return false;
  return true;
}

/** How long a GitHub answer is served without checking. Past this it is still
 *  served — instantly — and refreshed behind the reader. */
const GH_FRESH_MS = 30_000;

/** `coalescedSWR` over `githubItem`, logged: what was asked, whether the cache
 *  answered it (`hit` fresh, `stale` served old and refreshing behind, `join`
 *  waited on a fetch already running, `miss` waited for GitHub), and how long
 *  the reader actually waited. */
async function ghCached<T>(what: string, key: string, keep: (v: T) => boolean, work: () => Promise<T>): Promise<T> {
  const c = githubItem as Coalescer<T>;
  const hit = c.cache.get(key);
  const outcome = !hit ? (c.inFlight.has(key) ? 'join' : 'miss')
    : Date.now() - hit.at < GH_FRESH_MS ? 'hit' : 'stale';
  const t0 = Date.now();
  const timed = async () => {
    const s = Date.now();
    try { return await work(); } finally { ghLog(`[gh] fetched ${what} — ${Date.now() - s}ms`); }
  };
  const value = await coalescedSWR(c, key, GH_FRESH_MS, keep, timed);
  ghLog(`[gh] ${outcome.padEnd(5)} ${what} — answered in ${Date.now() - t0}ms`);
  return value;
}

interface GitStatusValue {
  branch: string; detached: boolean; dirty: boolean; ahead: number; behind: number;
}
// Shorter than the client's 5s poll, so nothing is staler than it already was.
const gitStatus = makeCoalescer<GitStatusValue | null>(2000);
/** Keyed on transcript path + mtime, so an entry is only ever reused for a file
 *  that has not moved — which makes the TTL a backstop rather than the rule. */
const agentInfoCache = makeCoalescer<AgentInfo>(60_000);
/** Does something on this port answer HTTP?
 *
 *  A machine has dozens of listeners and almost none of them are web servers —
 *  sccache, adb, a database, the odd kubectl port-forward. Offering them as
 *  chips is offering blanks: every one of them loads nothing.
 *
 *  The only reliable way to know is to ask, so this makes one bounded request
 *  and keeps whatever answers. Any HTTP status counts, 401 and 404 included:
 *  the question is whether something speaks HTTP, not whether it likes being
 *  asked. Cached, because the panel re-asks whenever it is opened and a port
 *  does not change what it is between two clicks.
 *
 *  It does send a GET to ports nobody asked about, which is the cost of
 *  filtering them at all; a non-HTTP service reads it as junk and closes. */
const httpPorts = makeCoalescer<boolean>(15_000);

/** Long enough for a local server that is busy, short enough that a dozen of
 *  them in parallel do not make the chips arrive late. A port that accepts the
 *  connection and never answers is exactly what this bounds. */
const PORT_PROBE_MS = 500;

async function speaksHttp(port: number): Promise<boolean> {
  return coalesced(httpPorts, String(port), async () => {
    try {
      await fetch(`http://127.0.0.1:${port}/`, {
        signal: AbortSignal.timeout(PORT_PROBE_MS),
        headers: { 'user-agent': 'sheepit-preview' },
      });
      return true;
    } catch {
      // Refused, timed out, or answered something that is not HTTP.
      return false;
    }
  });
}

/** The PR/issue browser's own fetches — the list, and one item with its diff.
 *  Live API round-trips against a rate limit, keyed on the repository so every
 *  worktree of it shares one copy.
 *
 *  30s: a pull request does not change meaningfully faster than that, and the
 *  pane has a refresh button for when you know it did. The client keeps its own
 *  cache on the same clock, so switching tabs costs nothing at all.
 *
 *  Ten minutes is how long an answer is **kept**, not how long it is trusted:
 *  `coalescedSWR` serves it instantly the whole time and refreshes it behind
 *  the reader once it is older than `GH_FRESH_MS`. A cold `gh pr list` costs
 *  ten seconds on a big repository, so the one thing this must never do is
 *  make somebody wait for it twice. */
const githubItem = makeCoalescer<unknown>(10 * 60_000);

/** A PR diff is the one `gh` output here with no natural bound — a vendored
 *  lockfile or a generated client runs to megabytes, and past a point it is
 *  neither reviewable in a pane nor worth the wire. Cut it and say so, rather
 *  than shipping 30MB of JSON to a browser that will choke on it. */
const MAX_PR_DIFF = 2 * 1024 * 1024;

const PR_FIELDS = 'number,title,body,state,isDraft,author,createdAt,updatedAt,mergedAt,url,baseRefName,headRefName,additions,deletions,changedFiles,labels,comments,reviewDecision,statusCheckRollup';
const ISSUE_FIELDS = 'number,title,body,state,stateReason,author,createdAt,updatedAt,url,labels,comments';

/** The thing on the other end of a link: the issues a pull request closes, or
 *  the pull requests that close an issue. `kind` is which of those it is, so
 *  the pane can draw the right mark and open it as the right thing. */
interface LinkedRef { kind: 'pr' | 'issue'; number: number; title: string; state: string; stateReason: string | null; url: string; }

/** **Linked references are the one thing here that has to be GraphQL.**
 *
 *  `gh pr view --json` has no `closingIssuesReferences`, and `gh issue view
 *  --json` has no linked-pull-request field at all — checked against the
 *  binary (gh 2.57.0), where both `--json` field lists are complete and
 *  neither name appears. So the two commands this route already runs cannot
 *  answer it, however the docs read.
 *
 *  `gh api graphql` can, and costs no token of our own: it is the same
 *  signed-in `gh`. One query serves both kinds — `issueOrPullRequest` resolves
 *  the number and the inline fragments pick the direction — so this never has
 *  to wait to learn which kind answered, and starts alongside the view and the
 *  diff rather than after them.
 *
 *  `includeClosedPrs: true` is load-bearing: the pull request that closed an
 *  issue is usually merged, and without it the commonest case comes back
 *  empty. */
const LINKED_QUERY =
  'query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){issueOrPullRequest(number:$num){'
  + '__typename'
  // `stateReason` only on this side: these nodes are Issues, and the field
  // does not exist on PullRequest (checked against the schema), so asking for
  // it below would make the whole query invalid.
  + ' ... on PullRequest{closingIssuesReferences(first:20){nodes{number title state stateReason url}}}'
  + ' ... on Issue{closedByPullRequestsReferences(first:20,includeClosedPrs:true){nodes{number title state url}}}'
  + '}}}';

/** The first useful line of a failed command's output. `gh` leads with the
 *  sentence that explains it ("Could not resolve to a PullRequest with the
 *  number of 448") and follows with usage text nobody needs. */
function firstLine(s: unknown): string {
  return String(s ?? '').split('\n').map(l => l.trim()).find(Boolean)?.slice(0, 200) ?? '';
}

/** `owner/repo` for a working directory, or null when it has no GitHub remote.
 *
 *  **This is what the PR/issue caches are keyed on, not the directory.** Eight
 *  worktrees of one repository — `memlake`, `memlake1` … `memlake7` — are eight
 *  directories and one GitHub project, so keying by directory made each of them
 *  fetch, rate-limit and hold its own copy of the very same pull request list.
 *  Nothing the PR/issue routes ask for is branch-scoped: `gh pr list`,
 *  `gh pr view N` and `gh pr diff N` all answer for the repository.
 *
 *  Long TTL: this reads a git config value that changes approximately never,
 *  and the cost of being wrong for five minutes is one stale cache scope. */
const repoSlugs = makeCoalescer<string | null>(5 * 60_000);

function repoSlug(cwd: string): Promise<string | null> {
  return coalesced(repoSlugs, cwd, async () => {
    const url = await execAsync('git remote get-url origin 2>/dev/null', { cwd })
      .then(r => r.stdout.trim()).catch(() => '');
    const m = url.match(/github\.com[/:]([^/]+)\/([^/.]+)/);
    return m ? `${m[1]}/${m[2]!.replace(/\.git$/, '')}` : null;
  });
}

/**
 * GitHub's own issue/PR search, with the query passed through **verbatim** —
 * `is:pr review-requested:@me`, `label:bug sort:updated`, whatever you would
 * type into the box on github.com.
 *
 * It goes through GraphQL rather than `gh search issues` for two reasons: the
 * search command's JSON has neither `isDraft` nor `stateReason`, so its rows
 * would render differently from the list's for no reason a user could see, and
 * `search` hands back `issueCount` — the real total — in the same call.
 *
 * GitHub pages this at 100, and a search that needs more than 100 rows wants
 * refining rather than scrolling, so the cap is honest and the count says how
 * many there really are.
 */
async function ghSearch(
  q: string, limit: number, cwd: string,
): Promise<{ prs: unknown[]; issues: unknown[]; searchTotal: number | null }> {
  const query = 'query($q:String!,$n:Int!){search(query:$q,type:ISSUE,first:$n){issueCount nodes{'
    + '__typename '
    + '... on PullRequest{number title state isDraft updatedAt url author{login}} '
    + '... on Issue{number title state stateReason updatedAt url author{login}}'
    + '}}}';
  const sh = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
  const out = await ghExec(
    `gh api graphql -f query=${sh(query)} -f q=${sh(q)} -F n=${Math.min(100, limit)} 2>/dev/null`,
    { cwd, maxBuffer: 8 * 1024 * 1024 },
  ).then(r => r.stdout).catch(() => '');
  const search = (() => { try { return JSON.parse(out)?.data?.search; } catch { return null; } })();
  if (!search) return { prs: [], issues: [], searchTotal: null };
  const rows = Array.isArray(search.nodes) ? search.nodes : [];
  const shape = (n: any, kind: 'pr' | 'issue') => ({
    number: n.number,
    title: n.title,
    // The list route's rows come from `gh ... list`, which shouts its states;
    // GraphQL says OPEN too, but a mixed case here would break every
    // `state === 'MERGED'` test downstream.
    state: String(n.state ?? '').toUpperCase(),
    isDraft: !!n.isDraft,
    stateReason: n.stateReason ?? null,
    updatedAt: n.updatedAt,
    url: n.url,
    kind,
    author: n.author?.login ?? '',
  });
  return {
    prs: rows.filter((n: any) => n.__typename === 'PullRequest').map((n: any) => shape(n, 'pr')),
    issues: rows.filter((n: any) => n.__typename === 'Issue').map((n: any) => shape(n, 'issue')),
    searchTotal: typeof search.issueCount === 'number' ? search.issueCount : null,
  };
}

/**
 * `git status --short --porcelain` into `{ absolute path: status }`.
 *
 * Its own function so the column arithmetic can be tested without a working
 * tree: the two leading columns are the index and the working tree, and an
 * unstaged change leaves the first one blank, so a line that lost its leading
 * space lost the first letter of its path too.
 */
export function parsePorcelain(statusOut: string, root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const line of statusOut.split('\n')) {
    if (!line) continue;
    // Format: XY filename  or  XY old -> new (for renames)
    const x = line[0]; // index status
    const y = line[1]; // working tree status
    let filePath = line.slice(3);
    // Handle renames: "R  old -> new"
    const arrowIdx = filePath.indexOf(' -> ');
    if (arrowIdx !== -1) filePath = filePath.slice(arrowIdx + 4);
    filePath = filePath.replace(/^"(.*)"$/, '$1'); // remove quotes

    // Determine status: untracked, added, modified, deleted, renamed
    let status = 'modified';
    if (x === '?' && y === '?') status = 'untracked';
    else if (x === 'A') status = 'added';
    else if (x === 'D' || y === 'D') status = 'deleted';
    else if (x === 'R') status = 'renamed';

    files[root + '/' + filePath] = status;
  }
  return files;
}

/**
 * How many pull requests and issues a repository has, in the state being
 * listed.
 *
 * No `gh ... list` can answer this: it returns rows, so counting them counts
 * the limit you passed. One GraphQL call asks for the two `totalCount`s and
 * nothing else, which is what lets a list of thirty say "30 of 214" instead of
 * quietly claiming the repository has thirty.
 *
 * **`closed` includes merged**, because that is what `gh pr list --state
 * closed` returns — measured: 18 rows, every one of them MERGED, against a
 * GraphQL `[CLOSED]` count of 0. A total that disagrees with the rows under it
 * is worse than no total.
 */
async function ghTotals(
  slug: string, state: string, cwd: string,
): Promise<{ prTotal: number | null; issueTotal: number | null }> {
  const none = { prTotal: null, issueTotal: null };
  const [owner, name] = slug.split('/');
  if (!owner || !name) return none;
  const prStates = state === 'open' ? '(states:[OPEN])'
    : state === 'closed' ? '(states:[CLOSED,MERGED])'
    : state === 'merged' ? '(states:[MERGED])'
    : '';
  // `merged` is not a thing an issue can be, so that list asks for none and
  // this counts none.
  const wantIssues = state !== 'merged';
  const issueStates = state === 'open' ? '(states:[OPEN])' : state === 'closed' ? '(states:[CLOSED])' : '';
  const query = 'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){'
    + `pullRequests${prStates}{totalCount}`
    + (wantIssues ? `issues${issueStates}{totalCount}` : '')
    + '}}';
  const sh = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
  const out = await ghExec(
    `gh api graphql -f query=${sh(query)} -F owner=${sh(owner)} -F name=${sh(name)} 2>/dev/null`,
    { cwd },
  ).then(r => r.stdout).catch(() => '');
  try {
    const repo = JSON.parse(out)?.data?.repository;
    return {
      prTotal: typeof repo?.pullRequests?.totalCount === 'number' ? repo.pullRequests.totalCount : null,
      issueTotal: typeof repo?.issues?.totalCount === 'number' ? repo.issues.totalCount : null,
    };
  } catch { return none; }
}

/** PASS / FAIL / PENDING from `statusCheckRollup`, or null when there are no
 *  checks at all. Shared by the branch's own PR chip and the PR browser, which
 *  must not disagree about whether CI is green on the same pull request. */
export function rollupState(rollup: unknown): 'PASS' | 'FAIL' | 'PENDING' | null {
  if (!Array.isArray(rollup) || rollup.length === 0) return null;
  const statuses = rollup.map((c: any) => (c.conclusion ?? c.status ?? '').toUpperCase());
  if (statuses.some((s: string) => s === 'FAILURE' || s === 'ERROR' || s === 'CANCELLED')) return 'FAIL';
  if (statuses.some((s: string) => s === 'PENDING' || s === 'QUEUED' || s === 'IN_PROGRESS' || s === 'WAITING')) return 'PENDING';
  if (statuses.every((s: string) => s === 'SUCCESS' || s === 'NEUTRAL' || s === 'SKIPPED')) return 'PASS';
  return null;
}

function buildGitStatus(
  { branch, status, aheadBehind }: { branch: string; status: string; aheadBehind: string },
): GitStatusValue {
  const abParts = aheadBehind.split('\t');
  return {
    branch,
    detached: false,
    dirty: status.length > 0,
    ahead: parseInt(abParts[1] ?? '0', 10) || 0,
    behind: parseInt(abParts[0] ?? '0', 10) || 0,
  };
}

const PKG_VERSION: string = (() => {
  try { return JSON.parse(readFileSync(nodePath.join(__dirname, '..', 'package.json'), 'utf-8')).version; }
  catch { return 'unknown'; }
})();
const PREFERENCES_PATH = nodePath.join(configDir(), 'preferences.json');

function loadPreferences(): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(PREFERENCES_PATH, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] =>
      typeof entry[0] === 'string' && typeof entry[1] === 'string'));
  } catch { return {}; }
}

/** Rolling backups of preferences.json, newest first. */
const PREFERENCES_BACKUPS = 5;
/** Days of daily snapshots to keep beside them. */
const PREFERENCES_DAILY_BACKUPS = 14;

/**
 * One snapshot per day, kept for a fortnight.
 *
 * The rolling five are written on every save, and something saves every couple
 * of seconds, so they only ever hold the last minute or two — by the time
 * anyone notices a profile has been damaged, all five already hold the damage.
 * A day-stamped copy is the one that is still standing an hour later. Written
 * once per day: the first save after midnight is the last good state of the
 * day before.
 */
function snapshotPreferencesDaily(): void {
  try {
    if (!existsSync(PREFERENCES_PATH)) return;
    const dir = nodePath.dirname(PREFERENCES_PATH);
    const base = nodePath.basename(PREFERENCES_PATH);
    const today = new Date().toISOString().slice(0, 10);
    const target = nodePath.join(dir, `${base}.${today}.bak`);
    if (existsSync(target)) return;
    copyFileSync(PREFERENCES_PATH, target);

    const daily = readdirSync(dir)
      .filter(name => name.startsWith(`${base}.`) && /\.\d{4}-\d{2}-\d{2}\.bak$/.test(name))
      .sort();
    for (const name of daily.slice(0, Math.max(0, daily.length - PREFERENCES_DAILY_BACKUPS))) {
      unlinkSync(nodePath.join(dir, name));
    }
  } catch {
    // A failed backup must never block the write itself.
  }
}

/**
 * Rotate a copy of the current preferences aside before overwriting.
 *
 * The profile is shared by every client on this machine, and a single
 * misbehaving one can rewrite structural keys (workspace layouts, tab
 * assignments) in one PATCH. Because the save below is an atomic rename there
 * is otherwise no previous version left on disk to recover from. Keeping a few
 * generations makes that mistake undoable.
 */
function rotatePreferenceBackups(): void {
  snapshotPreferencesDaily();
  try {
    if (!existsSync(PREFERENCES_PATH)) return;
    for (let i = PREFERENCES_BACKUPS - 1; i >= 1; i--) {
      const from = `${PREFERENCES_PATH}.${i}.bak`;
      if (existsSync(from)) renameSync(from, `${PREFERENCES_PATH}.${i + 1}.bak`);
    }
    copyFileSync(PREFERENCES_PATH, `${PREFERENCES_PATH}.1.bak`);
  } catch {
    // A failed backup must never block the write itself.
  }
}

/**
 * Preference keys written by versions of the UI that no longer exist.
 *
 * Listed explicitly rather than inferred from what the code currently reads:
 * "no reference found" is a grep result, not a fact, and being wrong here
 * deletes someone's settings. Each of these was traced to the commit that
 * stopped using it.
 *
 * sheepit:cmd-history is the reason this exists at all — 962 KB of a 980 KB
 * profile, rewritten in full every time anyone dragged a splitter, for a
 * feature removed in a19760b.
 */
const RETIRED_PREFERENCE_KEYS = [
  'cmd-history',        // a19760b
  'compose-mode',       // a19760b
  'session-last-file',  // a19760b
  'session-tabs',       // a19760b
  'workspace-order',    // 8f54b12
];
/** Same, for the older dash-separated naming. */
const RETIRED_PREFERENCE_KEYS_DASH = ['panes', 'theme'];

/** Key families scoped to one session, which should not outlive it. */
const PER_SESSION_PREFIXES = ['files-tabs:'];

const PREFIXES = ['sheepit:', 'vipershell:'];
const DASH_PREFIXES = ['sheepit-', 'vipershell-'];

/**
 * Drop preferences nothing can read any more.
 *
 * Two kinds: keys retired with the feature that wrote them, and per-session
 * keys whose session is long gone. The second kind is why the profile grew
 * without bound — a shared blob has no idea when a session ends, so every
 * pane that ever opened a file left an entry behind for the life of the
 * machine.
 *
 * Nothing is written unless something is actually removed, and the previous
 * file survives as preferences.json.1.bak.
 */
/** Drop every preference scoped to one session. Called when it closes. */
export function dropSessionPreferences(sessionId: string): void {
  const values = loadPreferences();
  let removed = 0;
  for (const key of Object.keys(values)) {
    for (const prefix of PER_SESSION_PREFIXES) {
      for (const base of PREFIXES) {
        if (key === base + prefix + sessionId) { delete values[key]; removed++; }
      }
    }
  }
  if (removed > 0) savePreferences(values);
}

export function pruneStalePreferences(liveSessionIds: Set<string>, log?: (m: string) => void): void {
  const values = loadPreferences();
  const before = Object.keys(values).length;
  if (before === 0) return;

  let freed = 0;
  for (const key of Object.keys(values)) {
    const retired =
      PREFIXES.some(p => RETIRED_PREFERENCE_KEYS.includes(key.slice(p.length)) && key.startsWith(p)) ||
      DASH_PREFIXES.some(p => RETIRED_PREFERENCE_KEYS_DASH.includes(key.slice(p.length)) && key.startsWith(p));

    let orphaned = false;
    for (const prefix of PER_SESSION_PREFIXES) {
      for (const base of PREFIXES) {
        const full = base + prefix;
        if (!key.startsWith(full)) continue;
        const sessionId = key.slice(full.length);
        if (sessionId && !liveSessionIds.has(sessionId)) orphaned = true;
      }
    }

    if (retired || orphaned) {
      freed += values[key]!.length;
      delete values[key];
    }
  }

  const removed = before - Object.keys(values).length;
  if (removed === 0) return;
  savePreferences(values);
  log?.(`Pruned ${removed} stale preference key(s), ${Math.round(freed / 1024)}KB (previous file kept as preferences.json.1.bak)`);
}

function savePreferences(values: Record<string, string>): void {
  mkdirSync(nodePath.dirname(PREFERENCES_PATH), { recursive: true });
  rotatePreferenceBackups();
  const tempPath = `${PREFERENCES_PATH}.tmp`;
  writeFileSync(tempPath, JSON.stringify(values, null, 2) + '\n', 'utf8');
  renameSync(tempPath, PREFERENCES_PATH);
}

/** Expand a leading `~` to the user's home directory. Shared with server.ts,
 *  which resolves the same user-supplied paths for WebSocket file watches. */
export function expandHomePath(p: string): string {
  if (p.startsWith('~/')) return nodePath.join(os.homedir(), p.slice(2));
  return p === '~' ? os.homedir() : p;
}

export function createApiRouter(bridge: DirectBridge, logBuffer: LogBuffer, ai: AIService): Router {
  ghLog = (msg) => logBuffer.log('INFO', msg);
  const router = Router();

  router.get('/preferences', (_req, res) => {
    res.json({ values: loadPreferences() });
  });

  /**
   * Write some preference keys and tell every other client what moved.
   *
   * The broadcast is what keeps a second browser from believing the profile it
   * read when it started. Without it each client edits its own snapshot and
   * the last one to write wins, which is how the same pen ended up standing in
   * two different fields in two browsers.
   */
  router.patch('/preferences', (req, res) => {
    const body = req.body as { values?: unknown; origin?: unknown };
    const supplied = body?.values;
    const origin = typeof body?.origin === 'string' ? body.origin : undefined;
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) {
      return res.status(400).json({ error: 'Expected a preference values object' });
    }
    const current = loadPreferences();
    for (const [key, value] of Object.entries(supplied as Record<string, unknown>)) {
      // Every stored preference is namespaced `sheepit:` (or the older
      // `sheepit-` spelling), so anything else is not ours to persist.
      if (!key.startsWith('sheepit') || key.length > 200 || typeof value !== 'string' || value.length > 1_000_000) {
        return res.status(400).json({ error: 'Invalid preference value' });
      }
      if (value === '') delete current[key]; else current[key] = value;
    }
    try {
      savePreferences(current);
      // Only the keys that changed: a client merges a patch, and shipping the
      // whole profile on every keystroke-sized write would be the blob again.
      bridge.pubsub.publish('__sessions__', {
        type: 'preferences',
        values: supplied as Record<string, string>,
        origin,
      });
      res.json({ values: current });
    } catch (error) {
      res.status(500).json({ error: String(error) });
    }
  });

  /** Get a session's working directory path (replaces tmux display-message) */
  function getSessionCwd(sessionId: string): string {
    const sessions = bridge.getCachedSessions();
    return sessions.find(s => s.id === sessionId)?.path ?? os.homedir();
  }

  router.get('/version', (_req, res) => {
    res.json({ version: PKG_VERSION });
  });

  router.get('/sessions', async (_req, res) => {
    try {
      const sessions = await bridge.listSessions();
      res.json(sessions);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.get('/sessions/git-roots', async (_req, res) => {
    try {
      const sessions = await bridge.listSessions();
      const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const entries = await Promise.all(sessions.map(async (s) => {
        try {
          const { stdout: pathOut } = await execAsync(
            `echo ${sh(s.path ?? '')}`
          );
          const cwd = pathOut.trim();
          if (!cwd) return [s.id, null];
          const { stdout } = await execAsync(`git -C ${sh(cwd)} rev-parse --git-common-dir 2>/dev/null`);
          const commonDir = stdout.trim();
          if (!commonDir) return [s.id, null];
          // --git-common-dir can be relative (e.g. ".git") for the main worktree
          const absCommonDir = commonDir.startsWith('/') ? commonDir : nodePath.join(cwd, commonDir);
          return [s.id, absCommonDir];
        } catch {
          return [s.id, null];
        }
      }));
      res.json(Object.fromEntries(entries));
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // The pane's own child processes — nothing else. This used to also report
  // machine-wide CPU and memory via systeminformation, which cost ~85ms of the
  // ~230ms per call and was rendered nowhere: the pane bar carries identity,
  // not telemetry, and the only figures drawn are the per-process ones below,
  // which come from `ps`. Polled once per visible pane, that was about a third
  // of a core spent computing numbers no one saw.
  router.get('/stats', async (req, res) => {
    try {
      const sessionId = req.query.session_id as string | undefined;

      let processes: { pid: number; name: string; cpu_percent: number; mem_mb: number }[] = [];
      if (sessionId) {
        const panePid = await bridge.getSessionPid(sessionId);
        if (panePid) {
          try {
            const isLinux = os.platform() === 'linux';
            const cmd = isLinux
              ? `ps -o pid=,comm=,pcpu=,rss= --ppid ${panePid} 2>/dev/null`
              : `ps -o pid=,comm=,pcpu=,rss= -p $(pgrep -P ${panePid} 2>/dev/null | tr '\\n' ',') 2>/dev/null`;
            const { stdout } = await execAsync(cmd);
            processes = stdout.trim().split('\n').filter(Boolean).map(line => {
              const parts = line.trim().split(/\s+/);
              return {
                pid: parseInt(parts[0]!, 10),
                name: parts[1] ?? '',
                cpu_percent: parseFloat(parts[2] ?? '0'),
                mem_mb: parseInt(parts[3] ?? '0', 10) / 1024,
              };
            }).filter(p => !isNaN(p.pid));
          } catch { /* ignore */ }
        }
      }

      res.json({ processes });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.delete('/stats/process/:pid', async (req, res) => {
    try {
      const pid = parseInt(req.params.pid, 10);
      if (isNaN(pid) || pid <= 1) return res.status(400).json({ error: 'Invalid PID' });
      process.kill(pid, 'SIGTERM');
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // ── UI performance snapshots ───────────────────────────────────────────────
  // ui/src/perf.ts posts one every 10s. Kept in memory for an hour, which is
  // the whole point: a bottleneck in real daily use has to be readable after
  // the fact, by a `curl`, rather than only in a profiling session somebody sat
  // down to run. Not persisted — a server restart losing them is fine, since
  // what matters is the session you are in.
  router.post('/perf', (req, res) => {
    const snap = req.body;
    if (!snap || typeof snap !== 'object') return res.status(400).json({ error: 'not a snapshot' });
    perfSnapshots.push(snap);
    while (perfSnapshots.length > PERF_KEEP) perfSnapshots.shift();
    res.json({ ok: true });
  });

  // Cleared deliberately, to measure a fix: the point of comparing before and
  // after is that the history holds one of them and not both.
  router.delete('/perf', (_req, res) => {
    const had = perfSnapshots.length;
    perfSnapshots.length = 0;
    res.json({ cleared: had });
  });

  // `?spans=1` folds every window's spans and counts together, worst total
  // first — the one view that answers "what is slow", rather than 360 windows
  // of raw numbers to read by eye.
  router.get('/perf', (req, res) => {
    if (!req.query.spans) return res.json({ kept: perfSnapshots.length, snapshots: perfSnapshots });
    // `?minutes=` folds only what happened recently. Without it the fold covers
    // the whole retained hour, which is right for "what is this app like" and
    // wrong for "did that change help" — an hour of pre-fix windows drowns ten
    // minutes of post-fix ones, and a watchdog reading the whole hour reports a
    // regression that was fixed forty minutes ago.
    const minutes = Number(req.query.minutes ?? 0);
    const recent = minutes > 0
      ? perfSnapshots.filter(s => s.at >= Date.now() - minutes * 60_000)
      : perfSnapshots;
    res.json(foldPerf(recent, String(req.query.shell ?? ''), String(req.query.page ?? '')));
  });

  router.get('/diagnostics', (_req, res) => {
    try {
      const diag = bridge.diagnostics();
      const uptime = process.uptime();
      res.json({ ...diag, uptimeSeconds: uptime });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.post('/pick-directory', async (_req, res) => {
    try {
      if (os.platform() !== 'darwin') return res.json({ path: null });
      const { stdout } = await execAsync(
        `osascript -e 'POSIX path of (choose folder with prompt "Choose a directory")' 2>/dev/null`
      );
      const path = stdout.trim().replace(/\/$/, '') || null;
      res.json({ path });
    } catch {
      res.json({ path: null });
    }
  });

  router.get('/browse', (req, res) => {
    try {
      const raw = (req.query.path as string | undefined) ?? '~';
      const dir = expandHome(raw);
      const resolved = nodePath.resolve(dir);

      const entries = readdirSync(resolved, { withFileTypes: true });
      const dirs = entries
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => ({ name: e.name, path: nodePath.join(resolved, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));

      res.json({ path: resolved, parent: nodePath.dirname(resolved), dirs });
    } catch (e) {
      res.status(400).json({ error: String(e) });
    }
  });

  router.post('/sessions', async (req, res) => {
    try {
      const { path } = req.body as { path?: string };
      const sessionId = await bridge.createSession(path ?? undefined);
      res.json({ ok: true, session_id: sessionId });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e) });
    }
  });

  router.post('/sessions/:id/rename', async (req, res) => {
    try {
      const { name } = req.body as { name?: string };
      if (!name?.trim()) return res.status(400).json({ error: 'name required' });
      await bridge.renameSession(req.params.id, name.trim());
      // Bound to the agent's own name: the pane's Claude Code gets `/rename`.
      bridge.renameAgent(req.params.id, name.trim());
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /** A coding agent reporting its own state, driven by that agent's hooks.
   *
   *  Authoritative, and the reason it exists: inferring "finished" from output
   *  silence is late by design and fails outright for network-bound agents
   *  that print nothing and burn no CPU while they think.
   *
   *  Kept agent-agnostic on purpose — `source` distinguishes the reporter so
   *  Codex can post the same shapes through its own notify mechanism.
   */
  router.post('/sessions/:id/agent-state', (req, res) => {
    try {
      const { state, source, event, prompt, response, refs, transcriptPath, agentSessionId } = req.body as
        { state?: string; source?: string; event?: string; prompt?: string; response?: string; refs?: unknown;
          transcriptPath?: string; agentSessionId?: string };
      // Traced from here, before anything can reject it: a report that never
      // lands is precisely the case the trace exists for, and by the time the
      // bridge would log it that outcome is already gone.
      const trace = {
        endpoint: 'agent-state',
        sessionId: req.params.id,
        source: typeof source === 'string' ? source.slice(0, 32) : null,
        event: typeof event === 'string' ? event.slice(0, 32) : null,
        state: typeof state === 'string' ? state.slice(0, 32) : null,
        // Presence only — the text itself is a user's prompt and does not
        // belong in a panel anyone can leave open on a shared screen.
        turn: [
          typeof prompt === 'string' && prompt.trim() ? 'prompt' : null,
          typeof response === 'string' && response.trim() ? 'response' : null,
        ].filter(Boolean).join('+') || null,
        // Filled in below, once the references have been read out of the
        // report. Unlike the turn text these are safe to show: a PR number is
        // already on the pane bar.
        refs: null as string | null,
      };
      if (!state || !AGENT_STATES.includes(state as AgentState)) {
        recordHook({ ...trace, outcome: 'rejected', detail: `not a known state` });
        return res.status(400).json({ error: `state must be one of ${AGENT_STATES.join(', ')}` });
      }
      // A hook firing just after its pane closed is ordinary, not an error
      // worth logging loudly — but the caller should still know it missed.
      const ok = bridge.setAgentState(
        req.params.id,
        state as AgentState,
        `${source?.slice(0, 32) || 'unknown'}${event ? `/${String(event).slice(0, 32)}` : ''}`,
        {
          // Bounded here too: the endpoint is reachable by anything local, and
          // this text ends up in an LLM prompt.
          prompt: typeof prompt === 'string' ? prompt.slice(0, 4000) : undefined,
          response: typeof response === 'string' ? response.slice(0, 4000) : undefined,
        },
      );

      // PR/issue references, from what the agent reported and nothing else.
      //
      // Two sources, both hooks: `refs` is what post.sh grepped out of the
      // tool call and its result (a URL, or a `gh pr view 42` command line),
      // and the turn text is what the user and the model actually wrote. The
      // bare `#42` form is read from the turn only — in a tool result it is
      // far more often a colour, a comment or a line number than a PR.
      if (ok) {
        // Joined, not parsed one at a time: post.sh sends the fragments its
        // grep matched, so `--repo owner/name` arrives as its own string and
        // only means something next to the command it qualifies.
        const fromTools = extractPrRefs(
          (Array.isArray(refs) ? refs : [])
            .filter((r): r is string => typeof r === 'string')
            .slice(0, 20)
            .map(r => r.slice(0, 400))
            .join(' '),
        );
        const fromTurn = [prompt, response]
          .filter((t): t is string => typeof t === 'string' && t.length > 0)
          .flatMap(t => extractPrRefs(t.slice(0, 4000), { bare: true }));
        const found = [...fromTurn, ...fromTools];
        if (found.length) {
          trace.refs = found.slice(0, 3).map(r => `${r.kind}#${r.num}`).join(' ');
          bridge.addPrRefs(req.params.id, found);
        }

        // Where this agent's transcript lives, for search. Bounded, and the
        // path is allow-listed inside setAgentSession before anything opens
        // it — this endpoint is reachable by anything local.
        if (typeof transcriptPath === 'string' || typeof agentSessionId === 'string') {
          bridge.setAgentSession(req.params.id, {
            transcriptPath: typeof transcriptPath === 'string' ? transcriptPath.slice(0, 1024) : undefined,
            agentSessionId: typeof agentSessionId === 'string' ? agentSessionId.slice(0, 128) : undefined,
            source: typeof source === 'string' ? source.slice(0, 32) : undefined,
          });
        }
      }

      recordHook({ ...trace, outcome: ok ? 'ok' : 'unknown-session' });
      if (!ok) return res.status(404).json({ error: 'unknown session' });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /**
   * Every hook that reached us in the last hour, and what became of it.
   *
   * The one place to look when the answer to "is the plugin working" is not
   * obvious from the panes. Read it for what is *absent* as much as for what
   * is there: the agents do not name the same moments the same way, so an
   * event one of them never posts is the usual finding.
   */
  router.get('/hook-trace', (_req, res) => {
    res.json({ retentionMs: HOOK_TRACE_RETENTION_MS, entries: hookTrace() });
  });

  /** Which session owns this process? Used by agent hooks that have no
   *  SHEEPIT_SESSION_ID — panes created before it existed, or an agent
   *  started outside the shell we seeded. The caller sends its process
   *  ancestry, nearest first. */
  /** What the agent-state plugin is, and what each agent currently has. */
  router.get('/plugin', async (_req, res) => {
    try {
      res.json(await getPluginStatus());
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /**
   * Reinstall the plugin into every agent found, ignoring version equality.
   *
   * Startup installs only when the version differs, which is right for a
   * release and wrong for a checkout: editing `plugin/` does not move the
   * version, so the code on disk and the code the agent loads drift apart.
   * This is how you push the current one out without inventing a version.
   *
   * Slow by nature — it shells out to `claude` and `codex`, each up to a
   * minute — so it gets a generous window and the client shows a spinner.
   */
  router.post('/plugin/reinstall', async (_req, res) => {
    try {
      // installIntoClaude/installIntoCodex already log what they did, and the
      // response carries the verified after-state, so nothing to add here.
      res.json(await reinstallAgentPlugin());
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /**
   * `/clear` wiped this agent's context, so the session's name is now a lie.
   *
   * Fired by a SessionStart hook matched on `clear`, which is why nothing here
   * parses a payload: the matcher already decided, so the hook is a two-line
   * shell POST rather than a node process.
   */
  router.post('/sessions/:id/cleared', async (req, res) => {
    try {
      const { id } = req.params;
      const session = (await bridge.listSessions()).find(s => s.id === id);
      const trace = { endpoint: 'cleared', sessionId: id, source: null, event: 'SessionStart', state: null, turn: null, refs: null };
      if (!session) {
        recordHook({ ...trace, outcome: 'unknown-session' });
        return res.status(404).json({ error: 'no such session' });
      }
      recordHook({ ...trace, outcome: 'ok' });

      bridge.clearAgentTurn(id);
      bridge.markSessionFresh(id);
      // The old conversation is over, so the pointer to it has to go with it —
      // otherwise every reader of the transcript (the context count, ⌘K, the
      // Agent tab, the native view) keeps describing a conversation that was
      // just thrown away.
      bridge.clearAgentSession(id);

      // Never rename over a name a human chose — `/clear` wipes the agent's
      // context, not the user's intent for what this pane is called.
      const renamed = isRenameable(session.name, session.path, ai.assignedName(id));
      // A dash, not the directory's name: the pane bar already carries the cwd
      // under the title, and a cleared pane has no subject yet to be named
      // after. The agent writes one of its own within a turn or two.
      const cleared = CLEARED_SESSION_NAME;
      if (renamed) {
        ai.noteSessionCleared(id, cleared);
        await bridge.renameSession(id, cleared);
      }
      res.json({ ok: true, renamed, name: renamed ? cleared : session.name });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /**
   * A genuinely new agent session started in this pane.
   *
   * Same emptiness as after a `/clear`, but the name is left alone: a new
   * session's pane is still called after its directory, which is accurate and
   * more useful than announcing that it is empty. All this buys is the `fresh`
   * flag — which stops the namer christening the session after whatever
   * another plugin injected at startup, and lets the card show that the pane
   * is waiting for you rather than done with something.
   */
  router.post('/sessions/:id/fresh', (req, res) => {
    try {
      const { id } = req.params;
      const trace = { endpoint: 'fresh', sessionId: id, source: null, event: 'SessionStart', state: null, turn: null, refs: null };
      if (!bridge.hasSession(id)) {
        recordHook({ ...trace, outcome: 'unknown-session' });
        return res.status(404).json({ error: 'no such session' });
      }
      recordHook({ ...trace, outcome: 'ok' });
      bridge.clearAgentTurn(id);
      bridge.markSessionFresh(id);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.post('/sessions/resolve', (req, res) => {
    try {
      const { pids } = req.body as { pids?: unknown };
      if (!Array.isArray(pids) || pids.some(p => !Number.isInteger(p))) {
        return res.status(400).json({ error: 'pids must be an array of integers' });
      }
      const walked = pids.slice(0, 32) as number[];
      const sessionId = bridge.resolveSessionByPids(walked);
      // A failed resolve is the quietest failure in the whole chain: both
      // reporters exit 0 on it, so the hook that follows simply never happens.
      // Record the ancestry that missed — it is the only way to tell this
      // apart from a hook that was never wired.
      if (!sessionId) {
        recordHook({
          endpoint: 'resolve', sessionId: null, source: null, event: null, state: null, turn: null,
          refs: null, outcome: 'unresolved', detail: `pids ${walked.slice(0, 8).join(',')}`,
        });
        return res.status(404).json({ error: 'no session owns those pids' });
      }
      recordHook({
        endpoint: 'resolve', sessionId, source: null, event: null, state: null, turn: null, refs: null, outcome: 'ok',
      });
      res.json({ sessionId });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /**
   * What the agent in this pane has been asked to do.
   *
   * Read from the agent's own transcript — the rule that nothing reads the
   * terminal as text holds here as it does everywhere else.
   *
   * `null` means "no agent, or no transcript to read", which is a real answer
   * for a plain shell and for every Codex pane before its first turn. It is not
   * an error, and the pane says so in words rather than showing an empty list,
   * which would claim the agent had been asked nothing.
   *
   * Coalesced on the transcript path and its mtime: the file only changes when
   * the agent replies, so re-reading an unchanged one is pure waste — the same
   * trick `contextTokens` uses, which is why that one stats before it reads.
   */
  /**
   * What `/` can mean in this pane — for the native view's completion menu.
   *
   * Cached briefly: the menu asks on every open, and the answer is a directory
   * walk whose inputs change when somebody writes a skill, which is not often.
   */
  const slashCache = new Map<string, { at: number; value: unknown }>();
  router.get('/sessions/:id/slash-commands', async (req, res) => {
    try {
      const session = (await bridge.listSessions()).find(s => s.id === req.params.id);
      const cwd = session?.path ?? '';
      const hit = slashCache.get(cwd);
      if (hit && Date.now() - hit.at < 30_000) return res.json(hit.value);
      const value = { commands: listSlashCommands(cwd) };
      slashCache.set(cwd, { at: Date.now(), value });
      res.json(value);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.get('/sessions/:id/agent', async (req, res) => {
    try {
      const path = bridge.resolveAgentTranscript(req.params.id);
      if (!path) return res.json(null);
      let mtime = 0;
      try { mtime = statSync(path).mtimeMs; } catch { return res.json(null); }
      const info = await coalesced(agentInfoCache, `${path}:${mtime}`, () => readAgentInfo(path));
      res.json(info);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.get('/git/:sessionId', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.json(null);

      const value = await coalesced(gitStatus, cwd, async () => {
        const run = (cmd: string) => execAsync(cmd, { cwd }).then(r => r.stdout.trim()).catch(() => '');

        const [branch, status, aheadBehind] = await Promise.all([
          run('git rev-parse --abbrev-ref HEAD'),
          run('git status --short'),
          run('git rev-list --left-right --count @{u}...HEAD 2>/dev/null'),
        ]);

        if (!branch || branch === 'HEAD') {
          // Detached HEAD — try short hash
          const hash = await run('git rev-parse --short HEAD');
          if (!hash) return null;
          return { branch: hash, detached: true, dirty: status.length > 0, ahead: 0, behind: 0 };
        }
        return buildGitStatus({ branch, status, aheadBehind });
      });
      res.json(value);
    } catch {
      res.json(null);
    }
  });



  router.get('/git/:sessionId/github', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.json(null);

      // The branch's own pull request used to be looked up here with
      // `gh pr view` on every pane every 30s — ~45 calls a minute, a third of
      // them failing on branches with no PR. It is gone: the PR a pane is about
      // comes from its agent's hooks (`prRefs`). What is left is the
      // repository, which the chips need to build links.
      const slug = await repoSlug(cwd);
      const [owner, repo] = slug ? slug.split('/') : [];
      const value = slug ? { repoUrl: `https://github.com/${slug}`, owner, repo } : null;
      res.json(value);
    } catch {
      res.json(null);
    }
  });

  // ── The PR / issue browser ────────────────────────────────────────────────
  // Read-only, and deliberately not a GitHub client: `gh` on this machine is
  // already signed in, so there is no token to hold, no OAuth app to register
  // and no API of our own to keep in step with GitHub's. Every route here is
  // one `gh` call whose JSON is passed through.
  //
  // Both go through `githubItem` — these are live API round-trips against a
  // rate limit, and every pane of a pen polls for itself.

  /** A repository's labels, for the list's label filter. */
  router.get('/git/:sessionId/gh/labels', async (req, res) => {
    const cwd = getSessionCwd(req.params.sessionId);
    const repoQ = typeof req.query.repo === 'string' ? req.query.repo : '';
    const repo = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoQ) ? repoQ : null;
    if (!cwd) return res.json(null);
    const slug = repo ?? (await repoSlug(cwd));
    const labels = await ghCached(`labels ${slug ?? cwd}`, `${slug ?? cwd}#labels`, (v: unknown) => Array.isArray(v), async () => {
      try {
        const r = await ghExec(`gh label list${repo ? ` --repo '${repo}'` : ''} --limit 300 --json name,color,description`, { cwd, maxBuffer: 4 * 1024 * 1024 });
        return JSON.parse(r.stdout || '[]');
      } catch (e: any) {
        logBuffer.log('WARNING', `gh label list failed in ${cwd}: ${firstLine(e?.stderr) || e?.message}`);
        return null;
      }
    });
    res.json(labels);
  });

  router.get('/git/:sessionId/gh/list', async (req, res) => {
    try {
      const cwd = getSessionCwd(req.params.sessionId);
      if (!cwd) {
        logBuffer.log('WARNING', `gh list: session ${req.params.sessionId} has no directory, nothing to run gh in`);
        return res.json(null);
      }
      // Both are whitelisted rather than escaped — they are interpolated into
      // a command line, and a fixed set of words is a stronger guarantee than
      // quoting. `gh issue list` has no `merged` state, so an issue query for
      // it answers nothing instead of failing the whole call.
      const stateQ = String(req.query.state ?? 'open').toLowerCase();
      const state = ['open', 'closed', 'merged', 'all'].includes(stateQ) ? stateQ : 'open';
      const kindQ = String(req.query.kind ?? 'both').toLowerCase();
      const kind = ['pr', 'issue', 'both'].includes(kindQ) ? kindQ : 'both';
      // An explicit repository, for the GitHub panel: it lists repos you keep,
      // not the one this session happens to stand in. Checked against GitHub's
      // own name shape rather than escaped — it reaches a shell, and this
      // endpoint is reachable by anything that can reach sheepit (same rule as
      // the detail route below).
      const repoQ = typeof req.query.repo === 'string' ? req.query.repo : '';
      const repo = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoQ) ? repoQ : null;
      const repoArg = repo ? ` --repo '${repo}'` : '';
      // How many rows to fetch. `gh` has no offset, so "more" is the same
      // query with a bigger limit — it pages internally and hands back one
      // list. Refetching the rows already on screen is the price of not
      // maintaining a cursor for a list whose first page is what people read.
      // Labels, ANDed like github.com's filter. They reach a shell: quoted, and
      // anything with a quote or a control character is dropped, not escaped.
      const labels = (typeof req.query.labels === 'string' ? req.query.labels.split(',') : [])
        .map(l => l.trim()).filter(l => l && l.length <= 100 && !/['\x00-\x1f]/.test(l)).slice(0, 10);
      const labelArg = labels.map(l => ` --label '${l}'`).join('');
      const limitQ = Number(req.query.limit ?? 30);
      const limit = Number.isSafeInteger(limitQ) ? Math.min(300, Math.max(30, limitQ)) : 30;

      // Keyed on the repository, so every worktree of it shares one answer.
      // Falls back to the directory when there is no GitHub remote, or every
      // such directory would collide under one empty key.
      const slug = repo ?? (await repoSlug(cwd));
      const scope = slug ?? cwd;

      /* ── Search ────────────────────────────────────────────────────────────
         A query is GitHub's, not ours: it goes through exactly as typed. The
         one thing added is the repository, and only when the query names no
         scope of its own — that is what github.com's in-repo search box does
         with its prefilled `repo:owner/name`, and without it every search from
         a panel that is standing in a repository would search all of GitHub.

         The kind and state filters are deliberately NOT applied here. A search
         says `is:pr` or `state:closed` itself, and quietly appending ours
         would mean the box did not do what it says. */
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (q) {
        const scoped = slug && !/\b(repo|org|owner|user):/i.test(q) ? `repo:${slug} ${q}` : q;
        const searchKey = `${scope}#search#${scoped}#${limit}`;
        const found = await ghCached(
          `search "${scoped}"`, searchKey,
          (v: any) => !!v && (v.prs?.length > 0 || v.issues?.length > 0 || v.searchTotal === 0),
          async () => ({ ...(await ghSearch(scoped, limit, cwd)), state, kind, repo: slug, limit, q: scoped }),
        );
        if ((found as any)?.searchTotal == null) logBuffer.log('WARNING', `gh search failed: ${scoped}`);
        return res.json(found);
      }

      const key = `${scope}#list#${kind}#${state}#${limit}#${labels.join(',')}`;
      const listWork = async () => {
        // **`null` means the call failed; `[]` means there is nothing.**
        //
        // These were the same empty array, and the cost was a confident lie: a
        // `gh` that had hit its rate limit, lost the network or been logged
        // out rendered as "None." — the same thing a repository with no open
        // pull requests renders as — and the 30s cache then held that on
        // screen for half a minute. A list that cannot say "I don't know" will
        // eventually say something false instead.
        // A failure is logged with gh's own first line of stderr. It used to go
        // to /dev/null, so "it can't load issues" left nothing to read: the
        // pane said "could not reach GitHub" and the log said nothing at all.
        const run = (cmd: string) => ghExec(cmd, { cwd, maxBuffer: 8 * 1024 * 1024 })
          .then(r => r.stdout.trim())
          .catch((e: any) => {
            logBuffer.log('WARNING', `gh failed in ${cwd}: ${cmd.split(' --json')[0]} — ${firstLine(e?.stderr) || e?.message || 'no output'}`);
            return null;
          });
        // **Never ask a list for `statusCheckRollup`.** It is the check runs of
        // every row — measured on one repository: 0.73s and 9.7KB without it,
        // 10.1s and 633KB with it, for one word per row that the list then
        // reduces to a dot. On closed pull requests it does not merely cost
        // that, it fails: `gh` exits 1 with "unexpected end of JSON input", so
        // the half comes back `null`, is rightly refused by the cache, and
        // every later look pays the eleven seconds again. A list that is never
        // cacheable is a list that always loads.
        //
        // The detail view still shows checks, and should: `gh pr view` asks for
        // one pull request, where the rollup is affordable and is the whole
        // point of the panel.
        const wantPrs = kind !== 'issue';
        const wantIssues = kind !== 'pr' && state !== 'merged';
        // '[]' rather than '' for the half nobody asked for: that is a real
        // empty answer, and must not read as a failure.
        // The totals start with the lists, not after them: they do not depend
        // on the rows, and waiting cost a whole extra round trip (~0.5s).
        // With labels the repository-wide totals would be wrong, so none.
        const totalsPromise = slug && !labels.length ? ghTotals(slug, state, cwd) : Promise.resolve({ prTotal: null, issueTotal: null });
        const [prRaw, issueRaw] = await Promise.all([
          wantPrs
            ? run(`gh pr list${repoArg}${labelArg} --state ${state} --limit ${limit} --json number,title,author,state,isDraft,updatedAt,url,labels`)
            : Promise.resolve('[]'),
          wantIssues
            // `stateReason` is on the issue list and NOT on the pull request
            // one — pull requests have no such field, and asking for it would
            // exit non-zero and null the whole PR half. It is what tells a
            // resolved issue from an abandoned one, which is a colour here and
            // not a detail: closed-as-completed is done, not broken.
            ? run(`gh issue list${repoArg}${labelArg} --state ${state} --limit ${limit} --json number,title,author,state,stateReason,updatedAt,url,labels`)
            : Promise.resolve('[]'),
        ]);
        const parse = (raw: string | null, k: 'pr' | 'issue') => {
          if (raw === null) return null;
          try {
            const rows = JSON.parse(raw || '[]');
            if (!Array.isArray(rows)) return null;
            return rows.map(({ author, labels: ls, ...r }: any) => ({
              ...r, kind: k, author: author?.login ?? '',
              labels: Array.isArray(ls) ? ls.map((l: any) => ({ name: l.name, color: l.color })) : [],
            }));
          } catch { return null; }
        };
        // How many there are in total, which no `gh ... list` will say: it
        // returns rows, so counting them counts the limit. One GraphQL call
        // asks for the two `totalCount`s and nothing else — cheap, and the
        // only way a list of 30 can honestly say "30 of 214".
        const totals = await totalsPromise;

        // The repository this answer belongs to. The client keys its own cache
        // on it, and cannot know it before asking — so every answer says.
        const result = {
          prs: parse(prRaw, 'pr'), issues: parse(issueRaw, 'issue'),
          state, kind, repo: slug, limit, ...totals,
        };
        // Every row's detail, loaded behind the list — see warmItems.
        if (slug) void warmItems(slug, cwd, result);
        return result;
      };
      // Only the plain lists are kept warm; a label filter is a passing look.
      if (!labels.length) watchedLists.set(key, { seen: Date.now(), refresh: () => refreshInBackground(`list ${scope} ${kind}/${state}/${limit}`, key, listWork) });
      const value = await ghCached(`list ${scope} ${kind}/${state}/${limit}`, key, isGoodGh, listWork);
      // A failure is never cached. Holding one for 30s means the refresh button
      // returns the same failure it was pressed to clear, which reads as the
      // button being broken.
      if (!isGoodGh(value)) githubItem.cache.delete(key);
      res.json(value);
    } catch {
      res.json(null);
    }
  });

  /** Everything the GitHub view shows for one pull request or issue: the
   *  item, its diff, and what it links to. One definition, used by the item
   *  route and by the prefetcher that warms every row of a list — so a row
   *  clicked after the list loaded is a cache hit, whichever worktree asks. */
  // `known` is set when the kind is a fact rather than a hint — a row of a
  // list says what it is — and skips probing an issue as a pull request first,
  // which cost two failed `gh` calls per issue.
  const fetchItem = (num: number, slug: string | null, repo: string | null, cwd: string, known?: 'pr' | 'issue') => async () => {
    const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    const repoArg = repo ? ` --repo ${sh(repo)}` : '';

    // **The kind in the URL is a hint, not an answer.** Pull requests and
    // issues share one numbering sequence, so a bare `#448` typed into the
    // search says nothing about which it is — and neither does a
    // `/issues/N` link, which GitHub happily redirects to a PR.
    //
    // `gh pr view N` is the probe, because it succeeds ONLY for a pull
    // request: on an issue it fails with "Could not resolve to a
    // PullRequest with the number of N". `gh issue view N` answers for
    // BOTH, which makes it the right fallback and the wrong probe —
    // asking it first would label every pull request an issue and
    // silently drop its diff.
    // Started alongside the view, not after it. These are two independent
    // round trips — measured here at 1.40s for the view and 0.85s for the
    // diff — and waiting to learn it is a pull request before asking for
    // the diff simply added them together on every cold open.
    //
    // If the number turns out to be an issue this is thrown away, which
    // costs one cheap failed call; that is less than the second every pull
    // request was paying. It carries its own `catch`, so nothing is left
    // rejecting when nobody awaits it.
    const diffPromise = known === 'issue' ? Promise.resolve('') : ghExec(`gh pr diff ${num}${repoArg}`, { cwd, maxBuffer: 64 * 1024 * 1024 })
      .then(r => r.stdout)
      .catch(() => '');

    // Linked references, in parallel with both of the above — see
    // LINKED_QUERY for why this one call is GraphQL and the two beside it
    // are not. It carries its own `catch`: a repository with no GitHub
    // remote, or a token without the scope, loses the links and keeps the
    // pull request.
    const linkedPromise = (async (): Promise<LinkedRef[]> => {
      const [owner, name] = (slug ?? '').split('/');
      if (!owner || !name) return [];
      try {
        const { stdout } = await ghExec(
          `gh api graphql -f o=${sh(owner)} -f n=${sh(name)} -F num=${num} -f query=${sh(LINKED_QUERY)}`,
          { cwd, maxBuffer: 4 * 1024 * 1024 },
        );
        const node = JSON.parse(stdout)?.data?.repository?.issueOrPullRequest;
        if (!node) return [];
        // Which side answered decides what the nodes ARE: the issues a pull
        // request closes, or the pull requests that close an issue.
        const isPr = node.__typename === 'PullRequest';
        const nodes = isPr
          ? node.closingIssuesReferences?.nodes
          : node.closedByPullRequestsReferences?.nodes;
        return (Array.isArray(nodes) ? nodes : [])
          .filter((n: any) => Number.isSafeInteger(n?.number))
          .map((n: any) => ({
            kind: (isPr ? 'issue' : 'pr') as 'pr' | 'issue',
            number: n.number,
            title: n.title ?? '',
            state: String(n.state ?? '').toUpperCase(),
            // Null for a linked pull request, which has no such field.
            stateReason: n.stateReason ?? null,
            url: n.url ?? '',
          }));
      } catch { return []; }
    })();

    let it: any = null;
    let actual: 'pr' | 'issue' = 'pr';
    let reason = '';
    for (const k of known ? [known] : ['pr', 'issue'] as const) {
      try {
        const { stdout } = await ghExec(
          `gh ${k} view ${num}${repoArg} --json ${k === 'pr' ? PR_FIELDS : ISSUE_FIELDS}`,
          { cwd, maxBuffer: 8 * 1024 * 1024 },
        );
        it = JSON.parse(stdout);
        actual = k;
        break;
      } catch (e: any) {
        reason = firstLine(e?.stderr || e?.message);
      }
    }
    // The reason, not a bare null. "Could not resolve to a PullRequest",
    // "gh: command not found" and an expired token are three different
    // problems with three different fixes, and a pane that says only
    // "could not load" sends you off to guess which one you have.
    if (!it) {
      logBuffer.log('WARNING', `gh #${num} in ${repo ?? slug ?? cwd} failed: ${reason || 'GitHub did not answer'}`);
      return { error: reason || 'GitHub did not answer' };
    }

    // Only a PR has a diff, and it is the one output here with no natural
    // bound — so it is the only one that is capped.
    let diff = actual === 'pr' ? await diffPromise : '';
    let diffTruncated = false;
    if (diff.length > MAX_PR_DIFF) { diff = diff.slice(0, MAX_PR_DIFF); diffTruncated = true; }

    return {
      // What actually answered, so the pane draws the right mark and does
      // not sit waiting for a diff an issue will never have.
      kind: actual,
      // The repository it belongs to — the client keys its cache on it.
      repo: slug,
      number: it.number, title: it.title, body: it.body ?? '',
      state: it.state, stateReason: it.stateReason ?? null, isDraft: !!it.isDraft,
      author: it.author?.login ?? '', url: it.url,
      createdAt: it.createdAt, updatedAt: it.updatedAt, mergedAt: it.mergedAt ?? null,
      baseRefName: it.baseRefName ?? null, headRefName: it.headRefName ?? null,
      additions: it.additions ?? 0, deletions: it.deletions ?? 0, changedFiles: it.changedFiles ?? 0,
      reviewDecision: it.reviewDecision ?? null,
      checks: rollupState(it.statusCheckRollup),
      // The individual runs, so a red PR can say WHICH job is red and link
      // straight to it. The link leaves for the real browser — a CI log is
      // a live, JavaScript-driven page, and this pane renders none of that.
      // Two shapes arrive here: CheckRun (a GitHub Action) and
      // StatusContext (an external reporter), which name the same three
      // things differently.
      checkRuns: (Array.isArray(it.statusCheckRollup) ? it.statusCheckRollup : [])
        .slice(0, 40)
        .map((c: any) => ({
          name: c.name ?? c.context ?? '',
          workflow: c.workflowName ?? '',
          conclusion: (c.conclusion ?? c.state ?? c.status ?? '').toUpperCase(),
          url: c.detailsUrl ?? c.targetUrl ?? '',
        })),
      labels: (it.labels ?? []).map((l: any) => ({ name: l.name, color: l.color })),
      comments: (it.comments ?? []).map((c: any) => ({
        author: c.author?.login ?? '', body: c.body ?? '', createdAt: c.createdAt,
      })),
      // The issues this pull request closes, or the pull requests that
      // close this issue. The pane makes each one a button that opens it
      // here, so following a link never leaves for the browser.
      linked: await linkedPromise,
      diff, diffTruncated,
    };
  };

  /** Run a GitHub fetch behind the reader and store the answer if it is good.
   *  Joins a fetch already running for the same key rather than starting a
   *  second one. */
  const refreshInBackground = (what: string, key: string, work: () => Promise<unknown>): Promise<unknown> => {
    const running = githubItem.inFlight.get(key);
    if (running) return running;
    const t0 = Date.now();
    const p = work()
      .then(value => {
        const good = isGoodGh(value);
        if (good) githubItem.cache.set(key, { at: Date.now(), value });
        ghLog(`[gh] bg    ${what} — ${good ? '' : 'FAILED, '}${Date.now() - t0}ms`);
        return value;
      })
      .finally(() => { githubItem.inFlight.delete(key); });
    githubItem.inFlight.set(key, p);
    return p.catch(() => null);
  };

  /** Load the full detail of every row in a list, so opening one is a cache
   *  hit. Only rows worth it: never loaded, changed since (`updatedAt` moved),
   *  or a pull request whose checks are still running — CI finishing does not
   *  move `updatedAt`. Four at a time: each is three `gh` calls. */
  const warmItems = async (slug: string, cwd: string, list: { prs?: unknown; issues?: unknown }) => {
    const rows = [...(Array.isArray(list.prs) ? list.prs : []), ...(Array.isArray(list.issues) ? list.issues : [])] as { number: number; kind: 'pr' | 'issue'; updatedAt?: string }[];
    const todo = rows.filter(r => {
      const cached = githubItem.cache.get(`${slug}#ref#${r.number}`)?.value as { updatedAt?: string; checks?: string } | undefined;
      return !cached || cached.updatedAt !== r.updatedAt || cached.checks === 'PENDING';
    });
    if (todo.length === 0) return;
    ghLog(`[gh] warming ${todo.length} of ${rows.length} rows in ${slug}`);
    for (let i = 0; i < todo.length; i += 4) {
      await Promise.all(todo.slice(i, i + 4).map(r =>
        refreshInBackground(`${r.kind} #${r.number} ${slug}`, `${slug}#ref#${r.number}`, fetchItem(r.number, slug, slug, cwd, r.kind))));
    }
  };

  /** Lists somebody looked at recently, each with how to refresh it. Every
   *  GH_FRESH_MS the server refreshes them (and, through warmItems, whatever
   *  in them changed), so an open GitHub view is never more than that old and
   *  nobody waits for GitHub. Keyed on the repository, like everything here,
   *  so eight worktrees of one repo are one list refreshing, not eight. */
  const watchedLists = new Map<string, { seen: number; refresh: () => Promise<unknown> }>();
  // Short: an open GitHub view re-asks every 30s, which keeps its list watched.
  const WATCH_MS = 5 * 60_000;
  setInterval(() => {
    const now = Date.now();
    for (const [key, w] of watchedLists) {
      if (now - w.seen > WATCH_MS) { watchedLists.delete(key); continue; }
      void w.refresh();
    }
  }, GH_FRESH_MS).unref();

  router.get('/git/:sessionId/gh/:kind/:num', async (req, res) => {
    try {
      const { kind } = req.params;
      const num = Number(req.params.num);
      if (kind !== 'pr' && kind !== 'issue') return res.status(400).json({ error: 'bad kind' });
      if (!Number.isSafeInteger(num) || num <= 0) return res.status(400).json({ error: 'bad number' });
      // `repo` reaches a shell, and a reference can name any repository — so it
      // is checked against GitHub's own name shape rather than merely escaped.
      // This endpoint is reachable by anything that can reach sheepit.
      const repoQ = typeof req.query.repo === 'string' ? req.query.repo : '';
      const repo = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repoQ) ? repoQ : null;
      const cwd = getSessionCwd(req.params.sessionId);
      if (!cwd) {
        logBuffer.log('WARNING', `gh ${kind} #${num}: session ${req.params.sessionId} has no directory, nothing to run gh in`);
        return res.json(null);
      }

      // Not keyed on the requested kind: both kinds of request for one number
      // resolve to the same thing, so keying on it would fetch it twice. Keyed
      // on the repository rather than the directory for the same reason the
      // list is — and an explicit `?repo=` names one directly, so a link to
      // somebody else's PR is shared by every pane that opens it.
      const slug = repo ?? (await repoSlug(cwd));
      const scope = slug ?? cwd;
      const key = `${scope}#ref#${num}`;
      const value = await ghCached(`${kind} #${num} ${scope}`, key, isGoodGh, fetchItem(num, slug, repo, cwd));
      // A failure is never cached — the refresh button must be able to clear it.
      if (!isGoodGh(value)) githubItem.cache.delete(key);
      res.json(value);
    } catch (e: any) {
      res.json({ error: firstLine(e?.stderr || e?.message || e) || 'GitHub did not answer' });
    }
  });

  router.get('/git/:sessionId/worktrees', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.json([]);
      const { stdout: rootOut } = await execAsync(`git -C ${sh(cwd)} rev-parse --show-toplevel 2>/dev/null`);
      const gitRoot = rootOut.trim();
      if (!gitRoot) return res.json([]);
      const { stdout } = await execAsync(`git -C ${sh(gitRoot)} worktree list --porcelain 2>/dev/null`);
      // Parse porcelain output: blocks separated by blank lines
      const worktrees = stdout.trim().split(/\n\n+/).filter(Boolean).map(block => {
        const lines = block.split('\n');
        const path = lines.find(l => l.startsWith('worktree '))?.slice('worktree '.length) ?? '';
        const branch = lines.find(l => l.startsWith('branch '))?.slice('branch refs/heads/'.length) ?? null;
        const bare = lines.some(l => l === 'bare');
        const detached = lines.some(l => l === 'detached');
        return { path, branch, bare, detached };
      });
      res.json(worktrees);
    } catch {
      res.json([]);
    }
  });

  router.post('/git/:sessionId/worktree', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.status(400).json({ error: 'No session path' });
      const { stdout: rootOut } = await execAsync(`git -C ${sh(cwd)} rev-parse --show-toplevel 2>/dev/null`);
      const gitRoot = rootOut.trim();
      if (!gitRoot) return res.status(400).json({ error: 'Not a git repository' });
      const parentDir = nodePath.dirname(gitRoot);
      const repoName = nodePath.basename(gitRoot);

      // Explicit name → worktree dir `<repo>-<name>` on a new branch `<name>`.
      const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const name = rawName.replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/^[-/]+|[-/]+$/g, '');
      if (name) {
        const worktreePath = nodePath.join(parentDir, `${repoName}-${name.replace(/\//g, '-')}`);
        if (existsSync(worktreePath)) {
          return res.status(400).json({ error: `Path already exists: ${nodePath.basename(worktreePath)}` });
        }
        try {
          // New branch named after the worktree…
          await execAsync(`git -C ${sh(gitRoot)} worktree add -b ${sh(name)} ${sh(worktreePath)}`);
        } catch {
          // …or attach an existing branch of that name.
          await execAsync(`git -C ${sh(gitRoot)} worktree add ${sh(worktreePath)} ${sh(name)}`);
        }
        return res.json({ path: worktreePath });
      }

      // No name → auto-numbered fallback.
      let worktreePath = '';
      for (let i = 1; i <= 20; i++) {
        const candidate = nodePath.join(parentDir, `${repoName}-wt${i}`);
        if (!existsSync(candidate)) { worktreePath = candidate; break; }
      }
      if (!worktreePath) return res.status(400).json({ error: 'Could not find available worktree path' });
      await execAsync(`git -C ${sh(gitRoot)} worktree add ${sh(worktreePath)}`);
      res.json({ path: worktreePath });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Which repository a pane is in, and nothing else: one `git remote` read,
  // cached for five minutes. The client asks this *before* it asks for a list,
  // because the caches are keyed on `owner/repo` and until a new pane knows
  // that, it has nothing to look its repository's answer up under — so it
  // would fetch a list eight other panes already have.
  router.get('/git/:sessionId/repo', async (req, res) => {
    try {
      const cwd = getSessionCwd(req.params.sessionId);
      const t0 = Date.now();
      const repo = cwd ? await repoSlug(cwd) : null;
      logBuffer.log('INFO', `[gh] repo ${repo ?? cwd} — ${Date.now() - t0}ms`);
      res.json({ repo });
    } catch {
      res.json({ repo: null });
    }
  });

  /**
   * The GitHub repositories the flock is standing in, for the GitHub panel's
   * left column — "the ones you have open", without the panel asking once per
   * pane. Distinct slugs: eight worktrees of one project are one repository,
   * which is the same reason the gh caches are keyed on the slug.
   *
   * The cached session list, like `/search`: this is asked every time the
   * panel opens, and `listSessions()` does a machine-wide `ps` when its TTL
   * has lapsed. `repoSlug` is itself coalesced for five minutes, so the git
   * reads behind this are paid approximately never.
   */
  router.get('/github/repos', async (_req, res) => {
    try {
      const sessions = bridge.getCachedSessions().length
        ? bridge.getCachedSessions()
        : await bridge.listSessions();
      const slugs = await Promise.all(
        [...new Set(sessions.map(s => s.path).filter((p): p is string => !!p))].map(p => repoSlug(p)),
      );
      res.json({ repos: [...new Set(slugs.filter((x): x is string => !!x))].sort() });
    } catch {
      res.json({ repos: [] });
    }
  });

  router.get('/git/:sessionId/root', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.json({ root: null });
      const { stdout } = await execAsync(`git -C ${sh(cwd)} rev-parse --show-toplevel 2>/dev/null`);
      res.json({ root: stdout.trim() || null });
    } catch {
      res.json({ root: null });
    }
  });

  router.get('/git/:sessionId/diff', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const { mode, base, commit } = req.query as Record<string, string>;
      const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.type('text/plain').send('');

      const run = (cmd: string) => execAsync(cmd, { cwd, maxBuffer: 10 * 1024 * 1024 })
        .then(r => r.stdout)
        .catch((e: any) => e.stdout ?? '');

      // Single-file diff (used by the file viewer's content/diff toggle): the
      // working-tree changes for one path, falling back to a vs-empty diff for
      // a new/untracked file so it still shows as all-additions.
      const { path: filePath } = req.query as Record<string, string>;
      if (filePath) {
        let d = await git(cwd, ['diff', 'HEAD', '--', filePath]);
        if (!d && !looksBinary(nodePath.resolve(cwd, filePath))) {
          d = await git(cwd, ['diff', '--no-index', '--', '/dev/null', filePath]);
        }
        return res.type('text/plain; charset=utf-8').send(d);
      }

      let diff = '';
      if (mode === 'commit' && commit) {
        diff = await run(`git diff ${sh(commit)}^..${sh(commit)}`);
        // The very first commit in a repository has no `^`, so that diff is an
        // error and comes back empty — `git show` is what answers for it.
        if (!diff) diff = await run(`git show --format= --patch ${sh(commit)}`);
      } else if (mode === 'branch') {
        const baseBranch = base || 'origin/main';
        // Try the requested base; if it doesn't exist, fall back to HEAD
        diff = await run(`git diff ${sh(baseBranch)}`);
        if (!diff) {
          // Check if base ref exists — if not, show working tree diff instead
          const refExists = await run(`git rev-parse --verify ${sh(baseBranch)} 2>/dev/null`);
          if (!refExists) diff = await run('git diff HEAD');
        }
      } else {
        // Working tree: show tracked changes (staged + unstaged)
        diff = await run('git diff HEAD');
      }

      // For non-commit modes, append untracked files as synthetic diffs.
      //
      // Hot path for the working-tree view: this used to spawn TWO processes
      // per untracked file (`file --mime-encoding` + `git diff --no-index`)
      // sequentially, which cost ~1s+ on repos with dozens of untracked files.
      // Now we let `git diff --no-index` flag binaries itself ("Binary files
      // … differ") — so one spawn per file — and run them with bounded
      // concurrency instead of serially.
      //
      // **Bounded**, in files and in bytes. A repository with an un-ignored
      // `node_modules` has tens of thousands of untracked files (26,605 in one
      // real checkout), and diffing them all meant 26k git processes and the
      // whole tree's text in memory — every 5s, for as long as the view was
      // open. Past the cap the rest are simply not shown; nobody reads a diff
      // of node_modules.
      if (mode !== 'commit') {
        const untrackedOut = await run("git ls-files --others --exclude-standard");
        const untrackedFiles = untrackedOut.trim().split('\n').filter(Boolean).slice(0, MAX_UNTRACKED_DIFFS);
        const CONCURRENCY = 16;
        for (let i = 0; i < untrackedFiles.length && diff.length < MAX_DIFF_BYTES; i += CONCURRENCY) {
          const batch = untrackedFiles.slice(i, i + CONCURRENCY);
          const parts = await Promise.all(
            batch.map((file: string) => git(cwd, ['diff', '--no-index', '--', '/dev/null', file])),
          );
          for (const content of parts) {
            // git prints "Binary files …" instead of a textual diff for binaries.
            if (content && !/^Binary files /m.test(content)) diff += '\n' + content;
          }
        }
      }

      res.type('text/plain; charset=utf-8').send(diff);
    } catch {
      res.type('text/plain; charset=utf-8').send('');
    }
  });

  router.get('/git/:sessionId/log', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const { base, limit = '60' } = req.query as Record<string, string>;
      const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.json([]);

      const { full } = req.query as Record<string, string>;
      const baseRef = full ? '' : base ? `^${sh(base)}` : `^${sh('origin/main')}`;
      const { stdout } = await execAsync(
        `git -C ${sh(cwd)} log HEAD ${baseRef} --format="%H\x1f%h\x1f%s\x1f%an\x1f%ar\x1f%ad" --date=short -${limit} 2>/dev/null`
      );
      const commits = stdout.trim().split('\n').filter(Boolean).map(line => {
        const parts = line.split('\x1f');
        return { hash: parts[0]!, short: parts[1]!, subject: parts[2]!, author: parts[3]!, relDate: parts[4]!, date: parts[5]! };
      });
      res.json(commits);
    } catch {
      res.json([]);
    }
  });

  router.get('/sessions/:id/scrollback', (req, res) => {
    const sessionId = req.params.id;
    const scrollbackPath = bridge.getScrollbackPath(sessionId);
    if (!scrollbackPath || !existsSync(scrollbackPath)) {
      return res.status(404).type('text/plain').send('No scrollback log found for this session.');
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `inline; filename="${sessionId}.log"`);
    createReadStream(scrollbackPath).pipe(res);
  });

  router.get('/sessions/:id/history', async (req, res) => {
    const sessionId = req.params.id;
    try {
      const text = await bridge.snapshot(sessionId);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send(text);
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.get('/git/:sessionId/status', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.json({ files: {} });

      // Both at once: neither needs the other's answer, and outside a repo
      // the status call just comes back empty.
      const [top, out] = await Promise.all([
        git(cwd, ['rev-parse', '--show-toplevel']),
        git(cwd, ['status', '--porcelain']),
      ]);
      const root = top.trim();
      if (!root) return res.json({ files: {} });

      // NOT trimmed at the front. Porcelain's first two columns are the
      // index and the working tree, and an unstaged change leaves the first
      // one blank — so ` M path` trimmed to `M path`, and `slice(3)` then ate
      // the first letter of the path. The file whose name came back as
      // `indsight-system-evals/uv.lock` is a real one from this machine: only
      // ever the FIRST line, and only when its change was unstaged, which is
      // why it looked random.
      const statusOut = out.replace(/\n$/, '');
      res.json({ files: parsePorcelain(statusOut, root), root });
    } catch {
      res.json({ files: {} });
    }
  });

  // ── Notes ───────────────────────────────────────────────────────────────────

  const NOTES_DIR = notesDir();
  // Migrate old single-file notes to sheets dir
  const OLD_NOTES_PATH = nodePath.join(configDir(), 'notes.md');
  try {
    if (existsSync(OLD_NOTES_PATH)) {
      mkdirSync(NOTES_DIR, { recursive: true });
      const oldContent = readFileSync(OLD_NOTES_PATH, 'utf-8');
      if (oldContent.trim()) {
        const dest = nodePath.join(NOTES_DIR, 'notes.md');
        if (!existsSync(dest)) writeFileSync(dest, oldContent, 'utf-8');
      }
      unlinkSync(OLD_NOTES_PATH);
    }
  } catch { /* ignore migration errors */ }

  // Backwards compat: old single-file endpoint redirects to default sheet
  router.get('/notes', (_req, res) => {
    try {
      const p = nodePath.join(NOTES_DIR, 'notes.md');
      if (!existsSync(p)) return res.json({ content: '' });
      res.json({ content: readFileSync(p, 'utf-8') });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.put('/notes', (req, res) => {
    try {
      const { content } = req.body as { content?: string };
      if (content === undefined) return res.status(400).json({ error: 'Missing content' });
      mkdirSync(NOTES_DIR, { recursive: true });
      writeFileSync(nodePath.join(NOTES_DIR, 'notes.md'), content, 'utf-8');
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // List all note sheets
  router.get('/notes/sheets', (_req, res) => {
    try {
      mkdirSync(NOTES_DIR, { recursive: true });
      const files = readdirSync(NOTES_DIR).filter(f => f.endsWith('.md')).sort();
      if (files.length === 0) {
        // Create a default sheet
        writeFileSync(nodePath.join(NOTES_DIR, 'notes.md'), '', 'utf-8');
        files.push('notes.md');
      }
      res.json({ sheets: files.map(f => f.replace(/\.md$/, '')), dir: NOTES_DIR.replace(os.homedir(), '~') });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Read a sheet
  router.get('/notes/sheets/:name', (req, res) => {
    try {
      const name = req.params.name.replace(/[^a-zA-Z0-9_-]/g, '');
      const p = nodePath.join(NOTES_DIR, `${name}.md`);
      if (!existsSync(p)) return res.json({ content: '' });
      res.json({ content: readFileSync(p, 'utf-8') });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Write a sheet
  router.put('/notes/sheets/:name', (req, res) => {
    try {
      const name = req.params.name.replace(/[^a-zA-Z0-9_-]/g, '');
      const { content } = req.body as { content?: string };
      if (content === undefined) return res.status(400).json({ error: 'Missing content' });
      mkdirSync(NOTES_DIR, { recursive: true });
      writeFileSync(nodePath.join(NOTES_DIR, `${name}.md`), content, 'utf-8');
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Delete a sheet
  router.delete('/notes/sheets/:name', (req, res) => {
    try {
      const name = req.params.name.replace(/[^a-zA-Z0-9_-]/g, '');
      const p = nodePath.join(NOTES_DIR, `${name}.md`);
      if (existsSync(p)) unlinkSync(p);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // ── Filesystem browse ────────────────────────────────────────────────────────

  const expandHome = expandHomePath;

  // Live foreground-process working directory — used to resolve relative paths
  // an app (e.g. Claude Code) prints, against ITS cwd rather than the shell's
  // tracked path. Falls back to the session's tracked cwd.
  router.get('/fs/:sessionId/cwd', async (req, res) => {
    const { sessionId } = req.params;
    const fallback = getSessionCwd(sessionId);
    try {
      // A file click waits on this. The foreground lookup forks pgrep + lsof,
      // which scan every process: seconds on a loaded machine (5s seen with
      // ~1200 processes). The shell's OSC 7 folder is the same answer nearly
      // always, so don't wait long for the better one.
      const cwd = await Promise.race([
        bridge.getForegroundCwd(sessionId),
        new Promise<null>(resolve => setTimeout(resolve, 300, null)),
      ]);
      // `home` lets a clicked `~/…` path become a real one (a file:// page).
      res.json({ cwd: cwd || fallback, home: os.homedir() });
    } catch {
      res.json({ cwd: fallback, home: os.homedir() });
    }
  });

  router.get('/fs/:sessionId/browse', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const subpath = expandHome((req.query.path as string | undefined) ?? '');
      const cwd = getSessionCwd(sessionId);
      if (!cwd) return res.status(404).json({ error: 'Session not found' });

      const dir = subpath ? nodePath.resolve(cwd, subpath) : cwd;
      const entries = readdirSync(dir, { withFileTypes: true });
      const result = entries
        .map(e => {
          const fullPath = nodePath.join(dir, e.name);
          // stat, not the dirent: it follows symlinks, so a link to a folder
          // opens as a folder, and it gives the modified time the list sorts on.
          let isDir = e.isDirectory(), size = 0, mtime = 0;
          try { const st = statSync(fullPath); isDir = st.isDirectory(); size = isDir ? 0 : st.size; mtime = st.mtimeMs; } catch { /* broken link: keep the dirent's answer */ }
          return { name: e.name, isDir, path: fullPath, size, mtime };
        })
        .sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
      res.json({ cwd, dir, entries: result });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /**
   * Search the open panes: which one is working on this?
   *
   * Two halves. The facts — name, cwd, branch, the PR references the hooks
   * reported, the last few exchanges — are already in memory and are matched
   * without touching the disk. The other half is each agent's own transcript,
   * searched with the same bundled ripgrep the file search uses.
   *
   * What is NOT searched is the terminal. Scrollback is bytes to render, not a
   * source of facts (see "Nothing reads the terminal as text" in CLAUDE.md);
   * this reads what the agents recorded about the conversation.
   *
   * One row per pane, with the single best reason it matched — the palette
   * asks "which pane", so a pane that matches four ways is one answer.
   */
  router.get('/search', async (req, res) => {
    try {
      const query = parseQuery((req.query.q as string | undefined) ?? '');
      if (query.terms.length === 0) return res.json({ results: [] });

      // The cached list, not listSessions(): that one does a machine-wide `ps`
      // whenever its TTL has lapsed, and a keystroke is the last place to pay
      // for that — a blocked event loop is a keystroke that has not reached
      // the PTY yet. The cache is refreshed every 2s by discoverSessions, and
      // two-second-old names and branches are fine for a search. It is empty
      // only in the first seconds after a server start, where the real list is
      // worth the one call.
      const sessions = bridge.getCachedSessions().length
        ? bridge.getCachedSessions()
        : await bridge.listSessions();

      interface Hit {
        sessionId: string; group: MatchGroup; source: string; snippet: string;
        score: number; matchCount: number; at?: number; highlight: string[];
      }
      // Keyed by session AND group: results are shown under "you said" and
      // "agent said", and a pane that matched in both belongs in both. Within
      // one group it is still one row — the question is which sheep.
      const hits = new Map<string, Hit>();
      const key = (sessionId: string, group: MatchGroup) => `${sessionId}\u0000${group}`;
      const offer = (hit: Hit) => {
        const k = key(hit.sessionId, hit.group);
        const prev = hits.get(k);
        if (!prev) hits.set(k, hit);
        else if (prev.score < hit.score) hits.set(k, { ...hit, matchCount: prev.matchCount + hit.matchCount });
        else hits.set(k, { ...prev, matchCount: prev.matchCount + hit.matchCount });
      };

      // 1. The facts. Free, and the answer for most queries.
      for (const s of sessions) {
        const matches = matchFactsAll(
          { id: s.id, name: s.name, path: s.path, gitBranch: s.gitBranch, prRefs: s.prRefs },
          bridge.getAgentTurns(s.id).map(t => ({ prompt: t.prompt, response: t.response, at: t.at })),
          query,
        );
        for (const [group, m] of Object.entries(bestPerGroup(matches))) {
          offer({
            sessionId: s.id, group: group as MatchGroup, source: m.source, snippet: m.snippet,
            score: m.score, matchCount: 1, at: m.at, highlight: query.terms,
          });
        }
      }

      // 2. The transcripts. One ripgrep over every pane's file rather than one
      //    per pane: 24 of them, ~100 MB, is 30-90ms as a single run.
      const files = new Map<string, string>();   // path -> sessionId
      for (const s of sessions) {
        const path = bridge.resolveAgentTranscript(s.id);
        // Two panes cannot share a transcript, but a stale record could point
        // two at one file; first writer wins and the other keeps its facts.
        if (path && !files.has(path)) files.set(path, s.id);
      }

      if (files.size > 0) {
        const pattern = transcriptPattern(query);
        type Said = { text: string; count: number; at?: number };
        // Per-file cap, not per-run: most matched lines are tool results and
        // attachments that transcriptLineText drops, so a small cap would let
        // discarded lines hide the real one further down the file.
        const args = [
          '--json', '--smart-case', '-F', '--max-filesize', '64M', '-m', '25',
          '--', pattern, ...files.keys(),
        ];
        // One entry per speaker per file: "you asked this pane about 3993" and
        // "this pane told me about 3993" are different answers, and the reader
        // is choosing between reading it and asking it.
        const perFile = new Map<string, Partial<Record<Speaker, Said>>>();
        await new Promise<void>((resolve) => {
          const child = spawn(rgPath, args);
          let buf = '';
          let done = false;
          const finish = () => { if (!done) { done = true; try { child.kill(); } catch {} resolve(); } };
          // Short on purpose: this runs on every keystroke, and a search that
          // arrives after you have typed the next letter is not an answer.
          const timer = setTimeout(finish, 2000);
          child.stdout.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            let nl: number;
            while ((nl = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              if (!line) continue;
              try {
                const ev = JSON.parse(line);
                if (ev.type !== 'match') continue;
                const file = ev.data.path?.text ?? '';
                const said = transcriptLineText(ev.data.lines?.text ?? '');
                if (!said) continue;
                // ripgrep searched the raw JSONL row, so the hit may be in a
                // uuid or a tool result rather than in what anyone said. A
                // snippet that does not contain the term reads as a wrong
                // answer, so such a line is not a match at all.
                if (!containsPattern(said.text, pattern)) continue;
                const bySpeaker = perFile.get(file) ?? {};
                const speaker = speakerOf(said.role);
                const prev = bySpeaker[speaker];
                // First one wins the snippet, the rest only add to the count:
                // ripgrep walks the file from the top, so the first is where
                // the subject came up rather than where it was repeated.
                if (!prev) bySpeaker[speaker] = { text: said.text, count: 1, at: said.at };
                else prev.count++;
                perFile.set(file, bySpeaker);
              } catch { /* not a line we can read */ }
            }
          });
          child.on('error', finish);
          child.on('close', () => { clearTimeout(timer); finish(); });
        });

        for (const [file, bySpeaker] of perFile) {
          const sessionId = files.get(file);
          if (!sessionId) continue;
          for (const [speaker, said] of Object.entries(bySpeaker) as [Speaker, Said][]) {
            offer({
              sessionId,
              group: speaker,
              source: 'transcript',
              // Centred on what ripgrep actually matched, not on the query's
              // words: for `pr 3993` that is the number, and highlighting "pr"
              // as a substring paints half of every "prompt" in the snippet.
              snippet: snippetAround(said.text, [pattern.toLowerCase()]),
              score: transcriptScore(speaker === 'you' ? 'user' : 'assistant', said.count),
              matchCount: said.count,
              at: said.at,
              highlight: [pattern],
            });
          }
        }
      }

      const results = [...hits.values()].sort((a, b) => b.score - a.score).slice(0, 40);
      res.json({ results });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.get('/fs/:sessionId/search', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const query = (req.query.q as string | undefined ?? '').trim();
      const glob  = (req.query.glob as string | undefined ?? '').trim();
      const dir   = (req.query.dir as string | undefined ?? '').trim();
      if (!query) return res.json({ results: [] });

      const sessionCwd = getSessionCwd(sessionId);
      if (!sessionCwd) return res.status(404).json({ error: 'Session not found' });

      // Scope the ripgrep run to `dir` when provided so users can search from
      // a subfolder. We resolve and require the dir exists (`statSync.isDirectory`)
      // — but we DON'T require it to live under sessionCwd: the file browser
      // can navigate anywhere the user has read access to, and search should
      // follow. Falling back to sessionCwd otherwise.
      let cwd = sessionCwd;
      if (dir) {
        try {
          const resolved = nodePath.resolve(dir);
          if (statSync(resolved).isDirectory()) cwd = resolved;
        } catch { /* fall through to sessionCwd */ }
      }

      const MAX_RESULTS = 500;
      const args = [
        '--json',
        '--smart-case',
        '--max-filesize', '1M',
        '--max-count', String(MAX_RESULTS),
        ...(glob ? ['-g', glob] : []),
        '--', query, '.',
      ];

      const results: { file: string; line: number; text: string }[] = [];
      await new Promise<void>((resolve) => {
        const child = spawn(rgPath, args, { cwd });
        let buf = '';
        let done = false;
        const finish = () => { if (!done) { done = true; try { child.kill(); } catch {} resolve(); } };
        const timer = setTimeout(finish, 10_000);

        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let nl: number;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const ev = JSON.parse(line);
              if (ev.type !== 'match') continue;
              const file = ev.data.path?.text ?? '';
              const lineNum = ev.data.line_number ?? 0;
              const text = ev.data.lines?.text?.replace(/\r?\n$/, '') ?? '';
              results.push({ file: file.replace(/^\.\//, ''), line: lineNum, text });
              if (results.length >= MAX_RESULTS) { finish(); return; }
            } catch { /* skip non-JSON line */ }
          }
        });
        child.on('error', finish);
        child.on('close', () => { clearTimeout(timer); finish(); });
      });

      res.json({ results, cwd });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.get('/fs/:sessionId/find', async (req, res) => {
    try {
      const { sessionId } = req.params;
      const query = (req.query.q as string | undefined ?? '').trim();
      const dir   = (req.query.dir as string | undefined ?? '').trim();
      if (!query) return res.json({ results: [] });

      const sessionCwd = getSessionCwd(sessionId);
      if (!sessionCwd) return res.status(404).json({ error: 'Session not found' });

      // Same scoping rule as /search — when `dir` is supplied, restrict the
      // filename-walk to that subtree so the user gets folder-local results.
      let cwd = sessionCwd;
      if (dir) {
        try {
          const resolved = nodePath.resolve(dir);
          if (statSync(resolved).isDirectory()) cwd = resolved;
        } catch { /* fall through to sessionCwd */ }
      }

      const MAX_RESULTS = 100;
      const needle = query.toLowerCase();
      const args = ['--files', '--hidden', '-g', '!.git'];

      const results: string[] = [];
      await new Promise<void>((resolve) => {
        const child = spawn(rgPath, args, { cwd });
        let buf = '';
        let done = false;
        const finish = () => { if (!done) { done = true; try { child.kill(); } catch {} resolve(); } };
        const timer = setTimeout(finish, 5_000);

        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let nl: number;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const file = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!file) continue;
            if (file.toLowerCase().includes(needle)) {
              results.push(file.replace(/^\.\//, ''));
              if (results.length >= MAX_RESULTS) { finish(); return; }
            }
          }
        });
        child.on('error', finish);
        child.on('close', () => { clearTimeout(timer); finish(); });
      });

      res.json({ results, cwd });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.post('/fs/upload', async (req, res) => {
    const dir = expandHome(req.query.dir as string | undefined ?? '');
    const name = req.query.name as string | undefined ?? '';
    if (!dir || !name) return res.status(400).json({ error: 'Missing dir or name' });
    const safeName = nodePath.basename(name);
    if (!safeName) return res.status(400).json({ error: 'Invalid filename' });
    const destPath = nodePath.join(dir, safeName);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      writeFileSync(destPath, Buffer.concat(chunks));
      res.json({ ok: true, path: destPath });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.post('/fs/write', (req, res) => {
    const filePath = expandHome(req.query.path as string | undefined ?? '');
    if (!filePath) return res.status(400).json({ error: 'Missing path' });
    try {
      const { content } = req.body as { content?: string };
      if (content === undefined) return res.status(400).json({ error: 'Missing content' });
      writeFileSync(filePath, content, 'utf-8');
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.post('/fs/mkdir', (req, res) => {
    const dirPath = expandHome(req.query.path as string | undefined ?? '');
    if (!dirPath) return res.status(400).json({ error: 'Missing path' });
    try {
      mkdirSync(dirPath, { recursive: true });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  router.delete('/fs/delete', (req, res) => {
    const filePath = expandHome(req.query.path as string | undefined ?? '');
    if (!filePath) return res.status(400).json({ error: 'Missing path' });
    if (!existsSync(filePath)) return res.status(404).json({ error: 'Not found' });
    try {
      rmSync(filePath, { recursive: false });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Open a file with the host OS default application (the machine running the
  // server, not the browser). sheepit is "your machine, anywhere", so this
  // surfaces a file in the host's native GUI app.
  router.post('/fs/open', (req, res) => {
    const filePath = expandHome(req.query.path as string | undefined ?? '');
    if (!filePath) return res.status(400).json({ error: 'Missing path' });
    if (!existsSync(filePath)) return res.status(404).json({ error: 'Not found' });
    const platform = process.platform;
    const [cmd, args] = platform === 'darwin' ? ['open', [filePath]]
      : platform === 'win32'                  ? ['cmd', ['/c', 'start', '', filePath]]
      :                                         ['xdg-open', [filePath]];
    const child = spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore' });
    let settled = false;
    child.on('error', (err) => { if (!settled) { settled = true; res.status(500).json({ error: String(err) }); } });
    child.on('spawn', () => { if (!settled) { settled = true; child.unref(); res.json({ ok: true }); } });
  });

  // Put the file itself on the host's clipboard, as Finder's ⌘C does, so it
  // pastes as a file into Finder, Slack, Mail… The path goes in argv, never
  // into the script text. macOS only: other systems have no one way to do it.
  router.post('/fs/copy', async (req, res) => {
    const filePath = expandHome(req.query.path as string | undefined ?? '');
    if (!filePath) return res.status(400).json({ error: 'Missing path' });
    if (!existsSync(filePath)) return res.status(404).json({ error: 'Not found' });
    if (process.platform !== 'darwin') return res.status(501).json({ error: 'Only on macOS' });
    try {
      await execFileAsync('osascript', ['-e', 'on run argv', '-e', 'set the clipboard to (POSIX file (item 1 of argv))', '-e', 'end run', nodePath.resolve(filePath)], { timeout: 5000 });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: String(e) }); }
  });

  // NOTE: the old `GET /fs/watch` SSE endpoint lived here. It was replaced by
  // `watch_file` / `unwatch_file` messages on the shared WebSocket (see
  // server.ts): one never-ending SSE stream per open file exhausted the
  // browser's ~6 HTTP/1.1 connections per host, which made every other request
  // to the origin hang and surfaced as "Failed to fetch" across the app.

  /**
   * TCP ports something is listening on: this pane's own processes first, then
   * everything else on the machine.
   *
   * The pane's list is what you want nine times in ten — the dev server the
   * agent just started — but a server you launched in another window is still
   * a thing you want to look at, and one `lsof` answers both.
   */
  router.get('/fs/:sessionId/ports', async (req, res) => {
    try {
      const panePid = await bridge.getSessionPid(req.params.sessionId);

      // Descendants of the pane, not just its children: `npm run dev` puts the
      // server two or three processes down.
      const mine = new Set<number>();
      if (panePid) {
        try {
          const { stdout } = await execAsync('ps -axo pid=,ppid=', { timeout: 5000 });
          const children = new Map<number, number[]>();
          for (const line of stdout.split('\n')) {
            const [pid, ppid] = line.trim().split(/\s+/).map(n => parseInt(n, 10));
            if (!pid || !ppid) continue;
            if (!children.has(ppid)) children.set(ppid, []);
            children.get(ppid)!.push(pid);
          }
          const queue = [panePid];
          while (queue.length) {
            const pid = queue.shift()!;
            for (const child of children.get(pid) ?? []) {
              if (mine.has(child)) continue;
              mine.add(child);
              queue.push(child);
            }
          }
        } catch { /* no ps, no ownership — the list below still works */ }
      }

      const own: { port: number; pid: number; name: string }[] = [];
      const others: { port: number; pid: number; name: string }[] = [];
      const seen = new Set<string>();
      try {
        const { stdout } = await execAsync('lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null', { timeout: 5000 });
        for (const line of stdout.split('\n').slice(1)) {
          const cols = line.trim().split(/\s+/);
          const name = cols[0], pid = parseInt(cols[1] ?? '', 10), addr = cols[8];
          if (!name || !pid || !addr) continue;
          const port = parseInt(addr.slice(addr.lastIndexOf(':') + 1), 10);
          if (!port) continue;
          // One row per port: lsof reports IPv4 and IPv6 bindings separately.
          const key = `${pid}:${port}`;
          if (seen.has(key)) continue;
          seen.add(key);
          // Not sheepit's own port: a chip for it would open sheepit inside
          // sheepit, which is the noise this list just finished removing.
          if (port === bridge.getListenPort()) continue;
          (mine.has(pid) ? own : others).push({ port, pid, name });
        }
      } catch { /* lsof missing or refused — an empty list is the honest answer */ }

      // Only what actually serves. Probed in parallel — a machine has dozens of
      // listeners, and asking them one at a time would take longer than the
      // panel is worth waiting for.
      const web = new Set<number>();
      await Promise.all(
        [...new Set([...own, ...others].map(l => l.port))]
          .map(async port => { if (await speaksHttp(port)) web.add(port); }),
      );

      const byPort = (a: { port: number }, b: { port: number }) => a.port - b.port;
      res.json({
        own: own.filter(l => web.has(l.port)).sort(byPort),
        others: others.filter(l => web.has(l.port)).sort(byPort),
      });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /** Whether the live browser can run here at all, and the port the pane
   *  should point it at for sheepit's own files — the browser runs on this
   *  machine, so it reaches them on loopback however far away the person
   *  looking at the pane is. */
  router.get('/browser/status', (_req, res) => {
    const binary = findBrowser();
    res.json({ available: binary !== null, binary, serverPort: bridge.getListenPort() });
  });

  /** Keep a screenshot the pane just took, and answer with where it went.
   *
   *  The path is the product here: it is copied to the clipboard so it can be
   *  pasted to an agent, which reads the file off disk. It lands in sheepit's
   *  own directory rather than the pane's cwd — see `screenshotsDir`. */
  router.post('/browser/screenshot', async (req, res) => {
    // The PNG arrives as the raw body, not as JSON: a full-page screenshot is
    // routinely larger than the 2 MB the JSON parser accepts, and base64 in a
    // field would make it a third larger again.
    const safeName = nodePath.basename((req.query.name as string | undefined) ?? '') || `page-${Date.now()}.png`;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const dir = screenshotsDir();
      mkdirSync(dir, { recursive: true });
      const destPath = nodePath.join(dir, safeName);
      writeFileSync(destPath, Buffer.concat(chunks));
      res.json({ ok: true, path: destPath });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  /**
   * One file's dates, for the header of whatever is showing it.
   *
   * `birthtime` is 0 on filesystems that keep none, and some report a
   * creation later than the last write, which is not a creation — either way
   * the client shows nothing rather than a date it would have to apologise
   * for. `readAt` is this call: when sheepit last went to the disk for it,
   * which is the only one of the three that is about us rather than the file.
   */
  router.get('/fs/stat', (req, res) => {
    try {
      const filePath = expandHome(req.query.path as string | undefined ?? '');
      if (!filePath) return res.status(400).json({ error: 'Missing path' });
      const st = statSync(filePath);
      const birthtime = st.birthtimeMs > 0 && st.birthtimeMs <= st.mtimeMs ? st.birthtimeMs : 0;
      res.json({ size: st.size, mtime: st.mtimeMs, birthtime, readAt: Date.now() });
    } catch (e) {
      res.status(404).json({ error: String(e) });
    }
  });

  router.get('/fs/raw', (req, res) => {
    const filePath = expandHome(req.query.path as string | undefined ?? '');
    if (!filePath) return res.status(400).send('Missing path');
    if (!existsSync(filePath)) return res.status(404).send('Not found');
    try {
      const stat = statSync(filePath);
      if (stat.isDirectory()) return res.status(400).send('Path is a directory');
      const ext = nodePath.extname(filePath).toLowerCase();
      const imageExts  = new Set(['.png','.jpg','.jpeg','.gif','.webp','.svg','.ico','.bmp']);
      const pdfExts    = new Set(['.pdf']);
      const videoExts  = new Set(['.mp4','.webm','.ogv','.mov','.m4v',
        // Sound, same reasons: the browser's <audio> is the player.
        '.mp3','.wav','.m4a','.aac','.ogg','.oga','.opus','.flac']);
      // Video goes out before the size cap, and is the one thing here exempt
      // from it: the cap protects the `readFileSync` below, which pulls a whole
      // file into memory, and a recording that is worth watching is megabytes
      // by definition. `sendFile` streams instead, and honours Range requests,
      // which is also what lets the player seek rather than only play from the
      // start. The browser's own <video> is the player — see FileView.
      if (videoExts.has(ext)) return res.sendFile(filePath);
      if (stat.size > 2 * 1024 * 1024) return res.status(413).send('File too large (> 2 MB)');
      if (imageExts.has(ext)) return res.sendFile(filePath);
      if (pdfExts.has(ext))   return res.sendFile(filePath);
      // Serve as plain text for source files
      res.type('text/plain; charset=utf-8').send(readFileSync(filePath, 'utf-8'));
    } catch (e) {
      res.status(500).send(String(e));
    }
  });

  // A file at a URL shaped like its path, for the browser pane: a page opened
  // here finds its own `clip.mp4` / `style.css` beside it, which a
  // `?path=` URL can't give it (relative links resolve against `/api/fs/`).
  // `sendFile` streams and honours Range, so video seeks.
  router.get('/fs/at/*', (req, res) => {
    const rest = (req.params as Record<string, string>)[0] ?? '';
    const filePath = rest.startsWith('~') ? expandHome(rest) : '/' + rest;
    res.sendFile(filePath, { dotfiles: 'allow' }, err => {
      if (err && !res.headersSent) res.status(404).send('Not found');
    });
  });

  router.get('/logs/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    for (const entry of logBuffer.entries()) {
      res.write(`data: ${JSON.stringify(entry)}\n\n`);
    }

    const unsub = logBuffer.subscribe((entry) => {
      res.write(`data: ${JSON.stringify(entry)}\n\n`);
    });

    req.on('close', () => unsub());
  });


  // ── AI Features ──────────────────────────────────────────────────────────────

  router.get('/ai/config', (_req, res) => {
    res.json(ai.getConfig());
  });

  router.post('/ai/config', (req, res) => {
    const body = req.body as Record<string, unknown>;
    const cfg = ai.getConfig();

    ai.saveConfig({
      autoNaming: body.autoNaming !== undefined ? Boolean(body.autoNaming) : cfg.autoNaming,
      autoNamingIntervalSecs: typeof body.autoNamingIntervalSecs === 'number'
        ? body.autoNamingIntervalSecs : cfg.autoNamingIntervalSecs,
      resumeAgents: body.resumeAgents !== undefined ? Boolean(body.resumeAgents) : cfg.resumeAgents,
    });

    ai.restart();
    res.json({ ok: true });
  });

  return router;
}
