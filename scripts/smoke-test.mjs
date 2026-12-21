// Smoke test: verify the fetch wrapper rewrites a @video mention into a
// video_url part. Run: node scripts/smoke-test.mjs <video-file>
import { apply } from '../src/index.js'

const video = process.argv[2]
if (!video) {
  console.error('usage: node scripts/smoke-test.mjs <video-file>')
  process.exit(2)
}

let captured = null
globalThis.fetch = async (input, init) => {
  captured = init?.body ?? null
  return new Response('ok', { status: 200 })
}

const handle = apply({ log: (m) => console.log(m), on: () => {} }, {
  workdir: '',
  debug: true,
})

const body = JSON.stringify({
  model: 'test-model',
  messages: [
    { role: 'system', content: 'you are helpful' },
    { role: 'user', content: `what happens in this video? @${video}` },
  ],
})

await globalThis.fetch('http://127.0.0.1:3425/v1/chat/completions', {
  method: 'POST',
  body,
})

if (!captured) {
  console.error('FAIL: no body captured')
  process.exit(1)
}
const parsed = JSON.parse(captured)
const parts = parsed.messages.find((m) => m.role === 'user')?.content
if (!Array.isArray(parts)) {
  console.error('FAIL: user content was not rewritten to parts')
  process.exit(1)
}
const videoPart = parts.find((p) => p.type === 'video_url')
if (!videoPart?.video_url?.url?.startsWith('data:video/')) {
  console.error('FAIL: no video_url part with data URL')
  process.exit(1)
}
const mentionGone = !parts.some((p) => p.type === 'text' && p.text.includes(video))
const hasInstruction = parts.some((p) => p.type === 'text' && p.text.includes('do not run ffmpeg'))
console.log(`video_url bytes: ${videoPart.video_url.url.length}`)
console.log(`mention replaced: ${mentionGone}`)
console.log(`instruction appended: ${hasInstruction}`)
if (!mentionGone || !hasInstruction) process.exit(1)
console.log('SMOKE TEST PASS')
handle.dispose()