/**
 * Naming-rule checks for @rzcdz/dsh-session-handoff.
 *
 * The title's date used to be "tomorrow" unconditionally. It is now the date of
 * the schedule's next run, falling back to the next weekday when no schedule is
 * usable.
 *
 * Two constraints shape the assertions below:
 *  - a manual run is de-duplicated for 5 minutes per entry, so each scenario
 *    creates its own entry rather than reusing one;
 *  - the cron route rejects an unusable expression instead of storing it, so the
 *    fallback path is exercised by disabling the schedule, which is the real
 *    state a fresh profile is in.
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

function makeCtx() {
  const routes = new Map()
  const renamed = []
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    // The routes ask the Host's trust fence first; this suite is about naming,
    // so the fence admits everything here.
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} },
    workspaceRegistry: {
      list: () => [{ id: 'ws-a', title: 'a', path: 'D:\\project-a' }],
      pinSession: async () => {},
    },
    sessionController: {
      list: async () => ({ items: [] }),
      create: async () => ({ sessionId: `s-${renamed.length + 1}` }),
      rename: async (request) => {
        renamed.push(request)
        return { title: request.title, seq: 1 }
      },
      prompt: async () => ({ accepted: true }),
    },
    effect(fn) {
      return fn()
    },
  }
  return { ctx, routes, renamed }
}

async function hit(handler, body, method = 'POST') {
  const req = {
    method,
    // The routes refuse callers that are not the DSH page, so these tests speak
    // as the page does: a Host header, and JSON on writes.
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

const mmdd = (date) => `${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`

function nextWeekday(from) {
  const cursor = new Date(from.getTime())
  cursor.setHours(0, 0, 0, 0)
  do {
    cursor.setDate(cursor.getDate() + 1)
  } while (cursor.getDay() === 0 || cursor.getDay() === 6)
  return cursor
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-naming-'))
const { ctx, routes, renamed } = makeCtx()
apply(ctx, { storeDir: dir })

/** Create a fresh entry and return its id, so no two runs share a dedupe key. */
async function makeEntry(prefix) {
  const created = await hit(routes.get('/dsh-handoff/api/entry'), {
    action: 'create',
    command: 'do the thing',
    prefix,
    workspaceId: 'ws-a',
  })
  const entries = created.entries
  return entries[entries.length - 1].id
}

/** Run one entry and return the title it asked the session controller to use. */
async function runEntry(id) {
  renamed.length = 0
  await hit(routes.get('/dsh-handoff/api/entry'), { action: 'run', id })
  return renamed.length === 0 ? null : renamed[renamed.length - 1].title
}

// --- 1. schedule present: the date is the next scheduled run's ---
await hit(routes.get('/dsh-handoff/api/cron'), { cron: '40 16 * * 1-5', enabled: true })
let state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
check('schedule has next runs', state.nextRuns.length > 0, true)

const weekdayRun = new Date(state.nextRuns[0])
const idA = await makeEntry('t分析')
const titleA = await runEntry(idA)
check('title uses the next scheduled run', titleA, `t分析${mmdd(weekdayRun)}`)

// A Monday-only schedule proves the date comes from the schedule. On a Sunday
// both "next Monday" and "tomorrow" are Monday, so the discriminating case is a
// weekday that is NOT tomorrow — see the Friday check below.
await hit(routes.get('/dsh-handoff/api/cron'), { cron: '0 9 * * 1', enabled: true })
state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
const monday = new Date(state.nextRuns[0])
check('monday-only schedule resolves to a Monday', monday.getDay(), 1)

const idB = await makeEntry('周一')
const titleB = await runEntry(idB)
check('title follows the Monday schedule', titleB, `周一${mmdd(monday)}`)

// The decisive case: a schedule whose next run is several days out. "Tomorrow"
// and "next Friday" only coincide on a Thursday, so this assertion fails
// whenever the naming silently reverts to tomorrow-plus-one.
await hit(routes.get('/dsh-handoff/api/cron'), { cron: '0 9 * * 5', enabled: true })
state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
const friday = new Date(state.nextRuns[0])
check('friday schedule resolves to a Friday', friday.getDay(), 5)

const idFri = await makeEntry('周五')
const titleFri = await runEntry(idFri)
check('title follows the Friday schedule', titleFri, `周五${mmdd(friday)}`)

const tomorrow = new Date()
tomorrow.setDate(tomorrow.getDate() + 1)
// Only meaningful when the next Friday is not itself tomorrow; skip otherwise so
// the check never passes by coincidence.
if (mmdd(tomorrow) !== mmdd(friday)) {
  check('friday title differs from tomorrow', titleFri === `周五${mmdd(tomorrow)}`, false)
  check('next run date is not tomorrow', mmdd(friday) === mmdd(tomorrow), false)
}

// --- 2. no schedule: the date falls back to the next weekday ---
await hit(routes.get('/dsh-handoff/api/cron'), { enabled: false })
state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
check('schedule disabled', state.cronEnabled, false)

const fallback = nextWeekday(new Date())
check('fallback lands on a weekday', fallback.getDay() >= 1 && fallback.getDay() <= 5, true)

const idC = await makeEntry('默认')
const titleC = await runEntry(idC)
check('title falls back to the next weekday', titleC, `默认${mmdd(fallback)}`)

// --- 3. the preview the page shows always equals the title that gets created ---
await hit(routes.get('/dsh-handoff/api/cron'), { enabled: true })
state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
const previewD = state.entries.find((entry) => entry.id === idC).previewTitle
const idD = await makeEntry('预览')
state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
const previewNow = state.entries.find((entry) => entry.id === idD).previewTitle
const titleD = await runEntry(idD)
check('preview equals the created title with a schedule', previewNow, titleD)
check('preview is prefix plus 4 digits', /^预览\d{4}$/.test(previewNow), true)

// --- 4. an unusable expression is rejected, never stored ---
const rejected = await hit(routes.get('/dsh-handoff/api/cron'), { cron: 'not a cron expression' })
check('bad expression rejected', rejected.ok, false)
state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
check('stored schedule still usable', state.cronValid, true)

// --- 5. the date is never simply "today" ---
const today = mmdd(new Date())
check('title date is not today', titleA.endsWith(today), false)

fs.rmSync(dir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)