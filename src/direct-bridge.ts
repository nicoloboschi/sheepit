/**
 * DirectBridge — terminal backend using a separate PTY daemon process.
 *
 * PTYs live in a detached daemon process (pty-daemon.ts) that survives
 * server restarts. The bridge communicates with the daemon over a unix
 * domain socket. Output is stored in a ring buffer for instant session
 * restore. The atomic subscribe pattern guarantees zero lost/duplicated output.
 */

import * as net from 'net';
import { spawn } from 'child_process';
import { promisify } from 'util';
import { exec } from 'child_process';
import { PubSub } from './pubsub.js';
import { config } from './config.js';
import type { BridgeMessage, Session } from './protocol.js';
import { mkdirSync, existsSync, writeFileSync, readFileSync, unlinkSync, readdirSync, statSync } from 'fs';
import { writeFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import { configDir, ringBuffersDir } from './paths.js';
import { SessionStore, isSafeSessionId, type StoredSession } from './session-store.js';
import { mergePrRefs, type PrRef } from './pr-refs.js';
import { isSearchableTranscript } from './search.js';
import { isInteractiveTranscript } from './agent-info.js';
import { logger } from './server.js';
import { readAiConfig, readContextTokens, type ContextUsage } from './ai.js';

const execAsync = promisify(exec);
const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Configuration ────────────────────────────────────────────────────────────

const CONFIG_DIR = configDir();
const RING_DIR = ringBuffersDir();
const RING_SIZE = 256 * 1024;

/** Protocol the PTY proxy must speak. See PROTOCOL_VERSION in pty-daemon.ts. */
const PROXY_PROTOCOL = 1;

/** Warm shells kept ready so a new session skips the shell + rc-file startup
 *  cost. The pool lives here rather than in the proxy: which shells to keep
 *  ready is policy, and policy that changes is exactly what used to force a
 *  proxy restart — and every proxy restart closes every session. */
const POOL_SIZE = (() => {
  const raw = process.env.SHEEPIT_SHELL_POOL_SIZE;
  if (raw === undefined) return 2;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 2;
})();
const POOL_SHELL = process.env.SHELL || 'bash';
const POOL_COLS = 120;
const POOL_ROWS = 40;
const POOL_PREFIX = 'pool-';


/** Coalescing window for persisting sticky-mode changes (see schedulePersist). */
const PERSIST_DEBOUNCE_MS = 1000;

/** How many exchanges we keep per session for naming.
 *
 *  Three: enough that a follow-up ("now do the same for codex") is read
 *  against what came before it, few enough that the namer's prompt stays
 *  small and the JSON on disk stays a few KB. */
const MAX_TURN_HISTORY = 3;

/** How long an agent-reported "busy" is trusted before the session is assumed
 *  idle again.
 *
 *  The report is authoritative but its delivery is not: a `kill -9`, a crashed
 *  agent or a hook that timed out means the matching "idle" never arrives, and
 *  since nothing else drives this flag any more, such a session would spin
 *  forever. An hour is far longer than any single model turn, so this only
 *  fires for a session whose agent genuinely went away. */
const AGENT_STATE_TTL_MS = 60 * 60_000;

/** How many external commands a background sweep may have in flight.
 *
 *  `child_process` spawning does synchronous fork/exec work on the main thread,
 *  so firing one per repo at once blocks the event loop — and a blocked loop is
 *  a keystroke that hasn't reached the PTY yet. Measured on a 25-repo, 34-session
 *  setup: the unbounded git sweep stalled the loop for up to 1.6 seconds. */
const EXEC_CONCURRENCY = 4;

/** How long per-session process stats (the CPU/mem chips) may go stale.
 *
 *  Deliberately decoupled from the 2s session-list publish: the list must stay
 *  responsive so a newly opened pane appears promptly, but the stats behind it
 *  need a `ps` of every process on the machine, which is the expensive part. */
const PROC_INFO_TTL_MS = 10_000;

/**
 * What to type into a restored pane to put its agent back.
 *
 * A shell only dies with the machine (see restoreSessions), and when it does
 * the pane comes back holding a bare `/bin/zsh -l` — the conversation the pane
 * was named for is still on disk, but somebody has to ask for it. `-c`
 * continues the most recent conversation in the pane's own directory, which is
 * the one that was running there.
 *
 * Only Claude Code is here. Every other agent sheepit detects either has no
 * "continue the last one" flag or spells it differently enough that guessing
 * would resume the wrong conversation, and a wrong resume is worse than a
 * prompt: the pane looks restored and is not.
 */
const AGENT_RESUME_COMMANDS: Record<string, string> = {
  claude: 'claude --dangerously-skip-permissions -c',
  // Pi files its sessions per directory, so `-c` continues the conversation
  // that was running *here* — the same guarantee Claude's `-c` gives, which is
  // the only reason either is safe to type into a restored pane.
  pi: 'pi -c',
};
/** Typed after `claude -c` for a pane that was mid-turn (see the restore).
 *  Single-quoted into a shell line, so it must hold no single quote. */
const CONTINUE_AFTER_RESTART = 'The computer restarted and this session was resumed. Continue where you left off: finish the task or goal you were working on, without waiting for me.';
// Deliberately NOT here: `codex resume --last` and `hermes --continue` both
// mean the most recent session on the machine, not the most recent one in this
// directory. A pane that comes back holding somebody else's work is worse than
// a pane that comes back holding a shell.

/** How quiet a restored shell must go before the resume command is typed, and
 *  the longest we wait for that quiet.
 *
 *  A fresh login shell runs the user's rc files, and a prompt drawn *after* the
 *  command lands is a prompt with half a command on it. Waiting for output to
 *  settle rather than for a fixed delay is what makes this work on a machine
 *  restoring twenty panes at once, where every shell starts slowly. The
 *  deadline is the backstop for a shell that never goes quiet on its own. */
const RESUME_SETTLE_MS = 700;
/** How long a discovered Pi transcript is trusted before the directory is read
 *  again. Long enough that the session list's own sweep costs nothing, short
 *  enough that a fresh `pi` in the same pane is picked up while you watch. */
const PI_DISCOVER_TTL_MS = 10_000;
const RESUME_DEADLINE_MS = 15_000;
/** How many restored shells start at once after a reboot. Each is a login
 *  shell sourcing rc files (nvm alone is seconds of CPU); starting ninety at
 *  once made every one of them take minutes. A slot frees when its shell goes
 *  quiet (the same settle the resume waits for). */
const RESTORE_CONCURRENCY = 4;

/** Run a background sweep's command at reduced scheduling priority.
 *
 *  These sweeps (ps / git / gh) are housekeeping: nothing waits on them, and
 *  they exist to keep sidebar chips fresh. On a machine loaded by the agents
 *  running *inside* sheepit — measured at load average 12–16, where even a
 *  raw `cat` echo showed a 200 ms p90 — letting them compete at normal priority
 *  with the PTYs and the browser is what turns housekeeping into input lag. */
const nice = (cmd: string) => `nice -n 10 ${cmd}`;

/** A state a coding agent reports about itself through its own hooks.
 *
 *  'waiting' is the one the output heuristics can never express: the agent is
 *  alive but blocked on the user (a permission prompt), which looks identical
 *  to "finished" from the outside — silent, no CPU.
 *  'unknown' clears the record and hands the session back to the heuristics. */
export type AgentState = 'busy' | 'idle' | 'waiting' | 'unknown';

/** Input that could answer a TUI prompt: a typed key, or a bare Escape. Escape
 *  sequences (focus, mouse, cursor reports, arrows) are the terminal talking. */
export function answersPrompt(data: string): boolean {
  return data === '\x1b' || !data.startsWith('\x1b');
}

/** The last exchange in a session, as reported by the agent itself.
 *
 *  What the user asked and what the agent answered is a far better basis for
 *  naming a session than its terminal output, which for a TUI agent is mostly
 *  spinners, footers and redraws. */
export interface AgentTurn {
  prompt?: string;
  response?: string;
  at: number;
}

/** Where a pane's agent keeps its own record of the conversation. */
export interface AgentSessionRef {
  /** Absolute path to the transcript, once known. */
  transcriptPath?: string;
  /** The agent's own session id. Codex's rollout filename ends in it, which is
   *  how its transcript is found. */
  agentSessionId?: string;
  /** Which agent reported it: `claude`, `codex`. */
  source?: string;
}

/** Find a Codex rollout by session id: `rollout-<timestamp>-<id>.jsonl`, filed
 *  under `<root>/YYYY/MM/DD/`. Walked newest-first, since a live session's
 *  rollout was written today or yesterday, and stopped at the first hit. */
export function findCodexRollout(root: string, agentSessionId: string): string | null {
  if (!/^[A-Za-z0-9-]{6,}$/.test(agentSessionId)) return null;   // never a path fragment
  const desc = (dir: string): string[] => {
    try { return readdirSync(dir).sort().reverse(); } catch { return []; }
  };
  for (const y of desc(root)) {
    for (const m of desc(join(root, y))) {
      for (const d of desc(join(root, y, m))) {
        const dir = join(root, y, m, d);
        for (const f of desc(dir)) {
          if (f.endsWith(`${agentSessionId}.jsonl`)) return join(dir, f);
        }
      }
    }
  }
  return null;
}

/**
 * Find Pi's transcript for a directory.
 *
 * Pi has no hooks, so nothing ever reports its path — but it files its
 * sessions per project, `<root>/<slug of cwd>/<ISO timestamp>_<id>.jsonl`, so
 * the directory is the key and the newest filename is the live session.
 *
 * The slug is matched on its letters and digits alone rather than by rebuilding
 * Pi's escaping (`--Users-me-dev-x--`): one `.` or space in a path and a
 * reconstructed slug is silently wrong, while a comparison that ignores the
 * punctuation cannot be. Filenames start with an ISO timestamp, so sorting
 * them is sorting by age.
 */
export function findPiSession(root: string, cwd: string): string | null {
  const key = (v: string): string => v.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const want = key(cwd);
  if (!want) return null;
  let dirs: string[];
  try { dirs = readdirSync(root); } catch { return null; }
  const dir = dirs.find(d => key(d) === want);
  if (!dir) return null;
  try {
    const files = readdirSync(join(root, dir)).filter(f => f.endsWith('.jsonl')).sort();
    const last = files[files.length - 1];
    return last ? join(root, dir, last) : null;
  } catch { return null; }
}

export const AGENT_STATES: readonly AgentState[] = ['busy', 'idle', 'waiting', 'unknown'];

/**
 * Fold one half-reported exchange into a session's turn history, newest first.
 *
 * Each hook carries half a pair: the prompt when the turn starts
 * (UserPromptSubmit), the response when it ends (Stop). So a prompt opens a
 * new exchange at the front, and a response completes the one already open —
 * unless nothing is open, which is how context injected by another plugin's
 * SessionStart hook arrives, and it gets an entry of its own rather than being
 * glued onto the previous user's question.
 */
/**
 * **A tool ping does not mean the question was answered.**
 *
 * `waiting` is the agent blocked on a person — a permission prompt. It used to
 * be cleared by the very next `busy`, on the reasoning that new work means the
 * prompt had been dealt with. That holds for one agent working alone and fails
 * completely the moment there are subagents: they go on calling tools while
 * the main thread sits on the approval, so the pane went back to busy within a
 * second or two and the one state the flock exists to show was gone.
 *
 * Measured off the hook trace on a real pane running five background agents:
 * `PermissionRequest -> waiting` at 09:34:39.230, wiped by `PreToolUse ->
 * busy` at 09:34:42.022; `Notification -> waiting` at 09:34:45.359, wiped 1.3s
 * later. What the person saw was a pane saying "working…" while the terminal
 * held *Do you want to proceed?*.
 *
 * So a plain busy ping cannot take it back. Three things can, and between them
 * they cover every way a prompt ends:
 *
 *  - **`idle`** — the turn finished, so whatever it was is over.
 *  - **a prompt** (`UserPromptSubmit`) — you asked for something new.
 *  - **typing into the pane** — answering it *is* typing, and it is the only
 *    signal there is, because the agent reports no event for it. `sendInput`
 *    reports `busy` from the source `typed`, which is the one busy report this
 *    lets past.
 *
 * @returns true when the pane should stay `waiting` and this report be treated
 *          as a refresh.
 */
export function keepsWaiting(
  current: AgentState | undefined,
  next: AgentState,
  hasPrompt: boolean,
  source: string,
): boolean {
  return current === 'waiting' && next === 'busy' && !hasPrompt && source !== 'typed';
}

export function appendAgentTurn(
  history: readonly AgentTurn[], turn: { prompt?: string; response?: string }, at: number,
): AgentTurn[] {
  const next = history.map(t => ({ ...t }));
  if (turn.prompt) {
    next.unshift({ prompt: turn.prompt, response: turn.response, at });
  } else if (turn.response !== undefined) {
    if (next[0] && next[0].response === undefined) {
      next[0].response = turn.response;
      next[0].at = at;
    } else {
      next.unshift({ response: turn.response, at });
    }
  }
  return next.slice(0, MAX_TURN_HISTORY);
}

/** A desktop notification an app asked the terminal to show. */
export interface TerminalNotification {
  /** Notification id, when the protocol carries one (OSC 99 chunks share it). */
  id: string;
  text: string;
  /** False while more chunks of the same notification are still coming. */
  done: boolean;
}

/** Pull desktop notifications out of a chunk of terminal output.
 *
 *  This is how coding agents say "I'm done" — explicitly, in-band, rather than
 *  us inferring it from CPU or output timing. They don't agree on a protocol,
 *  so all three in use here are handled:
 *
 *    OSC 9    Codex        ESC ] 9 ; <the model's closing message>     BEL
 *             Claude Code  ESC ] 9 ; Claude is waiting for your input  BEL
 *    OSC 99   opencode     kitty's protocol: ESC ] 99 ; <params> ; <payload> ST
 *    OSC 777  urxvt's      ESC ] 777 ; notify ; <title> ; <body>       BEL
 *
 *  OSC 9;4 shares a prefix with OSC 9 but means something else entirely — the
 *  ConEmu progress protocol — so it is filtered out here and reported by
 *  parseOscProgress instead. OSC 99 capability *queries* (`p=?`) are likewise
 *  not notifications; see parseKittyNotificationQuery.
 *
 *  Terminated by BEL or ST, since both appear in the wild. */
export function parseOscNotifications(data: string): TerminalNotification[] {
  const out: TerminalNotification[] = [];
  if (!data.includes('\x1b]')) return out;

  // OSC 9 — a bare message.
  if (data.includes('\x1b]9;')) {
    const re = /\x1b\]9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(data)) !== null) {
      const payload = m[1]!;
      if (payload.startsWith('4;')) continue; // progress, not a notification
      if (payload.trim()) out.push({ id: '', text: payload, done: true });
    }
  }

  // OSC 777 — `notify;<title>;<body>`; the body is the interesting half.
  if (data.includes('\x1b]777;')) {
    const re = /\x1b\]777;notify;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(data)) !== null) {
      const [title = '', ...rest] = m[1]!.split(';');
      const text = (rest.join(';') || title).trim();
      if (text) out.push({ id: '', text, done: true });
    }
  }

  // OSC 99 — kitty's: metadata `key=value` pairs joined by ':', then the
  // payload. `e=1` marks the payload base64, `d=0` means more chunks follow,
  // `p=` selects which part (title/body) this chunk carries.
  if (data.includes('\x1b]99;')) {
    const re = /\x1b\]99;([^;\x07\x1b]*);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(data)) !== null) {
      const params = new Map(
        m[1]!.split(':').filter(Boolean).map(kv => {
          const i = kv.indexOf('=');
          return i < 0 ? [kv, ''] as const : [kv.slice(0, i), kv.slice(i + 1)] as const;
        }),
      );
      if (params.get('p') === '?') continue; // capability query, not a notification
      let text = m[2]!;
      if (params.get('e') === '1') {
        try { text = Buffer.from(text, 'base64').toString('utf-8'); } catch { /* keep raw */ }
      }
      out.push({ id: params.get('i') ?? '', text, done: params.get('d') !== '0' });
    }
  }

  return out;
}

