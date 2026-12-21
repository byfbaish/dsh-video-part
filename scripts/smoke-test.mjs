// Smoke test for dsh-video-url. Covers:
//   A. the REAL dsh-llm handle text (with its explanatory suffix): rewritten,
//      suffix fully consumed (no residue),
//   B. @mention with trailing prose punctuation,
//   C. dedup: handle + mention of the SAME file -> one video_url part,
//   G. content dedup: handle path and mention path differ but bytes identical
//      -> still one video_url part (digest-keyed),
//   D. hint merged into the existing system message (no extra system row),
//   E. too-large refusal: note instead of attach, and NO media hint,
//   H. whitespace before a bare mention is preserved (lookbehind boundary),
//   F. zero side effects on a video-free request (body byte-identical).
// Run: node scripts/smoke-test.mjs <video-file>
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/index.js'

// Keep smoke-test hook logs and session-toggle state out of the real profile.
const scratch = await mkdtemp(path.join(os.tmpdir(), 'dsh-video-part-smoke-'))
process.env.DSH_VIDEO_PART_LOG_FILE = path.join(scratch, 'hook.log')
process.env.DSH_VIDEO_PART_STATE_FILE = path.join(scratch, 'toggles.json')

const video = process.argv[2]
if (!video) {
  console.error('usage: node scripts/smoke-test.mjs <video-file>')
  process.exit(2)
}

const bytes = await readFile(video)
const sha8 = createHash('sha256').update(bytes).digest('hex').slice(0, 8)
const quoted = (s) => JSON.stringify(s)
// Exact shape emitted by dsh-llm fileHandleText (verified on host 0.3.0-rc.x):
const realHandle =
  `[File ${quoted('clip.mp4')} (${String(bytes.length)} bytes, sha256:${sha8}): ` +
  `verbatim read-only copy saved at ${quoted(video)}. Read that path with your file tools ` +
  `when its contents are needed; copy it to a writable location before modifying it. ` +
  `When delegating file work, include this saved path in the delegation prompt; ` +
  `only subagents sharing this execution environment can read it.]`

let failures = 0
function check(label, ok) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  if (!ok) failures += 1
}

async function seedSessionOn(sessionId) {
  try {
    const prev = JSON.parse(await readFile(process.env.DSH_VIDEO_PART_STATE_FILE, 'utf8'))
    const sessions = prev && typeof prev === 'object' && prev.sessions && typeof prev.sessions === 'object'
      ? prev.sessions
      : {}
    sessions[sessionId] = true
    await writeFile(process.env.DSH_VIDEO_PART_STATE_FILE, JSON.stringify({ version: 1, sessions }, null, 2))
  } catch {
    await writeFile(
      process.env.DSH_VIDEO_PART_STATE_FILE,
      JSON.stringify({ version: 1, sessions: { [sessionId]: true } }, null, 2),
    )
  }
}

async function run(bodyObj, config, sessionId = 'smoke-session') {
  let captured = null
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    captured = init?.body ?? null
    return new Response('ok', { status: 200 })
  }
  // Default is off per session; seed the smoke session ON so the rewrite
  // groups (A–J) exercise the enabled path like a user who turned it on.
  await seedSessionOn(sessionId)
  const hooks = new Map()
  const handle = apply(
    {
      effect: () => {},
      on: (name, fn) => {
        const list = hooks.get(name) ?? []
        list.push(fn)
        hooks.set(name, list)
        return () => {}
      },
    },
    { debug: false, ...config },
  )
  const produce = () => (async function* () {
    await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(bodyObj),
    })
    yield 'done'
  })()
  let stream = produce()
  const listeners = hooks.get('llm/stream') ?? []
  for (let index = listeners.length - 1; index >= 0; index -= 1) {
    stream = listeners[index]({ sessionId }, () => stream)
  }
  for await (const _item of stream) { /* consume to drive the stream */ }
  handle.dispose()
  globalThis.fetch = prevFetch
  return captured ? JSON.parse(captured) : null
}

const baseMessages = () => [
  { role: 'system', content: 'Current working directory: "C:\\\\"' },
]

const textOf = (out) =>
  (out?.messages.find((m) => m.role === 'user')?.content ?? [])
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n')

