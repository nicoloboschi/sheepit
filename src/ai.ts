import { readFileSync, writeFileSync, mkdirSync, openSync, readSync, closeSync, fstatSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { configDir } from './paths.js';
import { logger } from './server.js';
import type { DirectBridge } from './direct-bridge.js';
import { readOpeningPrompt } from './agent-info.js';

/** The namer's CLI was killed rather than having failed.
 *
 *  Worth its own type because it is worth retrying and an ordinary failure is
 *  not: the CLI dying by signal 50ms after spawn, with no output, is the
 *  machine refusing to start it — on a box deep in swap, macOS kills a fresh
 *  ~150MB process at exec. Seconds later there is usually room. */
const CONFIG_PATH = join(configDir(), 'config.json');

/**
 * What is left of the naming config now that nothing calls a model.
 *
 * A pane is named from the title Claude Code writes into its own transcript
 * (see readAgentTitle), so there is no provider to choose, no CLI to point at
 * and no prompt to tune — only whether to do it, and how often to look.
 */
export interface AIConfig {
  autoNaming: boolean;
  autoNamingIntervalSecs: number;
  /** Start the agent again in a pane whose shell died with the machine.
   *  Read at startup by the session restore in `direct-bridge.ts`; see
   *  AGENT_RESUME_COMMANDS there for what it types. */
  resumeAgents: boolean;
}

const AI_DEFAULTS: AIConfig = {
  autoNaming: true,
  autoNamingIntervalSecs: 30,
  resumeAgents: true,
};

/**
 * The settings, read fresh from disk.
 *
 * Module-level rather than only a method, because session restore needs it
 * before an AIService exists — the bridge is started first, and restoring is
 * the one moment `resumeAgents` matters.
 */
export function readAiConfig(): AIConfig {
  try {
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    const data = JSON.parse(raw);
    return {
      // `aiEnabled` was the master switch over a naming pipeline that no
      // longer exists. It is still honoured as an off switch so a profile
      // that turned naming off does not have it turned back on by upgrading.
      autoNaming: (data.aiEnabled ?? true) && (data.aiAutoNaming ?? AI_DEFAULTS.autoNaming),
      autoNamingIntervalSecs: data.aiAutoNamingIntervalSecs ?? AI_DEFAULTS.autoNamingIntervalSecs,
      resumeAgents: data.aiResumeAgents ?? AI_DEFAULTS.resumeAgents,
    };
  } catch {
    return { ...AI_DEFAULTS };
  }
}

/**
 * What a pane is called after `/clear` wiped its context.
 *
 * `/clear` shears the session: everything it knew is gone, so leaving the old
 * name on it is actively misleading — the pen card would still advertise work
 * the agent can no longer remember doing.
 *
 * A dash rather than the directory's name, which is what this used to be. The
 * pane bar already carries the cwd as the title's subtitle, so naming the pane
 * after its directory said the same thing twice, and it read as a *name* —
 * indistinguishable from a pane deliberately called after its project. A dash
 * says the honest thing: nothing yet. It is short-lived now in a way it was
 * not before, because the agent writes a title of its own within a turn or two
 * and this is only what stands there until it does.
 */
export const CLEARED_SESSION_NAME = '-';

/** What older builds wrote there, kept only so those panes can be moved on. */
const LEGACY_CLEARED_NAME = 'freshly shorn';

/** Strip the decoration a model wraps a short answer in.
 *
 *  Asked for a name, a model will sometimes answer with a markdown code span
 *  or a quoted string. Storing that verbatim produced a live session actually
 *  called `` `pytest` `` — and worse, the backticks then failed
 *  _looksLikeOurOutput(), so the namer no longer recognised the name as its
 *  own and refused to ever rename it again. A name that locks the namer out of
 *  fixing it is the worst possible failure here. */
export function stripNameDecoration(raw: string): string {
  let name = raw.trim();
  // Peel repeatedly: `"**name**"` happens.
  for (let i = 0; i < 4; i++) {
    const before = name;
    name = name
      .replace(/^`+([\s\S]*?)`+$/, '$1')
      .replace(/^\*\*([\s\S]*?)\*\*$/, '$1')
      .replace(/^\*([\s\S]*?)\*$/, '$1')
      .replace(/^_([\s\S]*?)_$/, '$1')
      .replace(/^"([\s\S]*?)"$/, '$1')
      .replace(/^'([\s\S]*?)'$/, '$1')
      .trim();
    if (name === before) break;
  }
  return name;
}

/**
 * The shape of a name this service assigns.
 *
 * These three constants and the two functions below are ONE definition used
 * from both ends, and that is the entire point. Ownership of a name lives only
 * in memory, so after a restart the namer works out which names are its own by
 * looking at their shape — and it used to recognise a *narrower* set than it
 * was willing to write. Any name outside the overlap was written once and then
 * disowned forever: isRenameable() said no, the sweep skipped it in silence,
 * and that pane could never be renamed again.
 *
 * Four ways a name could land outside it, all of them real: an underscore or a
 * dot (`rrf cross_encoder benchmark`, `compare 0.9.1 pr regression` — both
 * frozen live sessions), a capital letter, more than six words, or 61-80
 * characters, since the writer's cap was 80 and the reader's 60.
 *
 * So the writer no longer stores anything the reader cannot claim:
 * normalizeAssignedName() is total, and its output always satisfies
 * looksLikeAssignedName(). Widening the charset to include `_` and `.` is the
 * other half — it is what lets the already-frozen sessions be reclaimed rather
 * than merely stopping new ones freezing.
 */
/* Uppercase is in the charset because Claude Code's own `ai-title` is Sentence
 * case ("Litellm-sdk bedrock support") and that title is now a naming source.
 * A reader that could not claim it would freeze every pane it named — the
 * failure this whole contract exists to prevent. It also reclaims the names
 * older writers produced before the identifier rule, which is why panes called
 * "check PR 1251 CI" had been stuck since it landed.
 *
 * `#` is here for the reader alone — normalizeAssignedName strips `#123`, so
 * the writer can never produce one. It is the only way to reclaim the names
 * written before the identifier rule ("merge pr #1837"), which were otherwise
 * frozen for good: disowned at every restart, and refused by isRenameable.
 *
 * The cost is real and was taken deliberately: a short name typed by hand is
 * now claimable too, so the namer may replace it. The shape test is the only
 * ownership signal there is after a restart. */
const NAME_CHARSET = /^[A-Za-z][A-Za-z0-9 ._#-]*$/;
const MAX_NAME_WORDS = 6;
const MAX_NAME_LEN = 60;

/** Could this name have come from us? Drives ownership after a restart.
 *
 *  Deliberately a shape test and not a memory: the alternative is persisting
 *  ownership, and a name we cannot recognise is one we can never fix. */
export function looksLikeAssignedName(raw: string): boolean {
  const name = stripNameDecoration(raw);
  // The cleared placeholder is ours by definition and cannot pass the charset
  // below — it has no letter to lead with. Without this line every pane that
  // was cleared would freeze on the dash at the next restart, disowned and
  // then refused by isRenameable: the exact failure this pair exists for.
  if (name === CLEARED_SESSION_NAME) return true;
  if (!name || name.length > MAX_NAME_LEN) return false;
  if (!NAME_CHARSET.test(name)) return false;
  const words = name.split(/\s+/).filter(Boolean);
  return words.length >= 1 && words.length <= MAX_NAME_WORDS;
}

/** Coerce the agent's title into a name we will still recognise as ours.
 *
 *  Returns null when there is nothing usable left, which the caller treats as
 *  "decline to rename" — leaving the old name alone is always better than
 *  storing one that locks us out.
 *
 *  This is now **only** the writer/reader contract: the charset, the word cap,
 *  the length cap, and a letter to lead with. Nothing here judges what the
 *  title says.
 *
 *  It used to take identifiers out — PR and issue numbers, uuids, commit
 *  hashes — and that rule outlived its reason. It was written to police a
 *  model *we* called, with a prompt of six rules it might not follow. Nothing
 *  calls a model any more: the name is the title Claude Code wrote for its own
 *  session, chosen by the agent doing the work, and second-guessing it costs
 *  more than it saves. A day of PR review made that plain — every title came
 *  back as `hindsight#4066`, `hindsight pull request 4015`, and the rule
 *  reduced three different pens to the word "hindsight", which is also the
 *  name of the directory each of them is in. The number *was* the work.
 *
 *  Out-of-charset runs become spaces rather than being deleted, so `feat/foo`
 *  reads as two words instead of one portmanteau. `_`, `.` and `#` survive:
 *  they are part of an identifier the user would recognise, and `#` was
 *  already in NAME_CHARSET — the reader has always claimed these. */
export function normalizeAssignedName(raw: string, opts?: { keepCase?: boolean }): string | null {
  const decorated = stripNameDecoration(raw);
  let name = (opts?.keepCase ? decorated : decorated.toLowerCase())
    .replace(/[^A-Za-z0-9 ._#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // The charset requires a letter first; a name that is only punctuation and
    // digits has nothing to lead with and is rejected below.
    .replace(/^[^A-Za-z]+/, '')
    .trim();

  const words = name.split(' ').filter(Boolean).slice(0, MAX_NAME_WORDS);
  // Drop whole words before cutting one in half — a truncated word reads as a
  // bug, a shorter name just reads as a shorter name.
  while (words.length > 1 && words.join(' ').length > MAX_NAME_LEN) words.pop();
  name = words.join(' ').slice(0, MAX_NAME_LEN).trim();

  return looksLikeAssignedName(name) ? name : null;
}

/**
 * The title Claude Code gave its own session.
 *
 * Claude writes an `ai-title` row into its transcript every turn, and it is a
 * better name than anything we can derive: it is written by the agent doing
 * the work, from the whole conversation rather than the last three exchanges,
 * and it costs no model call of ours. "Litellm-sdk bedrock support" is what it
 * produced for a pane our own namer had called "merge".
 *
 * Codex has no equivalent — its rollouts carry `session_meta`, `turn_context`
 * and `response_item` and no title anywhere — so those panes still go to the
 * namer. This returning null is the normal case for half the flock, not a
 * failure.
 *
 * Read from the tail: a transcript runs to hundreds of megabytes, the rows are
 * one per turn, and only the last one is the current title.
 */
export function readAgentTitle(transcriptPath: string): string | null {
  const t = readAgentTitles(transcriptPath);
  return t.custom ?? t.ai;
}

/** Both titles from the tail: `custom` is the person's `/rename`, `ai` the
 *  agent's own. Either may be null. */
export function readAgentTitles(transcriptPath: string): { custom: string | null; ai: string | null } {
  const TAIL = 256 * 1024;
  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    // A tail almost always starts mid-line; that first partial line is dropped
    // rather than parsed, and it can never be the last title anyway.
    //
    // A `custom-title` row is the name the person gave with `/rename`, and it
    // beats the agent's own: Claude Code re-appends it near the end, so the
    // tail holds it for as long as it holds an `ai-title`.
    const lines = buf.toString('utf8').split('\n');
    let aiTitle: string | null = null;
    for (let i = lines.length - 1; i >= 1; i--) {
      const line = lines[i]!;
      const custom = line.includes('"custom-title"');
      if (!custom && (aiTitle || !line.includes('"ai-title"'))) continue;
      try {
        const row = JSON.parse(line) as { type?: string; aiTitle?: unknown; customTitle?: unknown };
        if (row.type === 'custom-title' && typeof row.customTitle === 'string' && row.customTitle.trim()) {
          return { custom: row.customTitle.trim(), ai: aiTitle };
        }
        if (!aiTitle && row.type === 'ai-title' && typeof row.aiTitle === 'string' && row.aiTitle.trim()) {
          aiTitle = row.aiTitle.trim();
        }
      } catch { /* a row we cannot read is not a title */ }
    }
    return { custom: null, ai: aiTitle };
  } catch {
    return { custom: null, ai: null };
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* already gone */ }
  }
}

/** What a transcript says about its own context: how much is in it, and — only
 *  when the agent actually writes it down — how much fits. */
export interface ContextUsage {
  /** Tokens in the prompt as of the last turn. */
  used: number;
  /** The model's context window, when the transcript records it. Codex does;
   *  Claude Code does not. Absent means "we do not know", never "unlimited". */
  limit?: number;
}

/**
 * How full the agent's context is — or null when the transcript does not say.
 *
 * Both agents record it, in different places, and both are read here:
 *
 *  - **Claude Code** puts a `usage` block on every assistant row. The prompt is
 *    `input + cache_read + cache_creation`. The cached part is nearly all of
 *    it — a real 451k-token session reports `input_tokens: 32` — so leaving it
 *    out would report every long session as empty.
 *  - **Codex** writes an `event_msg` row whose payload type is `token_count`.
 *    `info.last_token_usage.input_tokens` is the last prompt, already summed
 *    (its `cached_input_tokens` is a subset of it, not an addition).
 *
 * Read from the tail, for the reason `readAgentTitle` is: these files run to
 * tens of megabytes, and only the last row is current. One 47MB transcript
 * carried 88 assistant rows in its final 256KB, so the tail is never the
 * binding constraint.
 *
 * ### Only Codex says how much fits
 *
 * Codex writes `info.model_context_window` (258400 on a real gpt-5.4 rollout)
 * beside the count, so its panes can be shown as a **percentage**, exactly and
 * with nothing maintained by hand.
 *
 * **Claude Code records no window size anywhere.** Not on the usage block, not
 * on a system row, not in a hook payload — Claude Code's own status line gets
 * `context_window.context_window_size` from the status-line interface, which is
 * a different channel from the transcript and one nothing here is on. The
 * `cost-state` row's `modelUsage` map does key a 1M session as
 * `claude-opus-5[1m]`, and that is the *only* trace of the window in the file:
 * it is undocumented, it is absent from roughly half of the live transcripts on
 * this machine, it sometimes sits thousands of lines from the tail, and its
 * keys include whatever model a subagent happened to use. Guessing 200k from
 * its absence would report a 1M session at 536k tokens as **268% full**, which
 * is not merely wrong but wrong in the alarming direction. So Claude panes show
 * the count, and that is a limitation of the transcript rather than a choice.
 *
 * `used` is what is *used*, not what fits, and it drops after a compaction —
 * which is correct: it really did.
 *
 * Codex's older `token_usage_record` row is still read as a fallback. Current
 * Codex does not write it at all, which is why Codex panes had stopped
 * reporting any context: the row type was right when it was written and the
 * agent moved on.
 */
export function readContextTokens(transcriptPath: string): ContextUsage | null {
  const TAIL = 256 * 1024;
  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    // A *truncated* tail starts mid-line, and that first partial line is
    // dropped rather than parsed. When the whole file fitted, line 0 is a
    // complete row and must be read — otherwise a transcript with only one
    // turn in it, which is every session that has just started, reports
    // nothing at all.
    const lines = buf.toString('utf8').split('\n');
    const first = size > length ? 1 : 0;
    for (let i = lines.length - 1; i >= first; i--) {
      const line = lines[i]!;
      // Cheap gate before the JSON parse. `token_count` carries
      // `last_token_usage`, which contains "usage" too — but `model_context_window`
      // is the only string unique to the row that matters, so both are checked.
      if (!line.includes('"usage"') && !line.includes('"token_count"')) continue;
      let row: any;
      try { row = JSON.parse(line); } catch { continue; }

      const usage = row?.message?.usage;
      if (usage) {
        // Claude Code and Pi both hang the block off the reply row; only the
        // field names differ, and one of the two sets is always absent, so
        // adding both is the whole of telling them apart. Neither writes a
        // window size, so neither gets a limit.
        const n = (Number(usage.input_tokens) || 0)
          + (Number(usage.cache_read_input_tokens) || 0)
          + (Number(usage.cache_creation_input_tokens) || 0)
          + (Number(usage.input) || 0)
          + (Number(usage.cacheRead) || 0)
          + (Number(usage.cacheWrite) || 0);
        if (n > 0) return { used: n };
      }

      // Codex, current shape.
      if (row?.payload?.type === 'token_count') {
        const info = row.payload.info ?? {};
        const n = Number(info?.last_token_usage?.input_tokens) || 0;
        const limit = Number(info?.model_context_window) || 0;
        if (n > 0) return limit > 0 ? { used: n, limit } : { used: n };
      }

      // Codex, older shape. Carries no window size.
      if (row?.type === 'token_usage_record') {
        const n = Number(row?.payload?.usage?.input_tokens) || 0;
        if (n > 0) return { used: n };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* already gone */ }
  }
}

export function isRenameable(name: string, path: string | undefined, ownedName: string | undefined): boolean {
  const basename = path?.split('/').filter(Boolean).pop() ?? 'shell';
  const isDefaultName = name === basename
    || (name.startsWith(`${basename}-`) && /^\d+$/.test(name.slice(basename.length + 1)))
    || /^\d+$/.test(name)
    || /^(shell|zsh|bash|fish|sh)$/.test(name);
  return isDefaultName || ownedName === name;
}

export class AIService {
  private bridge: DirectBridge | null = null;
  private namingTimer: NodeJS.Timeout | null = null;
  /** When each session was last looked at, so a sweep is not a file read per
   *  pane per tick. Reading a title is cheap, but it is still a syscall. */
  private lastNamed = new Map<string, number>();
  /**
   * Names we assigned. If `session.name` still matches ours we own it and may
   * refresh it as the work moves on; if it does not, a human renamed it and we
   * leave it alone. In memory only — after a restart, ownership is worked out
   * from the name's shape (see looksLikeAssignedName).
   */
  private aiAssignedName = new Map<string, string>();
  /** The last `/rename` seen per pane, and the transcript mtime it came from.
   *  A *change* is applied even over a hand-typed name: it is a human's choice
   *  too, and sheepit's own renames reach the agent as `/rename` as well, so
   *  the two names stay one. The first sighting only records. */
  private customTitles = new Map<string, { mtime: number; title: string | null }>();

  getConfig(): AIConfig {
    return readAiConfig();
  }

  saveConfig(updates: Partial<AIConfig>): void {
    let data: Record<string, unknown> = {};
    try { data = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { /* fresh */ }
    if ('autoNaming' in updates) {
      data.aiAutoNaming = updates.autoNaming;
      // The old master switch is written too, or turning naming on here would
      // be silently overruled by an `aiEnabled: false` left in the file.
      data.aiEnabled = updates.autoNaming;
    }
    if ('autoNamingIntervalSecs' in updates) data.aiAutoNamingIntervalSecs = updates.autoNamingIntervalSecs;
    if ('resumeAgents' in updates) data.aiResumeAgents = updates.resumeAgents;
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(data, null, 2) + '\n');
  }

  setBridge(bridge: DirectBridge): void {
    this.bridge = bridge;
    // Ownership after a restart is worked out from each name's shape, since
    // nothing about it is persisted — see looksLikeAssignedName.
    this._seedAiAssignedNames().catch(e =>
      logger.debug(`name seed failed: ${e}`),
    );
  }

  private async _seedAiAssignedNames(): Promise<void> {
    if (!this.bridge) return;
    const sessions = await this.bridge.listSessions();
    for (const s of sessions) {
      if (looksLikeAssignedName(s.name)) {
        this.aiAssignedName.set(s.id, s.name);
        // Repair a claimed name on the spot when the agent's own title says
        // something better. Without this a pane frozen before the identifier
        // rule stays frozen in practice: the sweep only names a session whose
        // exchanges have changed, so an idle pane keeps a name like
        // "merge pr #1837" until someone happens to work in it again.
        const transcript = this.bridge.resolveAgentTranscript(s.id);
        const title = transcript ? readAgentTitle(transcript) : null;
        const better = title && normalizeAssignedName(title, { keepCase: true });
        if (better && better !== s.name) {
          this.aiAssignedName.set(s.id, better);
          await this.bridge.renameSession(s.id, better);
          logger.info(`AI naming: reclaimed ${s.id} "${s.name}" → "${better}"`);
        }
      }
      // Panes cleared by an older build carry that build's placeholder — the
      // literal string, so this is idempotent — and would otherwise sit on it
      // until someone renamed them by hand.
      if (s.name === LEGACY_CLEARED_NAME) {
        this.aiAssignedName.set(s.id, CLEARED_SESSION_NAME);
        await this.bridge.renameSession(s.id, CLEARED_SESSION_NAME);
        logger.info(`Naming: cleared pane ${s.id} → "${CLEARED_SESSION_NAME}"`);
      }
    }
    if (this.aiAssignedName.size > 0) {
      logger.debug(`AI naming: seeded ${this.aiAssignedName.size} tracked session name(s) for rescue`);
    }
  }


  start(): void {
    this.stop();
    const cfg = this.getConfig();
    if (!cfg.autoNaming) return;

    const intervalMs = (cfg.autoNamingIntervalSecs || 30) * 1000;
    this.namingTimer = setInterval(() => this._runAutoNaming(), intervalMs);
    logger.info(`Auto-naming started (every ${cfg.autoNamingIntervalSecs}s, from the agents' own titles)`);
  }

  stop(): void {
    if (this.namingTimer) {
      clearInterval(this.namingTimer);
      this.namingTimer = null;
    }
  }

  restart(): void {
    this.stop();
    this.start();
  }

  private async _runAutoNaming(): Promise<void> {
    if (!this.bridge) return;
    const cfg = this.getConfig();
    if (!cfg.autoNaming) return;

    const sessions = await this.bridge.listSessions();
    const now = Date.now();
    const minInterval = (cfg.autoNamingIntervalSecs || 30) * 1000;

    for (const session of sessions) {
      const lastTime = this.lastNamed.get(session.id) ?? 0;
      if (now - lastTime < minInterval) continue;

      // A fresh session has had nothing asked of it yet, so there is nothing
      // honest to name it after. This is not a nicety: another plugin's
      // SessionStart hook injects context, the agent answers it, and Stop
      // carries that answer to us as a turn — so a session cleared seconds ago
      // would be christened after whatever that plugin happened to talk about.
      // It stays as it is until a human asks it something, which is what
      // clears the flag (see clearSessionFresh).
      if ((session as { fresh?: boolean }).fresh) continue;

      // A sheepit rename still waiting to be typed into the agent: its
      // transcript has the old name, and reading it now would put that back.
      if (this.bridge.hasPendingAgentRename(session.id)) continue;
      if (await this._followAgentRename(session.id, session.name)) {
        this.lastNamed.set(session.id, Date.now());
        continue;
      }

      // Eligibility: we touch a session's name only if it's still a default
      // shell-ish name, OR it currently matches a name we previously assigned
      // (so we can refresh it as the user's work evolves). If the user has
      // manually renamed it to something that isn't on our books, leave it
      // alone. `direct-bridge.createSession` names duplicates "<basename>-2",
      // "<basename>-3", so those count as default too.
      if (!isRenameable(session.name, session.path, this.aiAssignedName.get(session.id))) continue;

      try {
        await this._nameSession(session.id);
      } finally {
        this.lastNamed.set(session.id, Date.now());
      }
    }
  }

  /** Apply a `/rename` done in the agent. True when it renamed the pane. */
  private async _followAgentRename(sessionId: string, current: string): Promise<boolean> {
    const transcript = this.bridge!.resolveAgentTranscript(sessionId);
    if (!transcript) return false;
    let mtime = 0;
    try { mtime = statSync(transcript).mtimeMs; } catch { return false; }
    const seen = this.customTitles.get(sessionId);
    if (seen && seen.mtime === mtime) return false;
    const title = readAgentTitles(transcript).custom;
    this.customTitles.set(sessionId, { mtime, title });
    if (!seen || !title || title === seen.title || title === current) return false;
    await this.bridge!.renameSession(sessionId, title);
    this.aiAssignedName.set(sessionId, title);
    logger.info(`Named ${sessionId} → "${title}" (agent /rename)`);
    return true;
  }

  /** The name this service last assigned to a session, if any. */
  assignedName(sessionId: string): string | undefined {
    return this.aiAssignedName.get(sessionId);
  }

  /** `/clear` happened: forget everything we knew about naming this session.
   *
   *  Ownership matters more than it looks. The sweep only renames a session
   *  whose name is a default OR one this service already assigned, so the name
   *  a clear leaves behind has to be one of those or the pane freezes there
   *  forever. Claiming whatever it was given makes that true without this
   *  having to know which of the two it is. */
  noteSessionCleared(sessionId: string, name: string): void {
    this.aiAssignedName.set(sessionId, name);
  }

  /**
   * Give a pane the name its agent gave itself.
   *
   * There used to be a model call here: three exchanges, a prompt with six
   * rules in it, a one-shot `claude -p` or `codex exec` per pane per sweep.
   * Claude Code writes an `ai-title` into its own transcript every turn — from
   * the whole conversation, not the last three turns — so the prompt was
   * paying a model to do worse what the file already said.
   *
   * Codex and Pi write no title anywhere in their transcripts, so those panes
   * fall back to the **first thing the human asked** (`readOpeningPrompt`).
   * It is the same material a title is made of, chosen by the person rather
   * than the agent, and it has one property a title does not: it never
   * changes, so a Codex pane is named once rather than renamed every turn.
   * Before this they kept the directory's name, which is the name every other
   * pane in the same checkout had too.
   */
  private async _nameSession(sessionId: string): Promise<void> {
    const transcript = this.bridge!.resolveAgentTranscript(sessionId);
    if (!transcript) return;
    const titles = readAgentTitles(transcript);
    // The person's own `/rename` is taken as typed, not reshaped like a title.
    if (titles.custom) {
      if (this.aiAssignedName.get(sessionId) === titles.custom) return;
      await this.bridge!.renameSession(sessionId, titles.custom);
      this.aiAssignedName.set(sessionId, titles.custom);
      logger.info(`Named ${sessionId} → "${titles.custom}" (agent /rename)`);
      return;
    }
    const title = titles.ai ?? readOpeningPrompt(transcript);
    if (!title) return;

    // Case is kept: the title is written Sentence case on purpose and reads as
    // a title. Identifiers still come out — a PR number says nothing about the
    // work, and the pane bar already shows it.
    const assigned = normalizeAssignedName(title, { keepCase: true });
    if (!assigned || this.aiAssignedName.get(sessionId) === assigned) return;

    await this.bridge!.renameSession(sessionId, assigned);
    this.aiAssignedName.set(sessionId, assigned);
    logger.info(`Named ${sessionId} → "${assigned}" (agent title)`);
  }
}
