// Smoke test for dsh-video-url. Covers:
//   A. the REAL dsh-llm handle text (with its explanatory suffix),
//   B. @mention with trailing prose punctuation,
//   C. dedup: handle + mention of the same file -> one video_url part,
//   D. hint merged into the existing system message (no extra system row),
//   E. too-large refusal: note instead of attach, and NO media hint.
// Run: node scripts/smoke-test.mjs <video-file>
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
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

// A + B + C + D in one request: real handle, mention with trailing ")",
// same file both ways (dedup), existing system message (hint merged).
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
  const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
  check('B trailing ")" mention rewritten (no leftover path)', !text.includes(video))
  check('C dedup note present', text.includes('already attached above'))
  const systemRows = out.messages.filter((m) => m.role === 'system')
  check('D hint merged into existing system message', systemRows.length === 1)
  check(
    'D hint content present',
    systemRows[0]?.content?.includes?.('Native media is attached directly') ?? false,
  )
}

// E: file over the limit -> refusal note, no video part, no media hint.
{
  const out = await run(
    {
      model: 'test-model',
      messages: [
        ...baseMessages(),
        { role: 'user', content: `describe: ${realHandle}` },
      ],
    },
    { maxInlineBytes: 1024 },
  )
  const user = out?.messages.find((m) => m.role === 'user')
  const parts = user?.content ?? []
  const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
  check('E too-large refused with note', text.includes('above the') && text.includes('not attached'))
  check('E no video_url part', !parts.some((p) => p.type === 'video_url'))
  const systemText = out.messages
    .filter((m) => m.role === 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('\n')
  check('E no media hint when nothing attached', !systemText.includes('Native media is attached directly'))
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

console.log(failures === 0 ? 'SMOKE TEST PASS' : `SMOKE TEST FAIL (${String(failures)})`)
process.exit(failures === 0 ? 0 : 1)