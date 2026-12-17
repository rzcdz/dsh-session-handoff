/**
 * Archive-behaviour checks for @rzcdz/dsh-session-handoff.
 *
 * A handoff now retires the sessions that earlier runs of the *same entry*
 * created: the new session is created, pinned, and given its command first,
 * and only then are the previous generations archived.
 *
 * The matcher is the entry's own naming shape — `<prefix><MMDD>` — so the
 * assertions below pin down what must be retired and, just as importantly,
 * what must not: a session whose title merely mentions the same topic, a title
 * with extra text after the date, and a generation that still runs work.
 *
 * A throwaway store directory is used, so nothing here reads or writes the
 * user's own saved entries.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

let pass = 0
let fail = 0
function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) { pass++; return }
  fail++
  console.log(`FAIL ${label}\n  actual:   ${a}\n  expected: ${e}`)
}

const mmdd = (date) => `${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`

function makeCtx() {
  const routes = new Map()
  const effects = []
  const created = []
  const pinned = []
  /** Sessions the archive step may consider, as the Host list would return them. */
  const listed = []
  const archiveSet = new Set()
  const archived = []
  /** Session ids whose archive must be refused, standing in for running work. */
  const busy = new Set()
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    tools: { register: () => () => {} },
    workspaceRegistry: {
      list: () => [{ id: 'ws-a', title: 'a', path: 'D:\\project-a' }],
      pinSession: async (sessionId) => { pinned.push(sessionId) },
      get archivedSessionIds() { return [...archiveSet] },
      archiveSession: async (sessionId) => {
        if (busy.has(sessionId)) {
          throw new Error(`cannot archive session '${sessionId}': the session is active (turn)`)
        }
        archiveSet.add(sessionId)
        archived.push(sessionId)
      },
    },
    sessionController: {
      list: async () => ({ items: listed }),
      create: async () => {
        created.push(created.length + 1)
        return { sessionId: `s-new-${created.length}` }
      },
      rename: async (request) => ({ title: request.title, seq: 1 }),
      prompt: async () => ({ accepted: true }),
    },
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
  }
  return { ctx, routes, created, pinned, listed, archiveSet, archived, busy, effects }
}

