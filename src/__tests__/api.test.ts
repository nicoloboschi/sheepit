import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import express from 'express'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { createApiRouter, rollupState, parsePorcelain, foldPerf } from '../api.js'
import type { DirectBridge } from '../direct-bridge.js'
import type { LogBuffer } from '../server.js'
import type { AIService } from '../ai.js'

// ── Mock bridge ──────────────────────────────────────────────────────────────

const mockSessions = [
  { id: '$0', name: 'shell', path: '/tmp', username: 'test', last_activity: 1000, busy: false },
]

const mockBridge: DirectBridge = {
  listSessions: vi.fn().mockResolvedValue(mockSessions),
  getSessionPid: vi.fn().mockResolvedValue(null),
  createSession: vi.fn().mockResolvedValue('$1'),
  renameSession: vi.fn().mockResolvedValue(undefined),
  renameAgent: vi.fn().mockReturnValue(false),
  closeSession: vi.fn().mockResolvedValue(undefined),
  getScrollbackPath: vi.fn().mockReturnValue('/tmp/nonexistent-scrollback.log'),
  diagnostics: vi.fn().mockReturnValue({
    managedPtys: 1,
    scrollbackStreams: 1,
    memBuffers: 0,
    knownSessions: 1,
    pubsubChannels: [],
    serverMemory: { rss: 100000, heapUsed: 50000, heapTotal: 80000, external: 1000, arrayBuffers: 500 },
  }),
} as unknown as DirectBridge

// ── Mock logBuffer ───────────────────────────────────────────────────────────

const mockLogBuffer: LogBuffer = {
  entries: vi.fn().mockReturnValue([]),
  subscribe: vi.fn().mockReturnValue(() => {}),
  log: vi.fn(),
} as unknown as LogBuffer

// ── Mock AI ──────────────────────────────────────────────────────────────────

const mockAI = {
  getConfig: vi.fn().mockReturnValue({
    autoNaming: false,
    autoNamingIntervalSecs: 30,
  }),
  saveConfig: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  restart: vi.fn(),
  setBridge: vi.fn(),
} as unknown as AIService

// ── Server setup ─────────────────────────────────────────────────────────────

let baseUrl: string
let server: ReturnType<typeof createServer>

beforeAll(() => {
  return new Promise<void>((resolve) => {
    const app = express()
    app.use(express.json())
    app.use('/api', createApiRouter(mockBridge, mockLogBuffer, mockAI))

    server = createServer(app)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo
      baseUrl = `http://127.0.0.1:${addr.port}/api`
      resolve()
    })
  })
})

afterAll(() => {
  return new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe('GET /api/version', () => {
  it('returns a version string', async () => {
    const res = await fetch(`${baseUrl}/version`)
    expect(res.status).toBe(200)
    const body = await res.json() as { version: string }
    expect(typeof body.version).toBe('string')
    expect(body.version.length).toBeGreaterThan(0)
  })
})

describe('GET /api/sessions', () => {
  it('returns session list from bridge', async () => {
    const res = await fetch(`${baseUrl}/sessions`)
    expect(res.status).toBe(200)
    const body = await res.json() as typeof mockSessions
    expect(Array.isArray(body)).toBe(true)
    expect(body[0]!.id).toBe('$0')
    expect(body[0]!.name).toBe('shell')
  })
})

describe('POST /api/sessions', () => {
  it('creates session and returns session_id', async () => {
    const res = await fetch(`${baseUrl}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '/tmp' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean; session_id: string }
    expect(body.ok).toBe(true)
    expect(body.session_id).toBe('$1')
    expect(mockBridge.createSession).toHaveBeenCalledWith('/tmp')
  })

  it('creates session without path', async () => {
    const res = await fetch(`${baseUrl}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean }
    expect(body.ok).toBe(true)
  })
})

describe('POST /api/sessions/:id/rename', () => {
  it('renames session', async () => {
    const res = await fetch(`${baseUrl}/sessions/$0/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'new-name' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean }
    expect(body.ok).toBe(true)
    expect(mockBridge.renameAgent).toHaveBeenCalledWith('$0', 'new-name')
    expect(mockBridge.renameSession).toHaveBeenCalledWith('$0', 'new-name')
  })

  it('returns 400 when name is missing', async () => {
    const res = await fetch(`${baseUrl}/sessions/$0/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toBe('name required')
  })

  it('returns 400 when name is blank', async () => {
    const res = await fetch(`${baseUrl}/sessions/$0/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ' }),
    })
    expect(res.status).toBe(400)
  })
})

describe('GET /api/diagnostics', () => {
  it('returns diagnostics with uptime', async () => {
    const res = await fetch(`${baseUrl}/diagnostics`)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toHaveProperty('managedPtys', 1)
    expect(body).toHaveProperty('scrollbackStreams', 1)
    expect(body).toHaveProperty('knownSessions', 1)
    expect(body).toHaveProperty('uptimeSeconds')
    expect(typeof body.uptimeSeconds).toBe('number')
  })
})

describe('GET /api/sessions/:id/scrollback', () => {
  it('returns 404 when scrollback file does not exist', async () => {
    const res = await fetch(`${baseUrl}/sessions/$0/scrollback`)
    expect(res.status).toBe(404)
  })
})

describe('GET /api/ai/config', () => {
  // Provider and CLI command are gone with the namer that used them: a pen is
  // named from the title the agent wrote itself.
  it('returns the naming config', async () => {
    const res = await fetch(`${baseUrl}/ai/config`)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toEqual({ autoNaming: false, autoNamingIntervalSecs: 30 })
  })
})

describe('POST /api/ai/config', () => {
  it('saves config and restarts AI', async () => {
    const res = await fetch(`${baseUrl}/ai/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoNaming: true }),
    })
    expect(res.status).toBe(200)
    const body = await res.json() as { ok: boolean }
    expect(body.ok).toBe(true)
    expect(mockAI.saveConfig).toHaveBeenCalled()
    expect(mockAI.restart).toHaveBeenCalled()
  })
})

