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
import { copyFile, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../src/index.js'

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

async function run(bodyObj, config) {
  let captured = null
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    captured = init?.body ?? null
    return new Response('ok', { status: 200 })
  }
  const handle = apply({ effect: () => {}, on: () => {} }, { debug: false, ...config })
  await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify(bodyObj),
  })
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
  const handle = apply({ effect: () => {}, on: () => {} }, { debug: false })
  await globalThis.fetch(
    new Request('http://127.0.0.1:3425/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify(bodyObj),
    }),
  )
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

console.log(failures === 0 ? 'SMOKE TEST PASS' : `SMOKE TEST FAIL (${String(failures)})`)
process.exit(failures === 0 ? 0 : 1)