async function hit(handler, body, method = 'POST') {
  const req = {
    method,
    headers: {
      host: '127.0.0.1:58511',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    },
    on(event, listener) {
      if (event === 'data' && body !== undefined) listener(Buffer.from(JSON.stringify(body)))
      if (event === 'end') listener()
    },
    destroy() {},
  }
  const chunks = []
  const res = { writeHead() {}, end(text) { chunks.push(text) } }
  handler(req, res)
  for (let i = 0; i < 200 && chunks.length === 0; i++) await new Promise(r => setTimeout(r, 5))
  return chunks.length === 0 ? null : JSON.parse(chunks[0])
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-archive-'))
const world = makeCtx()
apply(world.ctx, { storeDir: dir })

const yesterday = new Date()
yesterday.setDate(yesterday.getDate() - 1)
const older = `glm5.5消息${mmdd(yesterday)}`

/** Create one entry and return its id. Each entry gets its own dedupe window. */
async function makeEntry(prefix, extra = {}) {
  const made = await hit(world.routes.get('/dsh-handoff/api/entry'), {
    action: 'create', command: 'collect', prefix, workspaceId: 'ws-a', ...extra,
  })
  const entries = made.entries
  return entries[entries.length - 1].id
}

/** Run one entry and return its snapshot row. */
async function runEntry(id) {
  const ran = await hit(world.routes.get('/dsh-handoff/api/entry'), { action: 'run', id })
  return { ran, row: ran.entries.find((entry) => entry.id === id) }
}

// --- 1. the previous generation is retired, the current one and outsiders are not ---
const idA = await makeEntry('glm5.5消息')
world.listed.push(
  // The row the run is about to create, as the Host reports it afterwards.
  { sessionId: 's-new-1', updatedAt: 900, cwd: 'D:\\project-a', projections: { values: { title: 'glm5.5消息1218' } } },
  { sessionId: 's-prev', updatedAt: 800, cwd: 'D:\\project-a', projections: { values: { title: older } } },
  // A hand-edited title that merely starts with the prefix, and one that carries
  // extra text after the date: neither is a generation this entry created.
  { sessionId: 's-topic', updatedAt: 700, cwd: 'D:\\project-a', projections: { values: { title: 'glm5.5消息值得等等看' } } },
  { sessionId: 's-long', updatedAt: 600, cwd: 'D:\\project-a', projections: { values: { title: `${older}补充` } } },
  // A row with no title projection at all cannot be matched and must survive.
  { sessionId: 's-untitled', updatedAt: 500, cwd: 'D:\\project-a' },
)
const first = await runEntry(idA)
check('run succeeded', first.ran.succeeded, true)
check('only the earlier generation is archived', world.archived, ['s-prev'])
check('archived recorded', first.row.lastRun.archived, [{ sessionId: 's-prev', title: older }])
check('nothing skipped', first.row.lastRun.skipped, [])

// --- 2. the new session is created and prompted before anything is archived ---
check('a session was created', world.created.length > 0, true)
check('the new session was pinned', world.pinned.includes('s-new-1'), true)
check('the new session was never archived', world.archiveSet.has('s-new-1'), false)

// --- 3. exactly one row per handoff, and it is the newest older generation ---
// The immediate predecessor (`s-prev`) is already archived, so this run retires
// the next newest older generation — and still only that one row.
const dayBeforeYesterday = new Date(yesterday.getTime() - 86400000)
world.listed.push({
  sessionId: 's-reference', updatedAt: 100, cwd: 'D:\\project-a',
  projections: { values: { title: `glm5.5消息${mmdd(dayBeforeYesterday)}` } },
})
world.archived.length = 0
const idB = await makeEntry('glm5.5消息')
check('s-prev already retired', world.archiveSet.has('s-prev'), true)
const second = await runEntry(idB)
check('second run succeeded', second.ran.succeeded, true)
check('exactly one row retired', second.row.lastRun.archived.length, 1)
check('the newest older generation was retired', world.archived, ['s-reference'])

// --- 3b. a same-day duplicate is never retired ---
// The first run of today made a row with today's name; a manual run the same
// day must not archive the row the user is reading.
world.listed.push({
  sessionId: 's-today-dup', updatedAt: 950, cwd: 'D:\\project-a',
  projections: { values: { title: 'glm5.5消息1218' } },
})
world.archived.length = 0
const idB2 = await makeEntry('glm5.5消息')
const thirdB = await runEntry(idB2)
check('today-named rows are kept', world.archiveSet.has('s-today-dup'), false)
check(
  'the handoff therefore archived nothing',
  thirdB.row.lastRun.archived.some((entry) => entry.sessionId === 's-today-dup'),
  false,
)

// --- 4. a generation that still runs work is skipped, never force-stopped ---
world.busy.add('s-busy')
world.listed.push({
  sessionId: 's-busy', updatedAt: 400, cwd: 'D:\\project-a', projections: { values: { title: `任务${mmdd(yesterday)}` } },
})
const idC = await makeEntry('任务')
const third = await runEntry(idC)
check('run still succeeds when archiving is refused', third.ran.succeeded, true)
check('busy generation kept', world.archiveSet.has('s-busy'), false)
check('busy generation reported as skipped', third.row.lastRun.skipped.length, 1)
check('skip names the session', third.row.lastRun.skipped[0].sessionId, 's-busy')
check('skip keeps the refusal reason', /active/.test(third.row.lastRun.skipped[0].reason), true)

// --- 5. an entry can opt out ---
world.listed.push({
  sessionId: 's-keep', updatedAt: 300, cwd: 'D:\\project-a', projections: { values: { title: `保留${mmdd(yesterday)}` } },
})
const idD = await makeEntry('保留', { archivePrevious: false })
const state = await hit(world.routes.get('/dsh-handoff/api/state'), undefined, 'GET')
check('opt-out is stored on the entry', state.entries.find((entry) => entry.id === idD).archivePrevious, false)
check('archiving is on by default', state.entries.find((entry) => entry.id === idA).archivePrevious, true)
const fourth = await runEntry(idD)
check('opt-out archived nothing', world.archiveSet.has('s-keep'), false)
check('opt-out recorded nothing', fourth.row.lastRun.archived, [])

// --- 6. opting out survives a reload of the stored document ---
const reopened = makeCtx()
apply(reopened.ctx, { storeDir: dir })
const reread = await hit(reopened.routes.get('/dsh-handoff/api/state'), undefined, 'GET')
check('opt-out persisted', reread.entries.find((entry) => entry.id === idD).archivePrevious, false)
check('default survived', reread.entries.find((entry) => entry.id === idA).archivePrevious, true)
for (const dispose of reopened.effects) dispose()

for (const dispose of world.effects) {
  try {
    dispose()
  } catch {
    // Already released.
  }
}
fs.rmSync(dir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