/** Reassemble OSC 9 / OSC 777 notifications across PTY reads.
 *
 * PTY output has no message boundaries: Codex's short OSC 9 completion notice
 * is usually one chunk, but it is valid for its introducer, payload, or BEL to
 * arrive separately. We already stream-reassemble kitty OSC 99 below; this
 * gives the other supported notification protocols the same guarantee. */
export function drainOscNotificationFrames(data: string, pending = ''): { frames: string[]; pending: string } {
  const combined = pending + data;
  const frames: string[] = [];
  let pos = 0;

  while (pos < combined.length) {
    const start = combined.indexOf('\x1b]', pos);
    if (start < 0) {
      // Preserve a possible split ESC introducer at the end of this read.
      return { frames, pending: combined.endsWith('\x1b') ? '\x1b' : '' };
    }
    const isOsc9 = combined.startsWith('\x1b]9;', start);
    const isOsc777 = combined.startsWith('\x1b]777;', start);
    if (!isOsc9 && !isOsc777) {
      const tail = combined.slice(start);
      // The protocol name itself can be split (for example `ESC ] 9` then
      // `; message BEL`), so retain only prefixes that could still become a
      // supported notification on the next PTY read.
      if ('\x1b]9;'.startsWith(tail) || '\x1b]777;'.startsWith(tail)) {
        return { frames, pending: tail };
      }
      pos = start + 2;
      continue;
    }

    const bel = combined.indexOf('\x07', start + 3);
    const st = combined.indexOf('\x1b\\', start + 3);
    const end = bel < 0 ? st : st < 0 ? bel : Math.min(bel, st);
    if (end < 0) return { frames, pending: combined.slice(start) };

    const terminatorLength = end === bel ? 1 : 2;
    frames.push(combined.slice(start, end + terminatorLength));
    pos = end + terminatorLength;
  }
  return { frames, pending: '' };
}

/** The notification id from a kitty capability query (`p=?`), if this chunk has
 *  one. Apps use it to ask whether the terminal supports OSC 99 notifications
 *  at all — opencode does this at startup and stays silent unless answered. */
export function parseKittyNotificationQuery(data: string): string | null {
  if (!data.includes('\x1b]99;')) return null;
  const m = /\x1b\]99;([^;\x07\x1b]*);[^\x07\x1b]*(?:\x07|\x1b\\)/.exec(data);
  if (!m) return null;
  const params = m[1]!.split(':').filter(Boolean);
  if (!params.some(kv => kv === 'p=?')) return null;
  const id = params.find(kv => kv.startsWith('i='));
  return id ? id.slice(2) : '';
}

/** Reply that advertises support for kitty desktop notifications.
 *
 *  Shaped to satisfy the querying app: opencode accepts any OSC 99 whose
 *  parameters echo back its `i=` and `p=?`. Answering is what makes it send
 *  notifications at all — and sheepit genuinely does support them now, in
 *  the sense that it turns them into sidebar highlights. */
export function kittyNotificationAck(id: string): string {
  return `\x1b]99;i=${id}:p=?;\x1b\\`;
}

/** Pull complete OSC 99 frames from a stream of PTY output.
 *
 * PTY reads have no escape-sequence boundaries: either half of the introducer,
 * the payload, or the two-byte ST terminator can arrive in a later read. Keep
 * only an incomplete OSC 99 frame (or a prefix of its introducer) for the next
 * read; all unrelated terminal output continues through the normal path. */
/** OSC 7 — the shell reporting its working directory as a file:// URL. */
const OSC7_RE = /\x1b\]7;file:\/\/[^/]*([^\x07\x1b]*?)(?:\x07|\x1b\\)/g;

/** Last cwd announced in this chunk, or null. Lives here rather than in the
 *  PTY proxy: cwd is a feature read off the byte stream, and the proxy should
 *  only be moving bytes. */
export function parseOsc7(data: string): string | null {
  let last: string | null = null;
  for (const m of data.matchAll(OSC7_RE)) {
    if (m[1]) {
      try { last = decodeURIComponent(m[1]); } catch { last = m[1]; }
    }
  }
  return last;
}

export function drainOsc99Frames(data: string, pending = ''): { frames: string[]; pending: string } {
  const input = pending + data;
  const frames: string[] = [];
  const introducer = '\x1b]99;';
  let offset = 0;

  while (true) {
    const start = input.indexOf(introducer, offset);
    if (start < 0) break;
    const bel = input.indexOf('\x07', start + introducer.length);
    const st = input.indexOf('\x1b\\', start + introducer.length);
    const end = bel < 0 ? st : st < 0 ? bel : Math.min(bel, st);
    if (end < 0) return { frames, pending: input.slice(start) };
    frames.push(input.slice(start, end + (end === st ? 2 : 1)));
    offset = end + (end === st ? 2 : 1);
  }

  // Retain a possibly fragmented ESC ] 99 ; introducer for the next read.
  const tail = input.slice(offset);
  for (let length = introducer.length - 1; length > 0; length--) {
    if (tail.endsWith(introducer.slice(0, length))) {
      return { frames, pending: tail.slice(-length) };
    }
  }
  return { frames, pending: '' };
}

/** OSC 9;4 progress state, if this chunk carried one. `true` = the app reports
 *  itself busy, `false` = it cleared progress. Claude Code drives this while it
 *  works; Codex does not, which is why it can't be the only signal. */
export function parseOscProgress(data: string): boolean | null {
  if (!data.includes('\x1b]9;4;')) return null;
  // The percentage field is often present but empty — `9;4;3;` is the shape
  // both agents actually emit, so `\d*` rather than `\d+`.
  const re = /\x1b\]9;4;(\d+)(?:;(\d*))?(?:\x07|\x1b\\)/g;
  let m: RegExpExecArray | null, last: boolean | null = null;
  while ((m = re.exec(data)) !== null) last = m[1] !== '0';
  return last;
}

/** Identify a coding agent from a process command line.
 *
 *  Only the first two argv tokens are considered — the interpreter and the
 *  script/binary it runs — and each is matched on its path, never on the rest
 *  of the arguments. Scanning the whole command line produced false positives
 *  the moment we started walking the full process tree: a session running
 *  `node -e "…isCodex…"`, or grepping for "claude", would flag itself as that
 *  agent. Two tokens is enough for both real shapes: `claude …` (direct binary)
 *  and `node …/bin/codex …` (wrapper script). */
export function detectAgentApp(args: string): 'claude' | 'codex' | 'opencode' | 'antigravity' | 'copilot' | 'grok' | 'cursor' | 'hermes' | 'pi' | null {
  const tokens = args.split(/\s+/, 2);
  for (const [index, token] of tokens.entries()) {
    if (!token) continue;
    const base = token.slice(token.lastIndexOf('/') + 1);
    if (base === 'claude' || base === 'claude-code' || token.includes('/claude/')) return 'claude';
    if (base === 'codex' || token.includes('/codex/') || token.includes('/codex-')) return 'codex';
    if (base === 'opencode' || token.includes('/opencode/')) return 'opencode';
    if (base === 'hermes' || token.includes('/hermes/')) return 'hermes';
    // `pi` is two letters, so it is matched as a whole basename only — a path
    // containing `/pi/` would claim half of python's site-packages.
    if (base === 'pi') return 'pi';
    if (base === 'agy' || base === 'antigravity' || token.includes('/antigravity-cli/')) return 'antigravity';
    if (base === 'copilot' || token.includes('/copilot/')) return 'copilot';
    if (base === 'grok' || base === 'grok-build' || token.includes('/grok-build/')) return 'grok';
    // Cursor's documented CLI executable is `agent`. Match that generic name
    // only as argv[0], while still accepting its explicit binary name/path.
    if ((index === 0 && base === 'agent') || base === 'cursor-agent' || token.includes('/cursor-agent/')) return 'cursor';
  }
  return null;
}

/** Environment handed to a session's shell so anything launched inside it can
 *  report back to this server.
 *
 *  This is what lets an agent say "session direct-42 just finished" instead of
 *  us inferring it from output silence. Hooks run as grandchildren of this
 *  shell, so the variables reach them by normal inheritance.
 *
 *  The URL carries the port because the server is configurable (config.ts) and
 *  a dev instance runs on a different one than production — a hook that
 *  assumed 4444 would report into the wrong server, or none. */
/** Escape a path for use inside a single-quoted shell context. */
export function shEscape(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

export function agentEnv(sessionId: string, port: number): Record<string, string> {
  return {
    SHEEPIT_SESSION_ID: sessionId,
    SHEEPIT_URL: `http://127.0.0.1:${port}`,
    // Claude Code's "How is Claude doing?" prompt waits on a keypress in the
    // TUI that the native view cannot draw or see, and eats the next key typed.
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
  };
}

/** Map with bounded concurrency, preserving input order in the result. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
const SOCKET_PATH = join(CONFIG_DIR, 'pty-daemon.sock');
const PID_FILE = join(CONFIG_DIR, 'pty-daemon.pid');

const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;


// ── Ring Buffer ──────────────────────────────────────────────────────────────

export class RingBuffer {
  private buf: Buffer;
  private pos = 0;
  private full = false;
  /** Bumped on every write. Lets periodic work (previews, disk flush) skip
   *  sessions that produced nothing since it last looked — most of them, most
   *  of the time. */
  version = 0;

  constructor(size: number) { this.buf = Buffer.alloc(size); }

  write(data: string): void {
    this.version++;
    const bytes = Buffer.from(data, 'utf-8');
    if (bytes.length >= this.buf.length) {
      bytes.copy(this.buf, 0, bytes.length - this.buf.length);
      this.pos = 0; this.full = true; return;
    }
    const space = this.buf.length - this.pos;
    if (bytes.length <= space) {
      bytes.copy(this.buf, this.pos);
      this.pos += bytes.length;
      if (this.pos === this.buf.length) { this.pos = 0; this.full = true; }
    } else {
      bytes.copy(this.buf, this.pos, 0, space);
      bytes.copy(this.buf, 0, space);
      this.pos = bytes.length - space;
      this.full = true;
    }
  }

  read(): string {
    if (!this.full) return this.buf.slice(0, this.pos).toString('utf-8');
    return Buffer.concat([this.buf.slice(this.pos), this.buf.slice(0, this.pos)]).toString('utf-8');
  }

  /** The most recent `maxBytes` of content. For callers that only need the tail
   *  (previews want two lines), this avoids concatenating and UTF-8-decoding the
   *  whole 256 KB buffer — doing that per session per second was the single
   *  biggest source of event-loop stalls, felt as input lag while typing.
   *  May clip a multi-byte character at the head; harmless for display. */
  readTail(maxBytes: number): string {
    const len = this.full ? this.buf.length : this.pos;
    const n = Math.min(maxBytes, len);
    if (n === 0) return '';
    const start = ((this.pos - n) % this.buf.length + this.buf.length) % this.buf.length;
    if (start + n <= this.buf.length) return this.buf.slice(start, start + n).toString('utf-8');
    const head = this.buf.length - start;
    return Buffer.concat([this.buf.slice(start), this.buf.slice(0, n - head)]).toString('utf-8');
  }

  /** Ordered bytes with no UTF-8 decode. Decoding a full 256 KB ring just to
   *  re-encode it on write is pure overhead — and a decode that starts
   *  mid-character corrupts the head, which writing the raw bytes avoids. */
  snapshotBytes(): Buffer {
    if (!this.full) return Buffer.from(this.buf.subarray(0, this.pos));
    return Buffer.concat([this.buf.subarray(this.pos), this.buf.subarray(0, this.pos)]);
  }

  saveTo(path: string): void { writeFileSync(path, this.snapshotBytes()); }
  loadFrom(path: string): void {
    if (!existsSync(path)) return;
    this.write(readFileSync(path, 'utf-8'));
  }
}

// ── Types ────────────────────────────────────────────────────────────────────