// A + B + C + D in one request: real handle (with suffix), mention with
// trailing prose, same file both ways (dedup), existing system message.
{
  const out = await run(
    {
      model: 'test-model',
      messages: [
        ...baseMessages(),
        { role: 'user', content: `describe this: ${realHandle} also @${video}) thanks` },
      ],
    },
    {},
  )
  const user = out?.messages.find((m) => m.role === 'user')
  const parts = user?.content ?? []
  const videoParts = parts.filter((p) => p.type === 'video_url')
  check('A real handle rewritten (1 video_url after dedup)', videoParts.length === 1)
  check('A video_url is a data URL', videoParts[0]?.video_url?.url?.startsWith('data:video/'))
  const text = textOf(out)
  check('A handle suffix fully consumed (no "Read that path")', !text.includes('Read that path'))
  check('A handle suffix fully consumed (no "subagents sharing")', !text.includes('subagents sharing'))
  check('A no stray closing bracket from handle', !text.includes('read it.]'))
  check('B trailing ")" mention rewritten (no leftover path)', !text.includes(video))
  check('C dedup note present', text.includes('already attached above'))
  const systemRows = out.messages.filter((m) => m.role === 'system')
  check('D hint merged into existing system message', systemRows.length === 1)
  check(
    'D hint content present',
    typeof systemRows[0]?.content === 'string' &&
      systemRows[0].content.includes('Native media is attached directly'),
  )
}

// G: same bytes via two DIFFERENT paths (handle copy vs original @mention).
{
  const other = path.join(os.tmpdir(), `video-url-dedup-${Date.now()}.mp4`)
  await copyFile(video, other)
  const otherSha8 = createHash('sha256')
    .update(await readFile(other))
    .digest('hex')
    .slice(0, 8)
  const otherHandle =
    `[File ${quoted('copy.mp4')} (${String(bytes.length)} bytes, sha256:${otherSha8}): ` +
    `verbatim read-only copy saved at ${quoted(other)}. Read that path with your file tools when needed.]`
  const out = await run(
    {
      model: 'test-model',
      messages: [
        ...baseMessages(),
        { role: 'user', content: `two refs: ${otherHandle} and @${video}` },
      ],
    },
    {},
  )
  const videoParts = (out?.messages.find((m) => m.role === 'user')?.content ?? []).filter(
    (p) => p.type === 'video_url',
  )
  check('G same bytes via different paths -> 1 video_url', videoParts.length === 1)
  check('G dedup note present', textOf(out).includes('already attached above'))
  const { rm } = await import('node:fs/promises')
  await rm(other, { force: true })
}

// E: file over the limit -> refusal note, no video part, no media hint.
{
  const out = await run(
    {
      model: 'test-model',
      messages: [...baseMessages(), { role: 'user', content: `describe: ${realHandle}` }],
    },
    { maxInlineBytes: 1024 },
  )
  const text = textOf(out)
  check('E too-large refused with note', text.includes('above the') && text.includes('not attached'))
  check(
    'E no video_url part',
    !(out?.messages.find((m) => m.role === 'user')?.content ?? []).some((p) => p.type === 'video_url'),
  )
  const systemText = out.messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n')
  check('E no media hint when nothing attached', !systemText.includes('Native media is attached directly'))
}

// H: leading whitespace before a bare mention is preserved.
{
  const out = await run(
    {
      model: 'test-model',
      messages: [
        ...baseMessages(),
        { role: 'user', content: `see @${video} please` },
      ],
    },
    {},
  )
  const text = textOf(out)
  check('H whitespace preserved ("see " not glued)', text.includes('see ') && !text.includes('seeVideo'))
  check(
    'H video attached',
    (out?.messages.find((m) => m.role === 'user')?.content ?? []).some((p) => p.type === 'video_url'),
  )
}

// F: zero side effects on a video-free request (body must be byte-identical).
{
  const bodyObj = {
    model: 'test-model',
    messages: [...baseMessages(), { role: 'user', content: 'hello @somewhere/notes.txt' }],
  }
  const out = await run(bodyObj, {})
  check('F video-free request untouched', JSON.stringify(out) === JSON.stringify(bodyObj))
}

// I: Request-object form (the host's pi-ai wire path calls fetch(request)).
{
  const bodyObj = {
    model: 'test-model',
    messages: [
      ...baseMessages(),
      { role: 'user', content: `describe this: ${realHandle}` },
    ],
  }
  let captured = null
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    captured = typeof input === 'string' ? (init?.body ?? null) : await input.text()
    return new Response('ok', { status: 200 })
  }
  await seedSessionOn('smoke-session')
  const host = makeHostCtx()
  const handle = apply(host.ctx, { debug: false })
  await runSessionFetch(host, 'smoke-session', bodyObj, { requestForm: true })
  handle.dispose()
  globalThis.fetch = prevFetch
  const out = captured ? JSON.parse(captured) : null
  check(
    'I request-form video attached',
    (out?.messages.find((m) => m.role === 'user')?.content ?? []).some((p) => p.type === 'video_url'),
  )
  check('I request-form handle suffix consumed', !textOf(out).includes('Read that path'))
}

