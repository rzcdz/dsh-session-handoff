/**
 * Access-check tests for @rzcdz/dsh-session-handoff.
 *
 * These routes carry no credential, so they must at least refuse callers that
 * are not the DSH page. The two gates are exercised separately:
 *  - a foreign Origin/Referer is refused;
 *  - a mutating request without `application/json` is refused, which closes the
 *    case where a browser omits Origin entirely.
 *
 * Legitimate requests must keep working, so each gate is paired with a pass
 * case. A throwaway store directory is used.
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-access-'))
const routes = new Map()
const ctx = {
  logger: { info() {}, warn() {} },
  webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {} } },
  tools: { register: () => () => {} },
  workspaceRegistry: { list: () => [{ id: 'ws', title: 'w', path: 'D:\\w' }], pinSession: async () => {} },
  sessionController: {
    list: async () => ({ items: [] }),
    create: async () => ({ sessionId: 's' }),
    rename: async (r) => ({ title: r.title, seq: 1 }),
    prompt: async () => ({ accepted: true }),
  },
  effect: (fn) => fn(),
}
apply(ctx, { storeDir: dir })

/** Call a registered route with full control over headers and method. */
async function call(routePath, { method = 'GET', headers = {}, body } = {}) {
  const handler = routes.get(routePath)
  if (handler === undefined) throw new Error(`route not registered: ${routePath}`)
  const req = {
    method,
    headers,
    on(event, listener) {
      if (event === 'data' && body !== undefined) listener(Buffer.from(JSON.stringify(body)))
      if (event === 'end') listener()
    },
    destroy() {},
  }
  let status = 200
  const chunks = []
  const res = {
    writeHead(code) { status = code },
    end(text) { chunks.push(text) },
  }
  handler(req, res)
  for (let i = 0; i < 200 && chunks.length === 0; i++) await new Promise(r => setTimeout(r, 5))
  return { status, body: chunks.length === 0 ? null : JSON.parse(chunks[0]) }
}

const HOST = '127.0.0.1:58511'
const STATE = '/dsh-handoff/api/state'
const ENTRY = '/dsh-handoff/api/entry'
const CRON = '/dsh-handoff/api/cron'

// --- reads ---
let r = await call(STATE, { headers: { host: HOST } })
check('same-host read allowed', r.status, 200)
check('same-host read returns data', r.body.ok, true)

r = await call(STATE, { headers: { host: HOST, origin: 'https://evil.example' } })
check('foreign origin read refused', r.status, 403)
check('foreign origin read explains why', r.body.error, '请求不是来自 DSH 页面')

r = await call(STATE, { headers: { host: HOST, referer: 'https://evil.example/page' } })
check('foreign referer read refused', r.status, 403)

r = await call(STATE, { headers: { host: HOST, origin: `http://${HOST}` } })
check('same-origin read allowed', r.status, 200)

r = await call(STATE, { headers: { host: HOST, origin: 'not a url' } })
check('malformed origin refused', r.status, 403)

// --- writes ---
const goodBody = { action: 'create', command: 'x', prefix: 'p', workspaceId: 'ws' }

r = await call(ENTRY, {
  method: 'POST',
  headers: { host: HOST, 'content-type': 'application/json' },
  body: goodBody,
})
check('same-origin JSON write allowed', r.status, 200)

r = await call(ENTRY, {
  method: 'POST',
  headers: { host: HOST, 'content-type': 'application/json', origin: 'https://evil.example' },
  body: { action: 'create', command: 'y', prefix: 'q', workspaceId: 'ws' },
})
check('foreign origin write refused', r.status, 403)

// The simple-request bypass: no Origin at all, and a content type a browser
// can send cross-origin without a preflight.
r = await call(ENTRY, {
  method: 'POST',
  headers: { host: HOST, 'content-type': 'text/plain' },
  body: { action: 'create', command: 'z', prefix: 'r', workspaceId: 'ws' },
})
check('non-JSON write refused', r.status, 403)
check('non-JSON refusal explains why', r.body.error, '写操作需要 application/json')

r = await call(CRON, {
  method: 'POST',
  headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' },
  body: { enabled: false },
})
check('form-encoded cron write refused', r.status, 403)

// A foreign origin with the right content type must still be refused, so the
// two gates are not substitutes for one another.
r = await call(CRON, {
  method: 'POST',
  headers: { host: HOST, 'content-type': 'application/json', origin: 'http://localhost:3000' },
  body: { enabled: false },
})
check('other local port refused', r.status, 403)

// --- the write that a previous test tried to make must not have happened ---
r = await call(STATE, { headers: { host: HOST } })
check('only the legitimate entry exists', r.body.entries.length, 1)
check('refused writes changed nothing', r.body.entries[0].prefix, 'p')

fs.rmSync(dir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)