// Smoke test: verify the fetch wrapper rewrites BOTH reference forms into
// video_url parts: (a) the dsh-llm file handle text for uploaded attachments,
// (b) the composer's @path mention.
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
const quotedPath = JSON.stringify(video)
const handleText =
  `[File ${JSON.stringify('clip.mp4')} (${String(bytes.length)} bytes, sha256:${sha8}): ` +
  `verbatim read-only copy saved at ${quotedPath}]`

let captured = null
globalThis.fetch = async (input, init) => {
  captured = init?.body ?? null
  return new Response('ok', { status: 200 })
}

const handle = apply({ log: (m) => console.log(m), on: () => {} }, { debug: true })

const body = JSON.stringify({
  model: 'test-model',
  messages: [
    { role: 'system', content: 'Current working directory: "C:\\\\"' },
    { role: 'user', content: `what happens in this video? ${handleText} and also @${video}` },
  ],
})

await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', {
  method: 'POST',
  body,
})

function fail(msg) {
  console.error(`FAIL: ${msg}`)
  process.exit(1)
}
if (!captured) fail('no body captured')
const parsed = JSON.parse(captured)
const system = parsed.messages.find((m) => m.role === 'system')
if (!(typeof system?.content === 'string' && system.content.includes('Native media is attached directly'))) {
  fail('media hint system message missing')
}
const user = parsed.messages.find((m) => m.role === 'user')
if (!Array.isArray(user?.content)) fail('user content was not rewritten to parts')
const videoParts = user.content.filter((p) => p.type === 'video_url')
if (videoParts.length !== 1) fail(`expected 1 video_url part (dedup), got ${String(videoParts.length)}`)
if (!videoParts[0]?.video_url?.url?.startsWith('data:video/')) fail('video_url is not a data URL')
const leftoverText = user.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n')
if (leftoverText.includes('verbatim read-only copy')) fail('file handle text survived')
if (leftoverText.includes(video)) fail('@mention survived')
if (!system.content.includes('do not run ffmpeg')) fail('direct-watch instruction missing')
console.log(`video_url bytes: ${String(videoParts[0].video_url.url.length)}`)
console.log('handle rewritten: true')
console.log('mention deduped: true')
console.log('hint injected: true')
console.log('SMOKE TEST PASS')
handle.dispose()