// J: enabled:false — no wrapper installed, request passes through untouched.
{
  let captured = null
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    captured = init?.body ?? null
    return new Response('ok', { status: 200 })
  }
  const handle = apply({ effect: () => {}, on: () => {} }, { debug: false, enabled: false })
  const installedName = globalThis.fetch.name
  await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'test-model',
      messages: [...baseMessages(), { role: 'user', content: `see @${video}` }],
    }),
  })
  handle.dispose()
  globalThis.fetch = prevFetch
  const out = captured ? JSON.parse(captured) : null
  const userContent = out?.messages?.find((m) => m.role === 'user')?.content
  check('J enabled:false — fetch left unwrapped', installedName !== 'videoUrlFetch')
  check('J enabled:false — body passes through untouched', typeof userContent === 'string' && userContent.includes(video))
}

// K: per-session toggle through the real host Remote receiver + llm/stream scope.
function makeHostCtx() {
  const hooks = new Map()
  const registrations = []
  let receiver = null
  const owner = {
    typert: {
      register(definition) {
        registrations.push(definition)
        return () => {}
      },
    },
    provide(_name, service) {
      receiver = service
      return () => { if (receiver === service) receiver = null }
    },
    effect(callback) {
      try { callback() } catch { /* ignore */ }
    },
  }
  const ctx = {
    effect(callback) {
      try { callback() } catch { /* ignore */ }
    },
    on(event, listener) {
      if (!hooks.has(event)) hooks.set(event, [])
      hooks.get(event).push(listener)
      return () => {
        const list = hooks.get(event) ?? []
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    inject(services, callback) {
      if (Array.isArray(services) && services.includes('typert')) callback(owner)
      return () => {}
    },
    logger: () => ({ info: () => {}, warn: () => {} }),
  }
  return {
    ctx,
    hooks,
    registrations,
    get receiver() { return receiver },
  }
}

async function readHookLog() {
  try {
    return await readFile(process.env.DSH_VIDEO_PART_LOG_FILE, 'utf8')
  } catch {
    return ''
  }
}

async function runSessionFetch(host, sessionId, bodyObj, { requestForm = false } = {}) {
  const bodyText = JSON.stringify(bodyObj)
  const produce = () => (async function* () {
    if (requestForm) {
      await globalThis.fetch(new Request('http://127.0.0.1:3425/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bodyText,
      }))
    } else {
      await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: bodyText,
      })
    }
    yield 'done'
  })()
  let stream = produce()
  if (sessionId !== undefined) {
    const listeners = host.hooks.get('llm/stream') ?? []
    for (let index = listeners.length - 1; index >= 0; index -= 1) {
      const listener = listeners[index]
      stream = listener({ sessionId }, () => stream)
    }
  }
  for await (const _item of stream) { /* consume to drive the stream */ }
}