// The pane bar's PR chip and the PR browser both paint CI state, for the same
// pull request, from this one function — so a disagreement between them would
// be two different answers to "is it green" on one screen.
describe('rollupState', () => {
  const rollup = (...s: string[]) => s.map(conclusion => ({ conclusion }))

  it('says nothing when there are no checks', () => {
    expect(rollupState(undefined)).toBe(null)
    expect(rollupState([])).toBe(null)
    expect(rollupState('not an array')).toBe(null)
  })

  it('passes only when every check is good', () => {
    expect(rollupState(rollup('SUCCESS'))).toBe('PASS')
    // Neutral and skipped are not failures — a skipped job is a job that had
    // nothing to do, and a PR full of them is green.
    expect(rollupState(rollup('SUCCESS', 'NEUTRAL', 'SKIPPED'))).toBe('PASS')
  })

  it('fails on any failure, whatever else is running', () => {
    expect(rollupState(rollup('SUCCESS', 'FAILURE'))).toBe('FAIL')
    expect(rollupState(rollup('ERROR'))).toBe('FAIL')
    expect(rollupState(rollup('CANCELLED'))).toBe('FAIL')
    // Failure outranks pending: a run that has already lost a job is not
    // "still deciding", and showing a spinner there reads as "wait and see".
    expect(rollupState(rollup('PENDING', 'FAILURE'))).toBe('FAIL')
  })

  it('is pending while anything is still going', () => {
    expect(rollupState(rollup('SUCCESS', 'PENDING'))).toBe('PENDING')
    expect(rollupState(rollup('QUEUED'))).toBe('PENDING')
    expect(rollupState(rollup('IN_PROGRESS'))).toBe('PENDING')
    expect(rollupState(rollup('WAITING'))).toBe('PENDING')
  })

  it('reads `status` when a check has no `conclusion` yet', () => {
    // A check run that has not finished carries a status and no conclusion.
    expect(rollupState([{ status: 'IN_PROGRESS' }])).toBe('PENDING')
    expect(rollupState([{ conclusion: 'SUCCESS', status: 'COMPLETED' }])).toBe('PASS')
  })

  it('stays silent on a state it does not recognise', () => {
    // Better no icon than a confident wrong one — GitHub can add states.
    expect(rollupState(rollup('SOMETHING_NEW'))).toBe(null)
  })
})

describe('parsePorcelain', () => {
  const root = '/repo'

  it('keeps the whole path when the index column is blank', () => {
    // The bug this exists for: the route trimmed git's output, so a first line
    // reading " M hindsight-system-evals/uv.lock" arrived without its leading
    // space and the path came back as "indsight-system-evals/uv.lock".
    expect(parsePorcelain(' M src/app.ts', root)).toEqual({ '/repo/src/app.ts': 'modified' })
  })

  it('reads staged, untracked, deleted and renamed lines', () => {
    const out = ['A  new.ts', '?? scratch.md', ' D gone.ts', 'R  old.ts -> moved.ts', 'MM both.ts'].join('\n')
    expect(parsePorcelain(out, root)).toEqual({
      '/repo/new.ts': 'added',
      '/repo/scratch.md': 'untracked',
      '/repo/gone.ts': 'deleted',
      '/repo/moved.ts': 'renamed',
      '/repo/both.ts': 'modified',
    })
  })
})

// The one check behind the perf fold: it is what turns 360 raw windows into the
// answer "what is slow", and a wrong sum here sends every later fix at the
// wrong thing.
describe('foldPerf', () => {
  const win = (shell: string, over: Record<string, unknown> = {}) => ({
    at: 0, secs: 10, shell, fps: 60, slowFrames: 1, worstFrameMs: 30,
    worstFrameBlame: 'xterm:write', longTasks: 1, longTaskMs: 60, worstLongTaskMs: 60,
    spans: { 'xterm:write': { n: 10, totalMs: 100, maxMs: 30 } },
    counts: { 'ws:msg': 50 }, terminals: 3, browserPanes: 0, domNodes: 100,
    heapMb: 42, dpr: 2, ...over,
  }) as never

  it('is empty until something is posted', () => {
    expect(foldPerf([], '')).toEqual({ windows: 0 })
  })

  it('adds spans and counts across windows, and keeps the worst single frame', () => {
    const out = foldPerf([win('electron'), win('electron', { worstFrameMs: 120 })], '') as never as {
      windows: number; seconds: number; worstFrameMs: number
      spans: { name: string; n: number; totalMs: number; maxMs: number }[]
      counts: { name: string; n: number }[]
    }
    expect(out.windows).toBe(2)
    expect(out.seconds).toBe(20)
    expect(out.worstFrameMs).toBe(120)
    expect(out.spans[0]).toMatchObject({ name: 'xterm:write', n: 20, totalMs: 200, maxMs: 30 })
    expect(out.counts[0]).toMatchObject({ name: 'ws:msg', n: 100 })
  })

  it('narrows to one shell, which is how the two are compared', () => {
    const out = foldPerf([win('electron'), win('browser'), win('browser')], 'browser') as never as
      { windows: number; shells: string[] }
    expect(out.windows).toBe(2)
    expect(out.shells.sort()).toEqual(['browser', 'electron'])
  })

  it('reports no main-process section for a plain tab', () => {
    const out = foldPerf([win('browser')], '') as never as { main: unknown }
    expect(out.main).toBeNull()
  })
})