// DEC private modes that represent sticky terminal state an app sets ONCE (often
// before a client connects): alternate screen, mouse tracking, app-cursor keys,
// bracketed paste. We track these so a reconnect snapshot can restore them —
// otherwise full-screen apps (e.g. the updated Claude Code, vim, btop) lose
// alt-screen / mouse mode once their setup bytes roll off the ring buffer, which
// breaks scrolling and the mouse in the reconnected terminal.
const STICKY_PRIVATE_MODES = new Set([
  1,                       // DECCKM — application cursor keys
  47, 1047, 1048, 1049,    // alternate screen buffer
  1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016, // mouse tracking / encoding / focus
  2004,                    // bracketed paste
]);

/** Update `active` from DECSET (?Nh) / DECRST (?Nl) sequences in `data`.
 *  Returns true when the set actually changed, so callers can persist only on
 *  real transitions rather than on every chunk of output. */
function trackPrivateModes(active: Set<number>, data: string): boolean {
  const re = /\x1b\[\?([0-9;]+)([hl])/g;
  let m: RegExpExecArray | null;
  let changed = false;
  while ((m = re.exec(data)) !== null) {
    const enable = m[2] === 'h';
    for (const part of m[1]!.split(';')) {
      const n = parseInt(part, 10);
      if (!STICKY_PRIVATE_MODES.has(n)) continue;
      if (enable) { if (!active.has(n)) { active.add(n); changed = true; } }
      else if (active.delete(n)) changed = true;
    }
  }
  return changed;
}

// Subset of tracked modes we actually RE-ASSERT on reconnect. We deliberately
// exclude mouse-tracking / focus modes (1000/1002/1003/1004/1005/1006/1015/1016):
// replaying those re-arms the client's mouse handling from a ring-buffer scan
// that can be STALE (e.g. the app already exited to a shell, but its disable
// sequence rolled off the persisted ring). A stale mouse-on state makes the UI
// synthesize wheel reports that leak into the shell as literal `\x1b[<…M` text.
// Alt-screen, app-cursor-keys and bracketed paste are safe to restore and are
// what actually fix the reconnected terminal's rendering / scroll region. A live
// app re-arms its own mouse modes via the output stream, so we don't need to.
const REPLAY_PRIVATE_MODES = new Set([1, 47, 1047, 1048, 1049, 2004]);

/** Escape sequence that re-establishes the safe-to-replay sticky modes. Alt-screen
 *  is emitted first so replayed snapshot content lands in the alternate buffer. */
function privateModePrefix(active: Set<number>): string {
  const replay = [...active].filter(n => REPLAY_PRIVATE_MODES.has(n));
  if (replay.length === 0) return '';
  const isAlt = (n: number) => n === 47 || n === 1047 || n === 1049;
  const ordered = replay.sort((a, b) => (isAlt(a) ? 0 : 1) - (isAlt(b) ? 0 : 1));
  return ordered.map(n => `\x1b[?${n}h`).join('');
}

// Mouse / focus tracking is LIVE-interaction state, not snapshot state. A ring
// buffer can hold stale ENABLE sequences whose matching disable rolled off — a
// TUI that exited or was killed without resetting the terminal (observed in the
// wild: 29× `\x1b[?1003h` with zero disables left in the ring). Replaying the
// snapshot then re-arms xterm's mouse reporting at a plain shell prompt, so every
// mouse MOVE floods the shell with `\x1b[<…M` reports that echo as literal text.
// We force these modes OFF immediately after the replayed snapshot — UNLESS the
// ring shows an app still driving the mouse (see mouseModeTail). Forcing them
// off unconditionally left a reconnected Claude Code pane with mouse tracking
// dead in xterm, which is exactly the gate the wheel handler checks — so the
// wheel stopped scrolling the app, with no scrollback to fall back to either.
const MOUSE_FOCUS_MODES = [1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016];
const MOUSE_FOCUS_RESET = MOUSE_FOCUS_MODES.map(n => `\x1b[?${n}l`).join('');

/** Index of the last match of `re` in `s`, or -1. */
function lastIndexOfRe(s: string, re: RegExp): number {
  const g = new RegExp(re.source, 'g');
  let idx = -1, m: RegExpExecArray | null;
  while ((m = g.exec(s)) !== null) idx = m.index;
  return idx;
}

/** Bytes to append after the replayed snapshot to settle mouse/focus tracking.
 *
 *  Restoring mouse state is only safe when we can tell "stale on" (the app
 *  exited without resetting the terminal) from "really on". The ring answers
 *  that, and — unlike anything we hold in memory — it survives a server
 *  restart, so a reconnect after `tsx watch` reloads decides the same way:
 *
 *  `liveApp` (does the PTY have a child process right now?) is that answer, and
 *  unlike anything derived from the ring it can't be fooled: byte heuristics
 *  fail here because the markers aren't exclusive to shells — Claude Code emits
 *  `?2004h` too, so "prompt after the last mouse-enable" wrongly condemns a
 *  live pane. Gating on the alt-screen bit fails for the opposite reason: an
 *  app's one-time `?1049h` rolls off a busy ring within minutes. */
export function mouseModeTail(active: Set<number>, snapshot: string, liveApp: boolean): string {
  // No foreground process → the shell is at a prompt, where a leftover mouse-on
  // turns every mouse MOVE into literal `\x1b[<…M` text. Always force off.
  if (!liveApp) return MOUSE_FOCUS_RESET;
  // Something IS running. Restore exactly the modes it asked for: the tracked
  // set (persisted, so it survives a restart) with the ring replayed over it,
  // so a mode the app turned back OFF later in the window isn't resurrected.
  const effective = new Set(active);
  trackPrivateModes(effective, snapshot);
  const on = MOUSE_FOCUS_MODES.filter(n => effective.has(n));
  // A live app that never asked for the mouse (less, man) gets an explicit off:
  // the pane may be reconnecting onto a terminal that still has it armed.
  return on.length ? on.map(n => `\x1b[?${n}h`).join('') : MOUSE_FOCUS_RESET;
}

// Counterpart for the alternate screen buffer. Same staleness trap: the ring can
// hold a TUI's `?1049h` (enter alt-screen) while its matching exit rolled off —
// so replaying the snapshot drops the reconnected pane into a dead alt buffer
// showing a frozen frame of an app that already quit. We can't tell "stale" from
// "a live full-screen app" by counting toggles (a live app is also unbalanced:
// entered, not yet exited). But an interactive shell re-emits `?2004h` (bracketed
// paste) at every prompt, so a `?2004h` AFTER the last alt-enter is a reliable
// "the app exited, we're back at the shell" marker → the alt buffer is stale.
const ALT_SCREEN_RESET = '\x1b[?1049l\x1b[?1047l\x1b[?47l';

function altScreenStale(snapshot: string): boolean {
  const lastIndexOf = (re: RegExp): number => lastIndexOfRe(snapshot, re);
  const altOn = lastIndexOf(/\x1b\[\?(?:1049|1047|47)h/);
  if (altOn < 0) return false;                       // never entered alt-screen
  const altOff = lastIndexOf(/\x1b\[\?(?:1049|1047|47)l/);
  if (altOff > altOn) return false;                  // properly exited — not stale
  return lastIndexOf(/\x1b\[\?2004h/) > altOn;        // shell prompt came after → stale
}

interface DirectSession {
  id: string;
  name: string;
  path: string;
  pid: number;
  ring: RingBuffer;
  cols: number;
  rows: number;
  createdAt: number;
  sessionType?: string | null;
  /** Background-only sessions are deliberately omitted from the workspace UI. */
  isHeadless?: boolean;
  /** The pane this is a *side terminal* of — a shell in that pane's Terminals
   *  split, running in its directory and closed along with it. */
  sideOf?: string;
  /** Active sticky DEC private modes, tracked from output (see above). */
  modes?: Set<number>;
  /** Whether the PTY currently has a child process — i.e. something is running
   *  in the foreground rather than the shell sitting at a prompt. Ground truth
   *  for "is a full-screen app alive", refreshed by the listSessions poll and
   *  primed at startup. Used by the reconnect path (see mouseModeTail). */
  liveApp?: boolean;
}


// ── Daemon Client ────────────────────────────────────────────────────────────

class DaemonClient {
  private socket: net.Socket | null = null;
  private buf = '';
  private reqCounter = 0;
  private pending = new Map<string, { resolve: (msg: any) => void; reject: (err: Error) => void }>();
  private onOutput: ((id: string, data: string) => void) | null = null;
  private onExit: ((id: string) => void) | null = null;
  private onCwdChanged: ((id: string, cwd: string) => void) | null = null;
  private connected = false;

  setHandlers(
    onOutput: (id: string, data: string) => void,
    onExit: (id: string) => void,
    onCwdChanged: (id: string, cwd: string) => void,
  ): void {
    this.onOutput = onOutput;
    this.onExit = onExit;
    this.onCwdChanged = onCwdChanged;
  }

  async ensureDaemon(): Promise<void> {
    if (existsSync(PID_FILE)) {
      try {
        const pid = parseInt(readFileSync(PID_FILE, 'utf-8').trim(), 10);
        process.kill(pid, 0); // throws if process doesn't exist
      } catch {
        try { unlinkSync(PID_FILE); } catch {}
        try { unlinkSync(SOCKET_PATH); } catch {}
      }
    }

    if (!existsSync(SOCKET_PATH)) {
      logger.info('Starting PTY daemon...');
      const daemonScript = join(__dirname, 'pty-daemon.js');
      const isDev = !existsSync(daemonScript);

      // Spawn daemon with node directly (not npx) so detached: true
      // actually creates a new process group that survives parent death.
      const nodeExe = process.execPath; // path to node binary
      const args = isDev
        ? [
            '--require', join(__dirname, '..', 'node_modules', 'tsx', 'dist', 'preflight.cjs'),
            '--import', `file://${join(__dirname, '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')}`,
            join(__dirname, 'pty-daemon.ts'),
          ]
        : [daemonScript];

      const child = spawn(nodeExe, args, {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
      });
      child.unref();

      for (let i = 0; i < 50; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (existsSync(SOCKET_PATH)) break;
      }
      if (!existsSync(SOCKET_PATH)) throw new Error('PTY daemon failed to start');
      logger.info('PTY daemon started');
    }
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    await this.ensureDaemon();

    return new Promise((resolve, reject) => {
      const socket = net.createConnection(SOCKET_PATH, () => {
        this.connected = true;
        resolve();
      });

      socket.on('data', (chunk) => {
        this.buf += chunk.toString();
        let idx: number;
        while ((idx = this.buf.indexOf('\n')) !== -1) {
          const line = this.buf.slice(0, idx);
          this.buf = this.buf.slice(idx + 1);
          try {
            const msg = JSON.parse(line);
            if (msg.type === 'output' && this.onOutput) {
              this.onOutput(msg.id, msg.data);
            } else if (msg.type === 'cwd_changed' && this.onCwdChanged) {
              this.onCwdChanged(msg.id, msg.data);
            } else if (msg.type === 'exit' && this.onExit) {
              this.onExit(msg.id);
            } else if (msg.reqId && this.pending.has(msg.reqId)) {
              this.pending.get(msg.reqId)!.resolve(msg);
              this.pending.delete(msg.reqId);
            }
          } catch {}
        }
      });

      socket.on('error', (err) => {
        this.connected = false;
        this.socket = null;
        reject(err);
      });

      socket.on('close', () => {
        this.connected = false;
        this.socket = null;
      });

      this.socket = socket;
    });
  }

  private send(msg: any): void {
    this.socket?.write(JSON.stringify(msg) + '\n');
  }

  async request(msg: any): Promise<any> {
    await this.connect();
    const reqId = `r${++this.reqCounter}`;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      this.send({ ...msg, reqId });
      setTimeout(() => {
        if (this.pending.has(reqId)) {
          this.pending.delete(reqId);
          reject(new Error('Daemon request timeout'));
        }
      }, 10000);
    });
  }

  sendFire(msg: any): void {
    if (this.connected) this.send(msg);
  }

  close(): void {
    this.socket?.destroy();
    this.socket = null;
    this.connected = false;
  }
}

// ── DirectBridge ─────────────────────────────────────────────────────────────

/** One row of `ps` output (see snapshotDescendants). */
interface ProcSnapshot {
  pid: number;
  cpu: number;
  rssKb: number;
  args: string;
}

export class DirectBridge {
  readonly pubsub = new PubSub<BridgeMessage>();
  private sessions = new Map<string, DirectSession>();
  private nextId = 1;
  private ringFlushInterval: ReturnType<typeof setInterval> | null = null;
  private sessionListInterval: ReturnType<typeof setInterval> | null = null;
  /** Last session list actually broadcast, encoded, so an unchanged sweep can
   *  stay quiet (see discoverSessions). */
  private lastSessionsEncoded: string | null = null;
  private activityInterval: ReturnType<typeof setInterval> | null = null;
  private gitCacheInterval: ReturnType<typeof setInterval> | null = null;
  private prCacheInterval: ReturnType<typeof setInterval> | null = null;
  private cachedSessions: Session[] = [];
  private knownSessions = new Set<string>();
  private daemon = new DaemonClient();

  private gitCache = new Map<string, { gitRoot: string | null; branch: string | null; dirty: boolean }>();
  private prCache = new Map<string, { prNum: number; prState: string; prUrl: string } | null>();
  /** Pending coalesced persist triggered by a mode change (see schedulePersist). */
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  /** Warm shells spawned in the proxy under POOL_PREFIX ids, waiting to be
   *  claimed. Subscribed but absent from `sessions`, so their rc-file chatter
   *  is dropped on arrival and an exit before claim is still noticed. */
  private poolIds: string[] = [];
  private nextPoolId = 1;
  private poolFilling = false;
  private lastBusy = new Map<string, boolean>();
  /** Busy state the app reported itself via OSC 9;4 progress, when it does. */
  private oscBusy = new Map<string, boolean>();
  /** State an agent reported through its own hooks (see setAgentState). The
   *  strongest signal we have: the agent says so, rather than us guessing from
   *  output. In memory only — a restart falls back to the heuristics. */
  private agentState = new Map<string, { state: AgentState; source: string; at: number }>();
  /** The last few exchanges per session, newest first (see AgentTurn and
   *  MAX_TURN_HISTORY). One was not enough to name a session by: the newest
   *  turn is usually a follow-up ("now do the same for codex"), which reads as
   *  a different task from the one the session is actually about. */
  private agentTurns = new Map<string, AgentTurn[]>();
  /** PR/issue references the agent's hooks reported, newest first (see
   *  pr-refs.ts). Nothing here comes from terminal output. */
  private sessionRefs = new Map<string, PrRef[]>();
  /** Each pane's context size, and the transcript mtime it was read at — see
   *  contextTokens. */
  private ctxCache = new Map<string, { mtimeMs: number; usage: ContextUsage | null }>();
  /** Where each pane's agent keeps its own transcript, as the agent reported
   *  it (see setAgentSession). Search reads these; nothing else does. */
  private agentSessions = new Map<string, AgentSessionRef>();
  /** Transcripts belonging to an agent somebody's agent started, so the
   *  hundreds of hooks each one fires cost one read rather than hundreds.
   *  See setAgentSession. */
  private spawnedTranscripts = new Map<string, boolean>();
  /** Partial OSC 99 notifications, keyed `sessionId:notificationId`. */
  private pendingNotes = new Map<string, string>();
  /** Incomplete OSC 9 / OSC 777 notification frames, keyed by session id. */
  private pendingOscNotifications = new Map<string, string>();
  /** Incomplete OSC 99 frames, keyed by session id. */
  private pendingOsc99 = new Map<string, string>();
  private flushedVersions = new Map<string, number>();
  /** Sessions with an async ring write in flight, so ticks don't stack up. */
  private ringWritesInFlight = new Set<string>();
  /** Per-session process stats (CPU/mem/app detection), refreshed on their own
   *  slower clock — see PROC_INFO_TTL_MS and listSessions. */
  /** Pi's transcript per pane, with the clock that bounds the directory scan.
   *  `null` is cached too — a pane that has no Pi session yet must not read the
   *  directory on every two-second sweep. */
  private piPaths = new Map<string, { at: number; path: string | null }>();
  private procInfo = new Map<string, { isClaudeCode: boolean; isCodex: boolean; isOpencode: boolean; isAntigravity: boolean; isCopilot: boolean; isGrok: boolean; isCursor: boolean; isHermes: boolean; isPi: boolean; cpuPercent: number; memMb: number }>();
  private procInfoAt = 0;
  /** Per-session state on disk, one file each (see session-store.ts). */
  /** Restored panes whose agent is waiting to be started again, keyed by
   *  session id. See scheduleAgentResume. */
  private pendingResumes = new Map<string, { command?: string; timer: ReturnType<typeof setTimeout>; deadline: number }>();
  /** Restored panes whose fresh shell has not been started yet, in start
   *  order (see startRestoredShells). Listed in `sessions` meanwhile, pid 0. */
  private restoreQueue: { id: string; resume?: string }[] = [];
  /** Restored shells started and not yet settled: each holds a slot. */
  private restoreStarting = new Set<string>();

  private store = new SessionStore();
  /** Port the HTTP server is actually listening on, told to us by index.ts.
   *  Defaults to the configured port for callers that never set it. */
  private listenPort = config.port;

  constructor() {
    mkdirSync(CONFIG_DIR, { recursive: true });
    mkdirSync(RING_DIR, { recursive: true });
  }

  async start(): Promise<void> {
    this.daemon.setHandlers(
      (id, data) => {
        const sess = this.sessions.get(id);
        if (sess) {
          // Sticky modes must outlive THIS process: they're set once at app
          // startup, so a server restart that loses them can't recover from the
          // ring alone (the setup bytes have long rolled off a busy session).
          if (trackPrivateModes(sess.modes ??= new Set(), data)) this.schedulePersist();

          // The agent announcing completion is worth more than any heuristic:
          // publish it straight through so the sidebar can light up the moment
          // the model is done, instead of waiting out the silence window.
          const handleNotification = (note: TerminalNotification): void => {
            // OSC 99 splits a notification across chunks; hold the pieces until
            // the app marks the last one.
            const key = `${id}:${note.id}`;
            const text = (this.pendingNotes.get(key) ?? '') + note.text;
            if (!note.done) { this.pendingNotes.set(key, text); return; }
            this.pendingNotes.delete(key);
            if (!text.trim()) return;
            // **A bell from an agent that reports its own state is not a
            // bleat.** Claude Code rings OSC 9 with "Claude is waiting for your
            // input" when a turn ENDS and nobody has come back — and Codex
            // rings it with the model's closing message, which is the same
            // fact. Both were published as attention, so a pane that had simply
            // finished went red; with a dozen of them on screen the one colour
            // that means "come here now" stopped meaning anything.
            //
            // Whether an agent is *blocked* is a question its hooks answer
            // exactly — PermissionRequest, Pi's ui_prompt_start — so for a pane
            // that has ever reported a state, the hooks own it and the bell is
            // just "something happened here": the busy->false flip marks it
            // unread, which is what it is. The bell is still attention for a
            // pane with no reporter in it (a plain shell, a marks-only agent),
            // where it is the only signal there is.
            if (this.agentState.has(id)) return;
            this.pubsub.publish('__sessions__', { type: 'attention', session_id: id, message: text });
          };
          // PTY reads can split every supported notification protocol. Reassemble
          // OSC 9/777 here, then let the existing OSC 99 stream parser handle
          // kitty's separately framed protocol below.
          const generic = drainOscNotificationFrames(data, this.pendingOscNotifications.get(id));
          if (generic.pending) this.pendingOscNotifications.set(id, generic.pending);
          else this.pendingOscNotifications.delete(id);
          for (const frame of generic.frames) {
            for (const note of parseOscNotifications(frame)) handleNotification(note);
          }
          const osc99 = drainOsc99Frames(data, this.pendingOsc99.get(id));
          if (osc99.pending) this.pendingOsc99.set(id, osc99.pending); else this.pendingOsc99.delete(id);
          for (const frame of osc99.frames) {
            for (const note of parseOscNotifications(frame)) {
              handleNotification(note);
              // OpenCode emits this desktop notification when it needs user
              // attention, so its completed notification is an authoritative
              // transition out of the working state.
              if (note.done) this.oscBusy.set(id, false);
            }
            const queryId = parseKittyNotificationQuery(frame);
            if (queryId !== null) {
              this.daemon.sendFire({ type: 'write', id, data: kittyNotificationAck(queryId) });
            }
          }

          // Answer "do you support desktop notifications?" — opencode asks at
          // startup and never notifies unless something answers.
          const progress = parseOscProgress(data);
          if (progress !== null) this.oscBusy.set(id, progress);

          const cwd = parseOsc7(data);
          if (cwd && sess.path !== cwd) {
            sess.path = cwd;
            this.persist();
          }

          // A restored pane holds its resume command until its new shell has
          // finished printing; every chunk pushes that back.
          if (this.pendingResumes.size) this.noteResumeOutput(id);

          sess.ring.write(data);
          this.pubsub.publish(id, { type: 'output', data });
        }
      },
      (id) => {
        if (id.startsWith(POOL_PREFIX)) {
          const i = this.poolIds.indexOf(id);
          if (i >= 0) this.poolIds.splice(i, 1);
          logger.debug(`Pool shell exited before claim: ${id}`);
          void this.topUpPool();
          return;
        }
        this.sessions.delete(id);
        this.pendingOsc99.delete(id);
        this.pendingOscNotifications.delete(id);
        this.cancelAgentResume(id);
        this.persist();
        logger.debug(`Session exited: ${id}`);
      },
      // Older proxies still push cwd_changed; newer ones leave it to the
      // parseOsc7 above. Both land on the same value, so tolerating it costs
      // nothing and keeps a running proxy working across this change.
      (id, cwd) => {
        const sess = this.sessions.get(id);
        if (sess && sess.path !== cwd) {
          sess.path = cwd;
          this.persist();
        }
      },
    );

    await this.daemon.connect();

    // A proxy outlives this process by design, so the one we just reached may
    // predate the protocol we speak. Say so rather than failing obscurely
    // later: replacing it is a deliberate act, because it closes every session.
    try {
      const pong = await this.daemon.request({ type: 'ping' });
      const spoken = pong.protocol ?? 0;
      if (spoken !== PROXY_PROTOCOL) {
        logger.warn(
          `PTY proxy speaks protocol ${spoken}, this server speaks ${PROXY_PROTOCOL}. ` +
          `It predates this build; restart it (closing all sessions) to update.`,
        );
      }
    } catch { /* an unreachable proxy surfaces on the next request */ }

    await this.adoptPool();
    await this.restoreSessions();
    void this.topUpPool();

    // Cadences are a freshness/cost trade. The two git sweeps shell out per repo
    // — `git status` across every session's repo, and `gh pr view` (a network
    // call) — so they run far less often than the cheap in-memory sweeps. Both
    // describe slow-moving state; polling them hard just stole time from
    // keystroke delivery.
    this.ringFlushInterval = setInterval(() => this.flushRings(), 10_000);
    this.sessionListInterval = setInterval(() => this.discoverSessions(), 2000);
    this.activityInterval = setInterval(() => this.publishActivity(), 1000);
    this.gitCacheInterval = setInterval(() => this._refreshGitCache(), 20_000);
    this.prCacheInterval = setInterval(() => this._refreshPRCache(), 120_000);

    // Populate git cache BEFORE first session discovery so git info is available
    // Not awaited: one `git status` per pane folder, 3-5s each in a big
    // checkout, held the port shut for ~45s with 50 folders, long enough for
    // `dev.sh --desktop` to give up on the window. Branch and dirty dot fill
    // in on the next session list instead.
    void this._refreshGitCache();
    await this.discoverSessions();
    // PR chips otherwise stay blank until the first (now much later) tick.
    // Not awaited: it's a network call and nothing depends on it to start.
    void this._refreshPRCache();

    logger.info('DirectBridge started (daemon mode)');
  }

  stop(): void {
    // Debounced writes would otherwise be lost on a clean shutdown.
    this.store.flush();
    if (this.ringFlushInterval) clearInterval(this.ringFlushInterval);
    if (this.sessionListInterval) clearInterval(this.sessionListInterval);
    if (this.activityInterval) clearInterval(this.activityInterval);
    if (this.gitCacheInterval) clearInterval(this.gitCacheInterval);
    if (this.prCacheInterval) clearInterval(this.prCacheInterval);
    this.flushRings(true);
    // Don't kill daemon or sessions — they survive restarts
    this.daemon.close();
    this.sessions.clear();
    logger.info('DirectBridge stopped (daemon keeps sessions alive)');
  }

  // ── Session discovery ────────────────────────────────────────────────────

  private async discoverSessions(): Promise<void> {
    const sessions = await this.listSessions();
    this.cachedSessions = sessions;
    const liveIds = new Set(sessions.map(s => s.id));
    for (const id of this.knownSessions) {
      if (!liveIds.has(id)) this.knownSessions.delete(id);
    }
    for (const s of sessions) {
      if (!this.knownSessions.has(s.id)) { this.knownSessions.add(s.id); this.persist(); }
    }
    // The sweep runs every 2s whether or not anything moved, and the list is
    // ~9 KB with twenty sessions. Broadcasting it regardless made it 73% of all
    // socket traffic to an idle tab, and — worse than the bytes — handed every
    // client a fresh object twice a second, so the sidebar re-rendered on a
    // timer rather than on news. Same rule publishActivity already follows:
    // say nothing when there is nothing to say.
    //
    // A newly connected client does not depend on this. It asks for the list
    // itself (`list_sessions`) and is answered on its own socket.
    const encoded = JSON.stringify(sessions);
    if (encoded === this.lastSessionsEncoded) return;
    this.lastSessionsEncoded = encoded;

    this.pubsub.publish('__sessions__', { type: 'sessions', sessions });
  }

  /** Record a state an agent reported about itself.
   *
   *  Called by POST /api/sessions/:id/agent-state, which agent hooks drive.
   *  Deliberately agent-agnostic: Claude Code posts from its Stop/
   *  UserPromptSubmit hooks today, Codex is expected to post the same shapes
   *  through its own notify mechanism. Returns false for an unknown session so
   *  the caller can answer 404 rather than accumulate state for a dead pane. */
  setAgentState(sessionId: string, state: AgentState, source: string, turn?: { prompt?: string; response?: string }): boolean {
    if (!this.sessions.has(sessionId)) return false;

    // Refresh, not a transition: the agent is still doing what it was already
    // doing. This is the common case now that a ping fires on every tool call,
    // so it must not cost a broadcast — publishActivity() walks every session,
    // and a hundred-tool turn would run it a hundred times to tell the client
    // nothing it did not already know. Keep the timestamp fresh (it is what
    // AGENT_STATE_TTL_MS is measured against) and stop there.
    //
    // Anything carrying turn text falls through: that is new information even
    // when the state has not moved.
    const current = this.agentState.get(sessionId);
    if (current && current.state === state && !turn?.prompt && !turn?.response) {
      current.at = Date.now();
      current.source = source;
      return true;
    }

    if (keepsWaiting(current?.state, state, !!turn?.prompt, source)) {
      current!.at = Date.now();
      current!.source = source;
      return true;
    }

    // A prompt means a human asked for something, which is the only thing that
    // ends freshness. Context injected by another plugin's SessionStart hook
    // reaches us as a *response* with no prompt, so it cannot fake this.
    if (turn?.prompt) this.freshSessions.delete(sessionId);

    // Each report carries half a pair: the prompt arrives when the turn starts
    // (UserPromptSubmit) and the response when it ends (Stop). A prompt opens
    // a new exchange at the front of the history; a response completes the one
    // already open, and only starts its own entry when there is nothing to
    // complete — context injected by another plugin's SessionStart hook
    // reaches us that way.
    if (turn?.prompt || turn?.response) {
      this.agentTurns.set(
        sessionId,
        appendAgentTurn(this.agentTurns.get(sessionId) ?? [], turn, Date.now()),
      );
    }

    if (state === 'unknown') this.agentState.delete(sessionId);
    else this.agentState.set(sessionId, { state, source, at: Date.now() });
    logger.info(`agent-state ${sessionId} -> ${state} (${source})`);
    // Persist it: unlike previews or CPU this cannot be re-derived from
    // output, and the agent keeps running across a server restart, so a
    // report dropped here is information genuinely lost.
    this.persistSession(sessionId);

    // 'waiting' means the agent is blocked on the user — a permission prompt,
    // not a finished turn. It must be announced as attention, because the
    // busy->false transition alone is what the UI turns into "X finished", and
    // reporting a prompt as a completed turn is worse than saying nothing.
    //
    // Published BEFORE the activity flip below, and the ordering is
    // load-bearing: the attention handler clears the client's busy flag, so
    // the flip that follows sees it already false and does not also fire
    // "finished".
    if (state === 'waiting') {
      this.pubsub.publish('__sessions__', {
        type: 'attention', session_id: sessionId, message: 'needs your input',
      });
    }

    // A rename that waited for the turn to end can go in now.
    if (state === 'idle') this.flushAgentRename(sessionId);

    // Publish immediately: waiting for the next sweep would give back the very
    // latency this whole mechanism exists to remove.
    this.publishActivity(sessionId);
    return true;
  }

  /**
   * Renaming a pane renames its Claude Code session too, by typing
   * `/rename <name>` into it — the same channel the native view sends with.
   *
   * Only while the agent is idle: typed mid-turn it would be queued as a
   * prompt, and on a permission dialog it would answer it. A busy pane keeps
   * the name here and gets it when its turn ends (`setAgentState`). Last
   * rename wins. The Enter is its own write, for the reason in
   * `NativeSession.send`.
   */
  private pendingAgentRename = new Map<string, string>();

  renameAgent(sessionId: string, name: string): boolean {
    const sess = this.sessions.get(sessionId);
    // The live process, not the pane's history: a pane that once ran Claude
    // and is a plain shell now would get `/rename` as a shell command.
    if (!sess || !this.procInfo.get(sessionId)?.isClaudeCode) return false;
    // One line, no control bytes: anything else would type keys into the TUI.
    const clean = name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 100);
    if (!clean) return false;
    this.pendingAgentRename.set(sessionId, clean);
    this.flushAgentRename(sessionId);
    return true;
  }

  /** A sheepit rename not yet typed into the agent. The namer leaves the pane
   *  alone meanwhile, or it would put the agent's old title back. */
  hasPendingAgentRename(sessionId: string): boolean {
    return this.pendingAgentRename.has(sessionId);
  }

  private flushAgentRename(sessionId: string): void {
    const name = this.pendingAgentRename.get(sessionId);
    if (name === undefined) return;
    const state = this.freshAgentState(sessionId);
    if (state === 'busy' || state === 'waiting') return;
    this.pendingAgentRename.delete(sessionId);
    if (!this.procInfo.get(sessionId)?.isClaudeCode) return;
    this.daemon.sendFire({ type: 'write', id: sessionId, data: `/rename ${name}` });
    setTimeout(() => this.daemon.sendFire({ type: 'write', id: sessionId, data: '\r' }), 250);
    logger.info(`Renamed agent in ${sessionId} → "${name}"`);
  }

  /** Sessions with no work in them yet: freshly started, or just `/clear`ed.
   *
   *  Kept separate from the busy/idle/waiting axis because it is a different
   *  question. Those describe what the agent is doing; this describes whether
   *  there is anything in the session at all. A cleared agent is idle AND
   *  empty, and the difference matters — the pane is ready for you rather than
   *  finished with something. */
  private freshSessions = new Set<string>();

  /** The agent has no context: new, or just cleared. */
  markSessionFresh(sessionId: string): void {
    this.freshSessions.add(sessionId);
  }

  /** Something real has been asked of it. */
  clearSessionFresh(sessionId: string): void {
    this.freshSessions.delete(sessionId);
  }

  isSessionFresh(sessionId: string): boolean {
    return this.freshSessions.has(sessionId);
  }

  /** Is this a session we know about? */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Drop the stored exchange. Used when `/clear` wipes the agent's context:
   *  the prompt and reply that are still sitting here describe work the agent
   *  no longer remembers, and naming from them would resurrect the old name. */
  clearAgentTurn(sessionId: string): void {
    this.agentTurns.delete(sessionId);
    this.freshSessions.delete(sessionId);
  }

  /** Last reported exchange. Undefined when the agent never reported one — a
   *  plain shell, or an agent without the plugin. */
  getAgentTurn(sessionId: string): AgentTurn | undefined {
    return this.agentTurns.get(sessionId)?.[0];
  }

  /** The last few exchanges, newest first, for naming. Naming from one turn
   *  alone named sessions after their latest step rather than their subject —
   *  a session that spent an hour on the hook reporter got renamed the moment
   *  someone asked it to check a log. */
  getAgentTurns(sessionId: string): AgentTurn[] {
    return this.agentTurns.get(sessionId) ?? [];
  }

  /**
   * Remember where a pane's agent keeps its transcript.
   *
   * Claude Code hands the path to every hook, so it arrives exact. Codex hands
   * a session id instead, and its rollout file is named after that id — so the
   * id is stored and the path resolved on first use (resolveAgentTranscript),
   * which is a directory scan we would rather not do on the agent's critical
   * path.
   *
   * The path is checked against the two directories transcripts live in before
   * it is stored: this endpoint is reachable by anything local, and the value
   * ends up being opened for reading.
   */
  setAgentSession(sessionId: string, ref: { transcriptPath?: string; agentSessionId?: string; source?: string }): void {
    if (!this.sessions.has(sessionId)) return;
    const prev = this.agentSessions.get(sessionId);

    /**
     * **An agent the pane's agent started is not the pane's agent.**
     *
     * `SHEEPIT_SESSION_ID` is in the pane's environment, so every Claude Code
     * spawned beneath it inherits the id and reports through these hooks with
     * its *own* transcript. The pane then describes somebody else's
     * conversation — see `isInteractiveTranscript`, which is where the
     * symptoms and the evidence are written down.
     *
     * The verdict is cached per path because a background agent fires a hook
     * on every tool call, and `null` (too early to tell) is deliberately not
     * cached: the pane's own transcript is undecidable for a moment after it
     * is created, and caching that would reject it for ever. Undecidable is
     * accepted, so the reading stays what it was before this check existed,
     * and the next report corrects it — including by *dropping* a path we
     * accepted and have since learned is not ours.
     */
    const offered = ref.transcriptPath;
    if (offered && isSearchableTranscript(offered)) {
      if (this.isSpawnedTranscript(offered)) {
        if (prev?.transcriptPath === offered) {
          this.agentSessions.set(sessionId, { ...prev, transcriptPath: undefined });
          this.persistSession(sessionId);
        }
        return;
      }
      // **Too early to tell, and the pane already has a conversation: wait.**
      // Accepting it let a background agent's brand-new file replace the
      // pane's real one; when it was later found to be spawned the path was
      // dropped, and the pane was left pointing at nothing — no chat at all.
      // The pane's own new file is offered again on its next hook, decidable
      // by then. (A cleared pane has no `prev` and still takes it at once.)
      if (prev?.transcriptPath && prev.transcriptPath !== offered
        && !this.spawnedTranscripts.has(offered) && isInteractiveTranscript(offered) === null) return;
    }

    const transcriptPath = offered && isSearchableTranscript(offered)
      ? offered : prev?.transcriptPath;
    const agentSessionId = ref.agentSessionId ?? prev?.agentSessionId;
    if (prev && prev.transcriptPath === transcriptPath && prev.agentSessionId === agentSessionId) return;
    // A new agent session id means a different conversation, so a path
    // resolved for the old one is stale.
    const next: AgentSessionRef = { transcriptPath, agentSessionId, source: ref.source ?? prev?.source };
    this.agentSessions.set(sessionId, next);
    this.persistSession(sessionId);
  }

  /** Does this transcript belong to an agent somebody's agent started?
   *  Cached per path: a background agent fires a hook on every tool call, and
   *  undecidable is not cached — see setAgentSession. */
  private isSpawnedTranscript(path: string): boolean {
    const known = this.spawnedTranscripts.get(path);
    if (known !== undefined) return known;
    const r = isInteractiveTranscript(path);
    if (r === null) return false;
    this.spawnedTranscripts.set(path, !r);
    return !r;
  }

  getAgentSession(sessionId: string): AgentSessionRef | undefined {
    return this.agentSessions.get(sessionId);
  }

  /**
   * `/clear` ended the conversation this pane was having — forget it.
   *
   * Without this the ref outlives the thing it points at: `resolveAgentTranscript`
   * went on returning the *pre-clear* transcript until the next
   * `UserPromptSubmit` happened to repoint it, so a cleared pane kept its old
   * context count on its card, kept matching ⌘K on a conversation that no
   * longer exists, and showed the whole of it in the native view. The hook
   * that reports the clear carries a fixed body and so cannot hand over a new
   * path (see post.sh); there is no new path to hand over anyway — a cleared
   * pane has no conversation until somebody starts one.
   *
   * Absent is the honest answer here, and every reader already copes with it:
   * no count rather than a stale one, no transcript rather than the wrong one.
   */
  clearAgentSession(sessionId: string): void {
    if (!this.agentSessions.delete(sessionId)) return;
    // The Pi discovery cache is keyed on the pane and would hand the old file
    // straight back on the next lookup.
    this.piPaths.delete(sessionId);
    this.persistSession(sessionId);
  }

  /**
   * The transcript file for a pane, or null when there is nothing to read.
   *
   * Claude's path is stored directly. Codex reports only a session id, and its
   * rollouts are filed by date — `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`
   * — so the id is matched against the filenames, newest day first. The answer
   * is cached back onto the session: a session id maps to one file for its
   * whole life, and a search should not re-walk the directory per keystroke.
   */
  resolveAgentTranscript(sessionId: string): string | null {
    const ref = this.agentSessions.get(sessionId);
    // Pi reports nothing — it has no hook system — so its transcript is found
    // from the pane's own directory instead of from a ref. Re-discovered on a
    // short TTL rather than cached for the session's life: starting a second
    // `pi` in the same directory writes a *new* file beside the old one, and a
    // path pinned once would leave the pane describing the conversation
    // before last for ever.
    const sess = this.sessions.get(sessionId);
    if (sess?.sessionType === 'pi' && sess.path) {
      const hit = this.piPaths.get(sessionId);
      if (hit && Date.now() - hit.at < PI_DISCOVER_TTL_MS) return hit.path;
      const found = findPiSession(join(os.homedir(), '.pi', 'agent', 'sessions'), sess.path);
      this.piPaths.set(sessionId, { at: Date.now(), path: found });
      return found;
    }
    if (!ref) return null;
    // Checked on the way out as well as on the way in, and the difference
    // matters twice: a path stored before this check existed is persisted and
    // would otherwise never be re-examined, and a transcript is undecidable
    // for a moment after it is created, so the ref that was accepted then can
    // only be corrected now. Cached per path, so this is a Map hit on every
    // call but the first.
    if (ref.transcriptPath && this.isSpawnedTranscript(ref.transcriptPath)) {
      ref.transcriptPath = undefined;
      this.persistSession(sessionId);
    }
    if (ref.transcriptPath && existsSync(ref.transcriptPath)) return ref.transcriptPath;
    if (!ref.agentSessionId) return null;

    const root = join(os.homedir(), '.codex', 'sessions');
    const found = findCodexRollout(root, ref.agentSessionId);
    if (found) {
      ref.transcriptPath = found;
      this.persistSession(sessionId);
    }
    return found;
  }

  /** Is this session's agent working?
   *
   *  The agent's own report, and nothing else. Output silence and CPU used to
   *  stand in for it; both were guesses, and both were wrong in the case that
   *  mattered most — an agent waiting on the network prints nothing and burns
   *  no CPU, so it read as finished mid-turn. A wrong "finished" notification
   *  is worse than none.
   *
   *  A session with no agent reporting — a plain shell, or an agent whose
   *  reporter is not installed — is simply never busy. */
  isSessionBusy(sessionId: string): boolean {
    return this.freshAgentState(sessionId) === 'busy';
  }

  /** What the agent in this pane last reported, as a plain word.
   *
   *  `waiting` is the one state no amount of watching output can infer — an
   *  agent sitting on a permission prompt prints nothing and burns no CPU. It
   *  is only knowable because the hooks say so, which is why this is exposed
   *  rather than derived. Stale reports read as `unknown`, not as `idle`: not
   *  hearing from a pane is different from hearing that it is done. */
  agentStateOf(sessionId: string): AgentState {
    return this.freshAgentState(sessionId) ?? 'unknown';
  }

  /** The agent-reported state, or undefined once it has gone stale. */
  private freshAgentState(sessionId: string): AgentState | undefined {
    const entry = this.agentState.get(sessionId);
    if (!entry) return undefined;
    if (Date.now() - entry.at > AGENT_STATE_TTL_MS) {
      this.agentState.delete(sessionId);
      return undefined;
    }
    return entry.state;
  }

  /** Find the session that owns one of these process ids.
   *
   *  The fallback for panes that predate SHEEPIT_SESSION_ID, and the reason
   *  we do not have to write `export` into a live shell to retrofit them —
   *  which would type into whatever is running there. A hook instead walks its
   *  own ancestry (hook -> agent -> shell) and asks us which session that
   *  shell belongs to.
   *
   *  Ordered by the caller's chain, so the nearest ancestor wins if a session
   *  somehow nests inside another. */
  resolveSessionByPids(pids: number[]): string | null {
    for (const pid of pids) {
      for (const sess of this.sessions.values()) {
        if (sess.pid === pid) return sess.id;
      }
    }
    return null;
  }

  /** Set by index.ts so preferences scoped to a session can be dropped with
   *  it. Without this a shared blob has no idea a session ended, which is how
   *  it accumulated a key per pane for the life of the machine. */
  onSessionClosed?: (sessionId: string) => void;

  /** Told by index.ts once the real port is known, before start() — sessions
   *  restored during start() bake this into their environment. */
  setListenPort(port: number): void { this.listenPort = port; }
  /** The port we are actually on. The preview proxy needs it to refuse
   *  previewing sheepit through sheepit, which nests until something gives. */
  getListenPort(): number { return this.listenPort; }

  getCachedSessions(): Session[] { return this.cachedSessions; }

  /**
   * Tell clients when a session's busy flag flips.
   *
   * This replaced a once-a-second sweep that decoded 8 KB of every session's
   * ring, stripped the escape sequences and published the last two lines as a
   * "preview". Nothing rendered that text — the client stored it and used it
   * for one thing, noticing that a background pane had changed — and the
   * signal for that is the agent's hooks firing, not bytes moving. A shell
   * echoing a progress bar is not news; an agent finishing a turn is.
   *
   * What is left is a boolean per session, so the sweep costs a map lookup
   * rather than a decode. It still has to exist: `isSessionBusy` goes false on
   * its own when a report goes stale (AGENT_STATE_TTL_MS), and nobody would
   * ever tell the client about a transition that is made of time passing.
   */
  private publishActivity(only?: string): void {
    for (const sess of this.sessions.values()) {
      if (only && sess.id !== only) continue;
      const busy = this.isSessionBusy(sess.id);
      if (this.lastBusy.get(sess.id) === busy) continue;
      this.lastBusy.set(sess.id, busy);
      this.pubsub.publish('__sessions__', { type: 'activity', session_id: sess.id, busy });
    }
  }

  /** Record PR/issue references an agent reported through its hooks.
   *
   *  Merged rather than replaced, and persisted: a reference is mentioned once,
   *  when the agent opens or checks out the PR, and has to survive every
   *  subsequent tool call and a server restart. Returns false when nothing
   *  moved — this is called on every hook that carried text. */
  addPrRefs(sessionId: string, refs: PrRef[]): boolean {
    if (!this.sessions.has(sessionId) || refs.length === 0) return false;
    const merged = mergePrRefs(this.sessionRefs.get(sessionId) ?? [], refs);
    if (!merged) return false;
    this.sessionRefs.set(sessionId, merged);
    this.persistSession(sessionId);
    return true;
  }

  /** PR/issue references reported for this session, newest first. */
  getPrRefs(sessionId: string): PrRef[] {
    return this.sessionRefs.get(sessionId) ?? [];
  }

  // ── Shell pool ───────────────────────────────────────────────────────────

  /** Take a warm shell, or null when the pool is empty. */
  private claimPoolShell(): string | null {
    return this.poolIds.shift() ?? null;
  }

  /** Bring the pool back up to POOL_SIZE. Safe to call concurrently; the
   *  guard keeps overlapping calls from over-spawning. */
  private async topUpPool(): Promise<void> {
    if (this.poolFilling || POOL_SIZE === 0) return;
    this.poolFilling = true;
    try {
      while (this.poolIds.length < POOL_SIZE) {
        const id = `${POOL_PREFIX}${this.nextPoolId++}`;
        try {
          await this.daemon.request({
            type: 'create', id, shell: POOL_SHELL,
            cwd: os.homedir(), cols: POOL_COLS, rows: POOL_ROWS,
          });
          // Subscribe now so an exit before claim is seen. The output goes
          // nowhere: the output handler looks the id up in `sessions`, and a
          // pool id is not there until it has been claimed.
          await this.daemon.request({ type: 'subscribe', id });
          this.poolIds.push(id);
        } catch (e) {
          logger.debug(`Pool shell spawn failed: ${e}`);
          return;
        }
      }
    } finally {
      this.poolFilling = false;
    }
  }

  /** Re-adopt pool shells left by a previous server. They outlive us — that is
   *  the point of the proxy — so finding them again beats leaking them and
   *  spawning a second set. */
  private async adoptPool(): Promise<void> {
    let listed: { id: string }[] = [];
    try {
      const resp = await this.daemon.request({ type: 'list' });
      listed = resp.sessions ?? [];
    } catch { return; }

    for (const info of listed) {
      if (!info.id.startsWith(POOL_PREFIX)) continue;
      const n = parseInt(info.id.slice(POOL_PREFIX.length), 10);
      if (Number.isFinite(n) && n >= this.nextPoolId) this.nextPoolId = n + 1;
      if (this.poolIds.length >= POOL_SIZE) {
        this.daemon.sendFire({ type: 'kill', id: info.id });
        continue;
      }
      this.poolIds.push(info.id);
      try { await this.daemon.request({ type: 'subscribe', id: info.id }); } catch { /* gone */ }
    }
    if (this.poolIds.length > 0) logger.info(`Adopted ${this.poolIds.length} pool shell(s)`);
  }

  // ── Session lifecycle ────────────────────────────────────────────────────

  async createSession(path?: string, initialCols?: number, initialRows?: number, isHeadless = false, sideOf?: string): Promise<string> {
    const sessionPath = path ?? os.homedir();
    const baseName = sessionPath.split('/').filter(Boolean).pop() ?? 'shell';

    const taken = new Set([...this.sessions.values()].map(s => s.name));
    let name = baseName;
    let i = 2;
    while (taken.has(name)) name = `${baseName}-${i++}`;

    const id = `direct-${this.nextId++}`;
    const ring = new RingBuffer(RING_SIZE);
    const cols = initialCols ?? 120;
    const rows = initialRows ?? 40;

    const env = agentEnv(id, this.listenPort);

    // A warm shell has already paid the ~50-100ms shell + rc-file startup, so
    // claiming one and renaming it beats spawning fresh. The proxy only does
    // the rename; choosing to is this side's call, and a pool shell that died
    // between spawn and claim just falls through to a fresh spawn.
    let pid = 0;
    let pooled: string | null = this.claimPoolShell();
    if (pooled) {
      try {
        const resp = await this.daemon.request({ type: 'rekey', id: pooled, to: id });
        pid = resp.pid ?? 0;
        if (cols !== POOL_COLS || rows !== POOL_ROWS) {
          this.daemon.sendFire({ type: 'resize', id, cols, rows });
        }
      } catch (e) {
        logger.debug(`Pool claim failed for ${pooled}, spawning fresh: ${e}`);
        pooled = null;
      }
    }

    if (!pooled) {
      const resp = await this.daemon.request({
        type: 'create', id, cwd: sessionPath, cols, rows, env,
      });
      pid = resp.pid ?? 0;
    }

    const sess: DirectSession = {
      id, name, path: sessionPath, pid, ring,
      cols, rows, createdAt: Date.now(),
      isHeadless,
      ...(sideOf ? { sideOf } : {}),
    };
    this.sessions.set(id, sess);
    // Registered above and subscribed here before the cd is written, so the
    // ring captures the session from its first byte.
    await this.daemon.request({ type: 'subscribe', id });

    if (pooled) {
      // The shell was spawned before this id existed, so `env` never reached
      // it. Export the variables in the same write that repoints it, so an
      // agent started in this pane — and the hooks it runs — can tell which
      // sheepit session it belongs to. `clear` hides the line.
      const exports = Object.entries(env)
        .map(([k, v]) => `export ${k}=${shEscape(String(v))}; `)
        .join('');
      // `&& clear` fails loudly if the target is gone, which beats silently
      // landing in $HOME.
      this.daemon.sendFire({
        type: 'write', id,
        data: `${exports}cd ${shEscape(sessionPath)} && clear\r`,
      });
    }

    void this.topUpPool();

    this.persist();
    logger.info(`Created session: ${id} (${name}) at ${sessionPath} size=${cols}x${rows} ${pooled ? 'via pool' : 'fresh'}`);
    return id;
  }

  async closeSession(sessionId: string): Promise<void> {
    // A pane takes its side terminals with it. They are headless, so they have
    // no pen; their only way of being reached is the pane's Terminals split,
    // and closing the pane without them would leave shells running that
    // nothing in the UI can show, name or close. Collected before the kill
    // below, and closed after, so the recursion cannot see a half-removed map.
    const sideKids = [...this.sessions.values()].filter(x => x.sideOf === sessionId).map(x => x.id);

    this.daemon.sendFire({ type: 'kill', id: sessionId });
    this.sessions.delete(sessionId);
    const ringPath = join(RING_DIR, `${sessionId}.buf`);
    try { if (existsSync(ringPath)) unlinkSync(ringPath); } catch {}
    // Drop everything else keyed by this session too, or it accumulates for
    // the life of the machine — which is exactly what the shared blob did.
    this.agentState.delete(sessionId);
    this.agentTurns.delete(sessionId);
    this.store.delete(sessionId);
    this.pendingAgentRename.delete(sessionId);
    this.onSessionClosed?.(sessionId);

    for (const kid of sideKids) await this.closeSession(kid);
  }

  // ── Atomic subscribe ─────────────────────────────────────────────────────

  subscribeSession(
    sessionId: string,
    onConnected: () => void,
    onOutput: (data: string) => void,
    cols?: number,
    rows?: number,
  ): (() => void) | null {
    const sess = this.sessions.get(sessionId);
    if (!sess) return null;
    if (this.restoreQueue.length) this.bumpRestore(sessionId);

    if (cols && rows) {
      this.daemon.sendFire({ type: 'resize', id: sessionId, cols, rows });
      sess.cols = cols; sess.rows = rows;
    }

    // ATOMIC: read ring buffer + subscribe in the same tick
    const snapshot = sess.ring.read();
    const unsub = this.pubsub.subscribe(sessionId, (m: BridgeMessage) => {
      if (m.type === 'output') onOutput((m as any).data);
    });

    onConnected();
    // Re-establish sticky modes (alt-screen, mouse, …) the running app set
    // before this client connected, in case those bytes have rolled off the
    // ring — otherwise the reconnected terminal is stuck in the wrong mode.
    // Order: re-assert sticky modes (alt-screen first) → replay snapshot →
    // settle mouse/focus tracking, and drop a stale alternate-screen buffer, so
    // the reconnected pane lands on the live shell rather than a frozen dead
    // frame or an input-grabbing mouse state (see mouseModeTail /
    // ALT_SCREEN_RESET). The mouse tail comes AFTER the snapshot so stale
    // disables replayed from the ring can't win.
    const modes = sess.modes ?? new Set<number>();
    const modePrefix = privateModePrefix(modes);
    const altReset = altScreenStale(snapshot) ? ALT_SCREEN_RESET : '';
    const mouseTail = mouseModeTail(modes, snapshot, sess.liveApp ?? false);
    if (modePrefix || snapshot) onOutput(modePrefix + snapshot + mouseTail + altReset);
    return unsub;
  }

  /** Read ring buffer snapshot (for AI naming, diagnostics, etc.) */
  async snapshot(sessionId: string): Promise<string> {
    const sess = this.sessions.get(sessionId);
    if (!sess) return '';
    return sess.ring.read();
  }

  // ── I/O ──────────────────────────────────────────────────────────────────

  sendInput(sessionId: string, data: string): void {
    // Someone is at the keyboard, so a queued resume is no longer ours to send:
    // it would land in the middle of whatever they are typing.
    if (this.pendingResumes.size) this.cancelAgentResume(sessionId);
    // **Answering a permission prompt is typing**, and it is the only signal
    // there is that one was answered: the agent reports no event for it, and
    // `waiting` is now sticky against tool pings (see setAgentState), so
    // without this a pane stays blocked-looking until the turn ends. One Map
    // lookup per keystroke, on a path where that is the budget — the branch
    // is taken approximately never.
    //
    // Only a real key answers: not the escape sequences a terminal sends by
    // itself (focus in/out when you switch windows, mouse and cursor reports).
    // A focus report used to end the wait while the prompt was still up, and
    // the native view handed the pane back to a chat that showed nothing.
    if (this.agentState.get(sessionId)?.state === 'waiting' && answersPrompt(data)) {
      this.setAgentState(sessionId, 'busy', 'typed');
    }
    this.daemon.sendFire({ type: 'write', id: sessionId, data });
    // Nothing else happens here on purpose. This is the path a keystroke
    // travels, so anything added to it is felt. See the note on `current_input`
    // in the removal below.
  }


  resize(sessionId: string, cols: number, rows: number): void {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    this.daemon.sendFire({ type: 'resize', id: sessionId, cols, rows });
    sess.cols = cols; sess.rows = rows;
  }

  // ── Bringing an agent back after the machine restarted ─────────────────

  /**
   * Queue the resume command for a pane that came back with a fresh shell.
   *
   * It is not written straight away, the way an init command is: that shell was
   * spawned a moment ago and is still sourcing rc files, so the command is held
   * until its output goes quiet (or the deadline passes). Anything the person
   * does to the pane first — typing in it, closing it — cancels it, because at
   * that point they are driving and an injected line would land in the middle
   * of what they wrote.
   */
  private scheduleAgentResume(id: string, command?: string): void {
    this.cancelAgentResume(id);
    // Silence before the first byte is not "settled": rc files (nvm) run
    // quietly for seconds. Only the deadline fires before the shell speaks.
    this.pendingResumes.set(id, {
      command,
      deadline: Date.now() + RESUME_DEADLINE_MS,
      timer: setTimeout(() => this.fireAgentResume(id), RESUME_DEADLINE_MS),
    });
  }

  /** Output arrived: push the resume back, so it lands after the prompt. */
  private noteResumeOutput(id: string): void {
    const pending = this.pendingResumes.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    // Never past the deadline: a shell that keeps printing (a login banner on
    // a loop, a background job) would otherwise defer the resume forever.
    const wait = Math.max(0, Math.min(RESUME_SETTLE_MS, pending.deadline - Date.now()));
    pending.timer = setTimeout(() => this.fireAgentResume(id), wait);
  }

  private fireAgentResume(id: string): void {
    const pending = this.pendingResumes.get(id);
    if (!pending) return;
    this.cancelAgentResume(id);
    if (!this.sessions.has(id) || !pending.command) return;
    logger.info(`Restarting agent in ${id}: ${pending.command}`);
    this.daemon.sendFire({ type: 'write', id, data: pending.command + '\r' });
  }

  private cancelAgentResume(id: string): void {
    const pending = this.pendingResumes.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingResumes.delete(id);
    // Settled, typed into or closed: either way its shell is past the costly
    // part of starting, so the next restored shell may go.
    if (this.restoreStarting.delete(id)) this.startRestoredShells();
  }

  /** Start queued restored shells while fewer than RESTORE_CONCURRENCY are
   *  still starting. Each one waits in pendingResumes (with or without an
   *  agent command) until its output settles, which frees its slot. */
  private startRestoredShells(): void {
    while (this.restoreStarting.size < RESTORE_CONCURRENCY && this.restoreQueue.length) {
      const { id, resume } = this.restoreQueue.shift()!;
      const sess = this.sessions.get(id);
      if (!sess) continue; // closed while it waited
      this.restoreStarting.add(id);
      void (async () => {
        try {
          const resp = await this.daemon.request({ type: 'create', id, cwd: sess.path, cols: sess.cols, rows: sess.rows, env: agentEnv(id, this.listenPort) });
          if (!this.sessions.has(id)) { this.daemon.sendFire({ type: 'kill', id }); throw new Error('closed while starting'); }
          sess.pid = resp.pid ?? 0;
          await this.daemon.request({ type: 'subscribe', id });
          logger.info(`Restored session (fresh shell): ${id} (${sess.name}) at ${sess.path}`);
          this.scheduleAgentResume(id, resume);
        } catch (e) {
          logger.debug(`Failed to restore session ${id}: ${e}`);
          this.restoreStarting.delete(id);
          this.startRestoredShells();
        }
      })();
    }
  }

  /** A client opened a pane whose shell is still queued: start it next. */
  private bumpRestore(id: string): void {
    const i = this.restoreQueue.findIndex(q => q.id === id);
    if (i > 0) this.restoreQueue.unshift(...this.restoreQueue.splice(i, 1));
  }

  async sendKeys(sessionId: string, command: string): Promise<void> {
    this.daemon.sendFire({ type: 'write', id: sessionId, data: command + '\r' });
  }

  async renameSession(sessionId: string, newName: string): Promise<void> {
    const sess = this.sessions.get(sessionId);
    if (sess) { sess.name = newName; this.persist(); }
  }

  async injectClaudeCodeCommand(command: string): Promise<string[]> {
    const sessions = await this.listSessions();
    const claudeSessions = sessions.filter(s => s.isClaudeCode);
    const injected: string[] = [];
    for (const s of claudeSessions) {
      this.daemon.sendFire({ type: 'write', id: s.id, data: '\x1b' });
      await new Promise(r => setTimeout(r, 100));
      this.daemon.sendFire({ type: 'write', id: s.id, data: command + '\r' });
      injected.push(s.id);
    }
    return injected;
  }

  // ── Session listing with process detection ───────────────────────────────

  /** Every process descended from each of `roots`, not just its direct children.
   *
   *  Depth matters: Codex runs as a thin Node wrapper (`node .../bin/codex`,
   *  ~29 MB, ~0% CPU) that spawns the real worker as a GRANDCHILD (~162 MB, and
   *  the one that actually burns CPU while the model thinks). Summing direct
   *  children only made every Codex session look permanently idle, so it never
   *  went busy and never lit up in the sidebar when the model finished. Claude
   *  Code happened to work because it runs as a direct child.
   *
   *  One `ps` call covers the whole machine — the per-session `pgrep`+`ps` pair
   *  it replaced was the dominant source of keystroke stalls.
   *
   *  `null` means `ps` failed — under load it can outrun its timeout — and
   *  must not be read as "nothing running": that flipped every pane's agent off
   *  (the Claude mark gone, the chat back to the terminal) until the next try. */
  private async snapshotDescendants(roots: Set<number>): Promise<Map<number, ProcSnapshot[]> | null> {
    const byRoot = new Map<number, ProcSnapshot[]>();
    if (roots.size === 0) return byRoot;
    try {
      const { stdout } = await execAsync(nice('ps -axo pid=,ppid=,pcpu=,rss=,args='), {
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024, // a few hundred processes with full argv
      });

      // Pass 1 — numbers only. Hand-parsed rather than regex-matched: this is
      // ~800 lines on a busy machine and some argv run to kilobytes (browsers),
      // so the argv substring is taken later, only for the handful of processes
      // that turn out to belong to a session.
      const kids = new Map<number, number[]>();
      const rows = new Map<number, { cpu: number; rssKb: number; line: string; argsAt: number }>();
      for (const line of stdout.split('\n')) {
        let i = 0;
        const num = (): number => {
          while (line.charCodeAt(i) === 32) i++;
          const start = i;
          while (i < line.length && line.charCodeAt(i) !== 32) i++;
          return start === i ? NaN : Number(line.slice(start, i));
        };
        const pid = num();
        const ppid = num();
        const cpu = num();
        const rssKb = num();
        if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
        rows.set(pid, {
          cpu: Number.isFinite(cpu) ? cpu : 0,
          rssKb: Number.isFinite(rssKb) ? rssKb : 0,
          line, argsAt: i + 1,
        });
        const siblings = kids.get(ppid);
        if (siblings) siblings.push(pid); else kids.set(ppid, [pid]);
      }

      // Pass 2 — walk down from each session's shell. `seen` guards against a
      // malformed tree (pid reuse between the two passes) turning into a loop.
      for (const root of roots) {
        const found: ProcSnapshot[] = [];
        const seen = new Set<number>([root]);
        const queue = [...(kids.get(root) ?? [])];
        while (queue.length) {
          const pid = queue.pop()!;
          if (seen.has(pid)) continue;
          seen.add(pid);
          const row = rows.get(pid);
          if (row) {
            found.push({ pid, cpu: row.cpu, rssKb: row.rssKb, args: row.line.slice(row.argsAt) });
          }
          const next = kids.get(pid);
          if (next) queue.push(...next);
        }
        if (found.length) byRoot.set(root, found);
      }
    } catch (e) {
      logger.debug(`process snapshot failed, keeping the last one: ${e}`);
      return null;
    }
    return byRoot;
  }

  async listSessions(): Promise<Session[]> {
    const username = os.userInfo().username;

    const pids = [...this.sessions.values()].filter(s => s.pid > 0).map(s => ({ id: s.id, pid: s.pid }));

    // The session LIST is published every 2s (so a new pane shows up promptly),
    // but the per-session process stats behind it cost a `ps` of the whole
    // machine. Those stats only drive the CPU/mem chips, so they refresh on
    // their own slower clock and the list reuses the last snapshot in between.
    if (Date.now() - this.procInfoAt >= PROC_INFO_TTL_MS) {
      this.procInfoAt = Date.now();
      const descendantsByPid = await this.snapshotDescendants(new Set(pids.map(p => p.pid)));
      if (descendantsByPid) {
        this.procInfo.clear();
        for (const { id, pid } of pids) {
          const children = descendantsByPid.get(pid) ?? [];
          let isClaudeCode = false, isCodex = false, isOpencode = false, isAntigravity = false, isCopilot = false, isGrok = false, isCursor = false, isHermes = false, isPi = false, cpuPercent = 0, memMb = 0;
          for (const c of children) {
            const app = detectAgentApp(c.args);
            if (app === 'claude') isClaudeCode = true;
            else if (app === 'codex') isCodex = true;
            else if (app === 'opencode') isOpencode = true;
            else if (app === 'hermes') isHermes = true;
            else if (app === 'pi') isPi = true;
            else if (app === 'antigravity') isAntigravity = true;
            else if (app === 'copilot') isCopilot = true;
            else if (app === 'grok') isGrok = true;
            else if (app === 'cursor') isCursor = true;
            cpuPercent += c.cpu; memMb += c.rssKb / 1024;
          }
          this.procInfo.set(id, { isClaudeCode, isCodex, isOpencode, isAntigravity, isCopilot, isGrok, isCursor, isHermes, isPi, cpuPercent: Math.round(cpuPercent * 10) / 10, memMb: Math.round(memMb) });
          // Any child at all means the shell isn't just sitting at a prompt.
          const sess = this.sessions.get(id);
          if (sess) sess.liveApp = children.length > 0;
        }
      }
    }
    const processInfo = this.procInfo;

    return [...this.sessions.values()].map(sess => {
      const procs = processInfo.get(sess.id);
      const git = this.getGitInfo(sess.path);
      if (procs) {
        const newType = procs.isClaudeCode ? 'claude' : procs.isCodex ? 'codex' : procs.isPi ? 'pi' : procs.isOpencode ? 'opencode' : procs.isHermes ? 'hermes' : procs.isAntigravity ? 'antigravity' : procs.isCopilot ? 'copilot' : procs.isGrok ? 'grok' : procs.isCursor ? 'cursor' : null;
        if (newType && sess.sessionType !== newType) { sess.sessionType = newType; this.persist(); }
      }
      return {
        id: sess.id, name: sess.name, path: sess.path, username,
        // KNOWN WRONG, and not a rename away from being right: this is the
        // moment *this server process* created its session object, not when
        // anything last happened in the pane. `createdAt` is `Date.now()` in
        // the restore paths too, so after a restart all 54 sessions carry the
        // identical stamp and it never moves again. Observed: every pane card
        // in the sidebar showing the same age, and the New Session dialog
        // sorting projects by it.
        //
        // Fixing it means deciding what counts as activity — output arriving,
        // a key sent, an agent state change — and stamping that. Nothing in
        // the UI will be right until then; `sessionLastEvent` in the store is
        // derived from this field, so it inherits the same wrongness.
        last_activity: Math.floor(sess.createdAt / 1000),
        busy: this.isSessionBusy(sess.id), fresh: this.isSessionFresh(sess.id),
        // **Blocked on a person**, which is not the same question as busy and
        // cannot be derived from it: an agent on a permission prompt prints
        // nothing and burns no CPU, so only the hooks know. Carried on the
        // session because the native view has to refuse to type into a pane
        // holding a yes/no selector — see NativePane. It flips twice a turn at
        // most, so it costs the sidebar nothing.
        agentWaiting: this.agentStateOf(sess.id) === 'waiting',
        isClaudeCode: procs?.isClaudeCode ?? false,
        isCodex: procs?.isCodex ?? false, isOpencode: procs?.isOpencode ?? false, isHermes: procs?.isHermes ?? false,
        isPi: procs?.isPi ?? false,
        isAntigravity: procs?.isAntigravity ?? false, isCopilot: procs?.isCopilot ?? false, isGrok: procs?.isGrok ?? false, isCursor: procs?.isCursor ?? false,
        cpuPercent: procs?.cpuPercent ?? 0, memMb: procs?.memMb ?? 0,
        isHeadless: sess.isHeadless, sideOf: sess.sideOf, ...git,
        // Hook-reported, newest first. `git` above carries the PR of the
        // session's *branch*; this carries the ones its agent actually
        // touched, which is the only answer for a branch with no PR of its
        // own (a local checkout of someone else's, or work on main).
        prRefs: this.sessionRefs.get(sess.id),
        // How full the agent's context is, from its own transcript — re-read
        // only when that file has actually changed. See contextTokens.
        ...(() => {
          const ctx = this.contextTokens(sess.id);
          // `ctxLimit` only rides along when the agent wrote one down — Codex
          // does, Claude Code does not. See readContextTokens.
          return ctx ? { ctxTokens: ctx.used, ...(ctx.limit ? { ctxLimit: ctx.limit } : {}) } : {};
        })(),
      };
    });
  }

  /**
   * How full this pane's agent context is, or undefined when there is no
   * agent, no transcript, or no turn recorded yet.
   *
   * **Stat first, read only if it moved.** The number changes exactly when the
   * agent replies, and replying is what moves the transcript's mtime — so an
   * idle pane costs one `statSync` and nothing else. Re-reading the 256KB tail
   * for every pane on every sweep would be megabytes a second spent on a
   * number that had not changed: this runs in the session list, which is built
   * every couple of seconds for every pane.
   */
  private contextTokens(sessionId: string): ContextUsage | undefined {
    const path = this.resolveAgentTranscript(sessionId);
    if (!path) return undefined;
    try {
      const { mtimeMs } = statSync(path);
      const hit = this.ctxCache.get(sessionId);
      // There IS an agent here, so a transcript with no usage in it yet means
      // zero, not unknown. Reporting nothing would read as "this pane cannot
      // tell you", when the true answer is that it has not spent anything.
      if (hit && hit.mtimeMs === mtimeMs) return hit.usage ?? { used: 0 };
      const usage = readContextTokens(path);
      this.ctxCache.set(sessionId, { mtimeMs, usage });
      return usage ?? { used: 0 };
    } catch {
      // The transcript was moved or removed under us. Nothing to report, and
      // the next reply makes a new one.
      return undefined;
    }
  }

  // ── Git & PR cache ───────────────────────────────────────────────────────

  getGitInfo(path: string): { gitRoot?: string; gitBranch?: string; gitDirty?: boolean; prNum?: number; prState?: string; prUrl?: string } {
    const cached = this.gitCache.get(path);
    if (!cached || !cached.gitRoot) return {};
    const info: any = { gitRoot: cached.gitRoot };
    if (cached.branch) info.gitBranch = cached.branch;
    if (cached.dirty) info.gitDirty = true;
    const pr = this.prCache.get(path);
    if (pr) { info.prNum = pr.prNum; info.prState = pr.prState; info.prUrl = pr.prUrl; }
    return info;
  }

  private async _refreshGitCache(): Promise<void> {
    const paths = new Set([...this.sessions.values()].map(s => s.path).filter(Boolean));
    const results = await mapLimit(Array.from(paths), EXEC_CONCURRENCY, async (cwd) => {
      try {
        // One rev-parse for all three values (it accepts multiple options and
        // answers in order), and a bounded number of paths in flight — this
        // sweep used to fire 4 commands × every path at once.
        const [revs, status] = await Promise.all([
          execAsync(nice(`git -C ${sh(cwd)} rev-parse --show-toplevel --git-common-dir --abbrev-ref HEAD 2>/dev/null`), { timeout: 3000 }).then(r => r.stdout.trim()).catch(() => ''),
          execAsync(nice(`git -C ${sh(cwd)} status --short 2>/dev/null`), { timeout: 3000 }).then(r => r.stdout.trim()).catch(() => ''),
        ]);
        const [toplevel = '', commonDir = '', branch = ''] = revs.split('\n').map(l => l.trim());
        if (!toplevel) return { cwd, gitRoot: null, branch: null, dirty: false };
        let gitRoot = toplevel;
        if (commonDir && commonDir !== '.git') {
          const absCommon = commonDir.startsWith('/') ? commonDir : join(cwd, commonDir);
          gitRoot = absCommon.replace(/\/\.git\/?$/, '');
        }
        return { cwd, gitRoot, branch: branch === 'HEAD' ? null : branch || null, dirty: status.length > 0 };
      } catch { return { cwd, gitRoot: null, branch: null, dirty: false }; }
    });
    for (const r of results) this.gitCache.set(r.cwd, { gitRoot: r.gitRoot, branch: r.branch, dirty: r.dirty });
  }

  private async _refreshPRCache(): Promise<void> {
    const entries = Array.from(this.gitCache.entries()).filter(([, v]) => v.branch);
    const results = await mapLimit(entries, EXEC_CONCURRENCY, async ([cwd]) => {
      try {
        const { stdout } = await execAsync(nice(`gh pr view --json url,number,state 2>/dev/null`), { cwd, timeout: 5000 });
        const pr = JSON.parse(stdout.trim());
        if (pr.number && pr.state) return { cwd, pr: { prNum: pr.number, prState: pr.state, prUrl: pr.url || '' } };
      } catch {}
      return { cwd, pr: null };
    });
    for (const r of results) this.prCache.set(r.cwd, r.pr);
  }

  // ── Misc ─────────────────────────────────────────────────────────────────

  /** Every pane's shell pid → its session id, for telling which sheep a
   *  process on the machine belongs to. */
  sessionPids(): Map<number, string> {
    const out = new Map<number, string>();
    for (const [id, sess] of this.sessions) if (sess.pid > 0) out.set(sess.pid, id);
    return out;
  }

  async getSessionPid(sessionId: string): Promise<number | null> {
    return this.sessions.get(sessionId)?.pid ?? null;
  }

  /** Live working directory of the app running in the session's foreground
   *  (e.g. Claude Code), read from the OS rather than the OSC-7-tracked shell
   *  path — so relative paths an app prints resolve against ITS cwd. We read the
   *  shell's direct child (the foreground app) and fall back to the shell itself.
   *  Returns null if nothing resolves; callers fall back to the tracked path. */
  async getForegroundCwd(sessionId: string): Promise<string | null> {
    const sess = this.sessions.get(sessionId);
    if (!sess || sess.pid <= 0) return null;
    const isLinux = os.platform() === 'linux';

    const readCwd = async (pid: number): Promise<string> => {
      try {
        if (isLinux) {
          return await execAsync(`readlink /proc/${pid}/cwd 2>/dev/null`, { timeout: 2000 })
            .then(r => r.stdout.trim());
        }
        const { stdout } = await execAsync(`lsof -a -p ${pid} -d cwd -F n 2>/dev/null`, { timeout: 3000 });
        return stdout.split('\n').find(l => l.startsWith('n'))?.slice(1) ?? '';
      } catch { return ''; }
    };

    let childPids: number[] = [];
    try {
      const { stdout } = await execAsync(`pgrep -P ${sess.pid} 2>/dev/null`, { timeout: 2000 });
      childPids = stdout.trim().split('\n').filter(Boolean).map(n => parseInt(n, 10)).filter(n => n > 0);
    } catch { /* no children → fall back to shell */ }

    // Foreground app first (last-spawned child), then the shell as fallback.
    for (const pid of [...childPids.reverse(), sess.pid]) {
      const cwd = await readCwd(pid);
      if (cwd) return cwd;
    }
    return null;
  }

  /** null for an id that cannot name a file — this one comes in off a URL. */
  getScrollbackPath(sessionId: string): string | null {
    return isSafeSessionId(sessionId) ? join(RING_DIR, `${sessionId}.buf`) : null;
  }

  diagnostics(): object {
    // Per-session PTY details (PTYs live in the daemon; these are the bridge's view).
    const managedPtyDetails: { sessionId: string; pid: number; cols: number; rows: number }[] = [];
    for (const [id, s] of this.sessions) {
      managedPtyDetails.push({ sessionId: id, pid: s.pid, cols: s.cols, rows: s.rows });
    }

    // WebSocket client info (injected by server.ts).
    const wsDiag = (this as any)._wsClientsDiag?.() ?? { totalConnections: 0, clients: [] };

    return {
      type: 'direct-daemon',
      ringBufferSize: RING_SIZE,
      managedPtys: this.sessions.size,
      managedPtyDetails,
      scrollbackStreams: this.sessions.size,
      memBuffers: this.sessions.size,
      knownSessions: this.knownSessions.size,
      pubsubChannels: this.pubsub.channelStats(),
      serverMemory: process.memoryUsage(),
      websockets: wsDiag,
    };
  }

  // ── Persistence ──────────────────────────────────────────────────────────

  /** Write one session's state. Debounced per session by the store. */
  private persistSession(id: string): void {
    const sess = this.sessions.get(id);
    if (!sess) return;
    this.store.write(id, this.toStored(sess));
  }

  /** Write every session. Used where a change is not attributable to one. */
  private persist(): void {
    for (const id of this.sessions.keys()) this.persistSession(id);
  }

  private toStored(sess: DirectSession): StoredSession {
    const agent = this.agentState.get(sess.id);
    const turns = this.agentTurns.get(sess.id);
    const refs = this.sessionRefs.get(sess.id);
    return {
      name: sess.name, path: sess.path, sessionType: sess.sessionType,
      isHeadless: sess.isHeadless,
      sideOf: sess.sideOf,
      modes: sess.modes && sess.modes.size ? [...sess.modes] : undefined,
      agent,
      turns: turns?.length ? turns : undefined,
      refs: refs?.length ? refs : undefined,
      agentSession: this.agentSessions.get(sess.id),
    };
  }


  /** Coalesced persist for mode changes. An interactive shell re-emits
   *  bracketed-paste (?2004h/l) around every command, so writing the file
   *  synchronously on each transition would mean two writes per command. */
  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist();
    }, PERSIST_DEBOUNCE_MS);
  }

  private async restoreSessions(): Promise<void> {
    // Bring the old single-file registry across before reading, once.
    this.store.migrateFromLegacyFile(msg => logger.info(msg));
    const saved = this.loadSaved();
    const entries = Object.entries(saved);
    if (entries.length === 0) return;

    // Check which sessions the daemon still has alive
    let daemonSessions: { id: string; pid: number; cwd?: string }[] = [];
    try {
      const resp = await this.daemon.request({ type: 'list' });
      daemonSessions = resp.sessions ?? [];
    } catch {}
    const daemonMap = new Map(daemonSessions.map(s => [s.id, s]));

    // Read once for the whole restore rather than per session: it is one file
    // read, and a setting that changed halfway through would resume some panes
    // and not others.
    const resumeAgents = readAiConfig().resumeAgents;

    for (const [id, info] of entries) {
      // The agent keeps running across a server restart, so a "busy" it
      // reported before we went down is still true — that is the point of
      // persisting it. Anything past the trust window is dropped rather than
      // restored: an agent that died while we were down would otherwise come
      // back busy and stay that way, with no hook left to say otherwise.
      if (info.agent && Date.now() - info.agent.at <= AGENT_STATE_TTL_MS) {
        this.agentState.set(id, {
          state: info.agent.state as AgentState,
          source: info.agent.source,
          at: info.agent.at,
        });
      }
      // `turn` is the pre-history shape: one exchange, written by every build
      // before turn history existed. Read as a one-entry history so an upgrade
      // does not throw away the turn a running session is about to be named
      // from.
      if (info.turns?.length) this.agentTurns.set(id, info.turns.slice(0, MAX_TURN_HISTORY));
      else if (info.turn) this.agentTurns.set(id, [info.turn]);
      // Unlike the agent's state this has no shelf life: a PR the session was
      // working on before the restart is still the PR it is working on.
      if (info.refs?.length) this.sessionRefs.set(id, info.refs);
      // Same reasoning: the pane's agent is still the same conversation it was
      // before the restart, and its transcript is still on disk.
      if (info.agentSession) this.agentSessions.set(id, info.agentSession);

      const ring = new RingBuffer(RING_SIZE);
      ring.loadFrom(join(RING_DIR, `${id}.buf`));

      if (daemonMap.has(id)) {
        // Still alive in the proxy — reconnect. The path comes from our own
        // record, which parseOsc7 keeps current: the proxy only ever knew the
        // directory a shell was *spawned* in, and for a pooled shell that is
        // the pool's $HOME rather than the session's own directory.
        const ds = daemonMap.get(id)!;
        const sess: DirectSession = {
          id, name: info.name, path: info.path, pid: ds.pid,
          ring, cols: 120, rows: 40, createdAt: Date.now(), sessionType: info.sessionType,
          isHeadless: info.isHeadless, ...(info.sideOf ? { sideOf: info.sideOf } : {}),
        };
        // Seed sticky modes from the LAST PERSISTED SET, then replay the ring
        // over it. The persisted set is what survives a long-running app whose
        // startup sequences have rolled off the ring; replaying the ring on top
        // applies anything that changed since (e.g. the app exited and reset
        // alt-screen). Ring-only seeding silently lost mouse tracking for a
        // live Claude Code on every server restart — the pane then had no
        // working scroll until the app itself was restarted.
        sess.modes = new Set(info.modes ?? []);
        trackPrivateModes(sess.modes, ring.read());
        this.sessions.set(id, sess);
        await this.daemon.request({ type: 'subscribe', id });
        const num = parseInt(id.replace('direct-', ''), 10);
        if (num >= this.nextId) this.nextId = num + 1;
        logger.info(`Reconnected to live session: ${id} (${info.name})`);
      } else {
        // Session died (reboot). List it now, with its scrollback, so its pen
        // survives; its fresh shell starts from a bounded queue (see
        // startRestoredShells) — starting every login shell at once is what
        // made a reboot take minutes.
        const sess: DirectSession = {
          id, name: info.name, path: info.path, pid: 0,
          ring, cols: 120, rows: 40, createdAt: Date.now(), sessionType: info.sessionType,
          isHeadless: info.isHeadless, ...(info.sideOf ? { sideOf: info.sideOf } : {}),
        };
        this.sessions.set(id, sess);
        const num = parseInt(id.replace('direct-', ''), 10);
        if (num >= this.nextId) this.nextId = num + 1;
        // The shell is fresh, so whatever agent was running in this pane is
        // gone with the machine. `sessionType` is the last agent seen in it,
        // and its conversation is still on disk — start it again on the pane's
        // own directory. A headless pane is sheepit's own singleton PTY, not
        // somebody's work, so it is left alone.
        let resume = info.sessionType ? AGENT_RESUME_COMMANDS[info.sessionType] : undefined;
        // Claude was mid-turn when the machine went (its last reported state
        // was busy or a prompt): `-c` brings the conversation back idle, so
        // also hand it a prompt to carry on. Only those — an idle one woken
        // too would cost a turn over its whole context for nothing.
        if (resume && info.sessionType === 'claude' && (info.agent?.state === 'busy' || info.agent?.state === 'waiting')) {
          resume += ` '${CONTINUE_AFTER_RESTART}'`;
        }
        const doResume = resume && !info.isHeadless && resumeAgents;
        this.restoreQueue.push({ id, ...(doResume ? { resume } : {}) });
      }
    }
    // Headless shells (side and scratch terminals) last: nobody is waiting on them.
    this.restoreQueue.sort((a, b) =>
      Number(!!this.sessions.get(a.id)?.isHeadless) - Number(!!this.sessions.get(b.id)?.isHeadless));
    if (this.restoreQueue.length) {
      logger.info(`Starting ${this.restoreQueue.length} restored shells, ${RESTORE_CONCURRENCY} at a time`);
      this.startRestoredShells();
    }

    // Prime `liveApp` before any client can reconnect. Without this the first
    // connect after a restart (which is exactly when every pane reconnects)
    // would see `undefined`, decide "no app running", and force mouse tracking
    // off on panes whose full-screen app is very much alive.
    await this.refreshLiveApps();
  }

  /** Refresh `liveApp` for every session: does its PTY have a child process? */
  private async refreshLiveApps(): Promise<void> {
    const pids = new Set([...this.sessions.values()].map(s => s.pid).filter(p => p > 0));
    const childrenByPid = await this.snapshotDescendants(pids);
    if (!childrenByPid) return;
    for (const sess of this.sessions.values()) {
      sess.liveApp = sess.pid > 0 && (childrenByPid.get(sess.pid)?.length ?? 0) > 0;
    }
  }

  private loadSaved(): Record<string, StoredSession> {
    return this.store.readAll();
  }


  /** Persist rings that changed since the last flush.
   *
   *  This used to write every session unconditionally — 34 × 256 KB of
   *  synchronous `writeFileSync` every 10 seconds, which blocked the event loop
   *  (and therefore keystroke delivery) for hundreds of milliseconds. Idle
   *  sessions are skipped outright now; `stop()` still calls this to get a final
   *  flush, so nothing is lost on shutdown. */
  private flushRings(sync = false): void {
    for (const [id, sess] of this.sessions) {
      if (this.flushedVersions.get(id) === sess.ring.version) continue;

      if (sync) {
        // Shutdown path: the process is going away, so the write must land
        // before we return.
        try {
          sess.ring.saveTo(join(RING_DIR, `${id}.buf`));
          this.flushedVersions.set(id, sess.ring.version);
        } catch { /* nothing left to retry into */ }
        continue;
      }

      // A previous write for this session is still in flight; the next tick
      // picks up whatever it missed.
      if (this.ringWritesInFlight.has(id)) continue;

      // Snapshot version and bytes together, before yielding: the ring keeps
      // taking output while the write is in flight, and marking that newer
      // content as flushed would lose it.
      const version = sess.ring.version;
      const bytes = sess.ring.snapshotBytes();
      this.ringWritesInFlight.add(id);
      writeFile(join(RING_DIR, `${id}.buf`), bytes)
        .then(() => { this.flushedVersions.set(id, version); })
        .catch(() => { /* retry on the next tick */ })
        .finally(() => { this.ringWritesInFlight.delete(id); });
    }
  }
}