{
  const host = makeHostCtx()
  const prevFetch = globalThis.fetch
  const bodies = []
  const stubFetch = async (input, init) => {
    if (typeof input === 'string') bodies.push(init?.body ?? null)
    else if (input && typeof input.clone === 'function') bodies.push(await input.clone().text())
    return new Response('ok', { status: 200 })
  }
  globalThis.fetch = stubFetch
  const bodyObj = {
    model: 'test-model',
    messages: [...baseMessages(), { role: 'user', content: `describe this: ${realHandle}` }],
  }
  const originalText = JSON.stringify(bodyObj)
  const handle = apply(host.ctx, { debug: false })
  check(
    'K host Remote registered (2 methods, namespace bound)',
    host.registrations.length === 1 &&
      host.registrations[0].invocations.length === 2 &&
      host.receiver?.typertRemote?.serviceKey === 'videoPartToggle' &&
      host.receiver?.typertRemote?.namespace === 'videoPartToggle',
  )
  const viewA0 = await host.receiver.view('sess-A', new AbortController().signal)
  check('K fresh session defaults to enabled:false', viewA0.enabled === false && viewA0.globalEnabled === true)

  let before = (await readHookLog()).length
  await runSessionFetch(host, 'sess-A', bodyObj)
  let slice = (await readHookLog()).slice(before)
  check(
    'K default-off session A passthrough with skip record',
    bodies.at(-1) === originalText &&
      slice.includes('skipped by session toggle: session=sess-A') &&
      !slice.includes('rewritten:'),
  )

  const setOnA = await host.receiver.set('sess-A', true, new AbortController().signal)
  check('K set(A,true) returns enabled:true', setOnA.enabled === true && setOnA.globalEnabled === true)
  before = (await readHookLog()).length
  await runSessionFetch(host, 'sess-A', bodyObj)
  slice = (await readHookLog()).slice(before)
  check(
    'K enabled session A is rewritten',
    bodies.at(-1) !== originalText && bodies.at(-1).includes('"video_url"'),
  )
  check(
    'K enabled session A log has rewritten: and no skip',
    slice.includes('rewritten: media=') && !slice.includes('skipped by session toggle'),
  )

  const setOff = await host.receiver.set('sess-A', false, new AbortController().signal)
  check('K set(A,false) returns enabled:false', setOff.enabled === false && setOff.globalEnabled === true)
  before = (await readHookLog()).length
  await runSessionFetch(host, 'sess-A', bodyObj)
  slice = (await readHookLog()).slice(before)
  check('K session A off -> body byte-identical passthrough', bodies.at(-1) === originalText)
  check(
    'K session A off -> log has skip record and no rewritten:',
    slice.includes('skipped by session toggle: session=sess-A') && !slice.includes('rewritten:'),
  )

  before = (await readHookLog()).length
  await runSessionFetch(host, 'sess-A', bodyObj, { requestForm: true })
  slice = (await readHookLog()).slice(before)
  check(
    'K session A off (Request form) -> unchanged body + skip record',
    bodies.at(-1) === originalText &&
      slice.includes('skipped by session toggle: session=sess-A') &&
      !slice.includes('rewritten:'),
  )

  const viewB0 = await host.receiver.view('sess-B', new AbortController().signal)
  check('K fresh session B also defaults to enabled:false', viewB0.enabled === false)
  await host.receiver.set('sess-B', true, new AbortController().signal)
  before = (await readHookLog()).length
  await runSessionFetch(host, 'sess-B', bodyObj)
  slice = (await readHookLog()).slice(before)
  check(
    'K session B rewritten independently while A is off',
    bodies.at(-1) !== originalText &&
      bodies.at(-1).includes('"video_url"') &&
      slice.includes('rewritten: media=') &&
      !slice.includes('skipped by session toggle'),
  )

  const setOn = await host.receiver.set('sess-A', true, new AbortController().signal)
  before = (await readHookLog()).length
  await runSessionFetch(host, 'sess-A', bodyObj)
  slice = (await readHookLog()).slice(before)
  check(
    'K set(A,true) resumes rewrite in session A',
    setOn.enabled === true &&
      bodies.at(-1) !== originalText &&
      bodies.at(-1).includes('"video_url"') &&
      slice.includes('rewritten: media=') &&
      !slice.includes('skipped by session toggle'),
  )

  await host.receiver.set('sess-A', false, new AbortController().signal)
  handle.dispose()
  check('K dispose restores fetch', globalThis.fetch === stubFetch)
  const host2 = makeHostCtx()
  const handle2 = apply(host2.ctx, { debug: false })
  const viewA2 = await host2.receiver.view('sess-A', new AbortController().signal)
  check('K toggle state persists across host restart', viewA2.enabled === false && viewA2.globalEnabled === true)
  before = (await readHookLog()).length
  await runSessionFetch(host2, 'sess-A', bodyObj)
  slice = (await readHookLog()).slice(before)
  check(
    'K persisted off state skips after restart',
    bodies.at(-1) === originalText &&
      slice.includes('skipped by session toggle: session=sess-A') &&
      !slice.includes('rewritten:'),
  )

  before = (await readHookLog()).length
  await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', {
    method: 'POST',
    body: originalText,
  })
  slice = (await readHookLog()).slice(before)
  check(
    'K non-session fetch keeps default-off passthrough',
    bodies.at(-1) === originalText &&
      slice.includes('skipped by session toggle: session=non-session'),
  )
  handle2.dispose()

  const host3 = makeHostCtx()
  const handle3 = apply(host3.ctx, { debug: false, enabled: false })
  const unwrappedName = globalThis.fetch.name
  const viewC0 = await host3.receiver.view('sess-C', new AbortController().signal)
  const setC = await host3.receiver.set('sess-C', false, new AbortController().signal)
  const viewC1 = await host3.receiver.view('sess-C', new AbortController().signal)
  const persisted = JSON.parse(await readFile(process.env.DSH_VIDEO_PART_STATE_FILE, 'utf8'))
  check('K global enabled:false leaves fetch unwrapped', unwrappedName !== 'videoUrlFetch')
  check(
    'K global enabled:false view reports globalEnabled:false',
    host3.registrations.length === 1 && viewC0.globalEnabled === false && viewC0.enabled === false,
  )
  check(
    'K global enabled:false set is a no-op (button ineffective)',
    setC.globalEnabled === false &&
      setC.enabled === false &&
      viewC1.enabled === false &&
      persisted.sessions['sess-C'] === undefined,
  )
  await runSessionFetch(host3, 'sess-C', bodyObj)
  check('K global enabled:false request untouched', bodies.at(-1) === originalText)
  handle3.dispose()
  globalThis.fetch = prevFetch
}

await rm(scratch, { recursive: true, force: true })

console.log(failures === 0 ? 'SMOKE TEST PASS' : `SMOKE TEST FAIL (${String(failures)})`)
process.exit(failures === 0 ? 0 : 1)