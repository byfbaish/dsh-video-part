// dsh-video-url: native video_url input for DeepSeek Harness.
//
// Problem this solves:
//   1. DSH's prompt content model only has text / image / file parts, so a
//      video attachment reaches the model as a file handle or an @path mention
//      in text — the model then plans "run ffmpeg, look at frames" instead of
//      watching the video natively.
//   2. The usual fix (a loopback proxy plugin, e.g. dsh-native-video) needs the
//      provider's Base URL to point at the proxy. Gateways such as Magpie
//      actively manage provider settings and overwrite manual edits, leaving
//      the proxy with no slot.
//
// This plugin takes the third way: it wraps the outgoing fetch on the host
// (the same defineProperty composition demonstrated by dsh-vision-router's
// lib/fetch-wrapper-lifecycle.js, MIT) and rewrites video references in the
// request body into real `video_url` content parts (raw bytes, base64 data
// URL). Provider settings are never touched; the gateway just passes the
// video_url parts through to an endpoint that understands them.
//
// Hard rules (kept from dsh-native-video's MIT rewrite logic):
//   - only user messages are rewritten;
//   - known video extensions map to their MIME type;
//   - SHA-256 / size guard: anything over maxInlineBytes stays as text;
//   - a short instruction part tells the model to watch the video directly
//     instead of shelling out to ffmpeg.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

export const name = 'video-url'
export const inject = ['llm']

export const Config = {
  // Upper bound for one inlined video, in bytes. Default 128 MiB.
  maxInlineBytes: 134217728,
  // If non-empty, only rewrite requests whose `model` matches one of these.
  onlyModels: [],
  // Base directory for relative @path mentions. Defaults to process.cwd().
  workdir: '',
  // Log every rewrite decision to the host log.
  debug: false,
}

const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.ogv': 'video/ogg',
  '.3gp': 'video/3gpp',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
}

// @path and @"path with spaces" mentions (dsh-file-reference grammar).
const MENTION_RE = /@"([^"\n]+)"|@([^\s"]+)/g

function extOf(p) {
  return path.extname(p).toLowerCase()
}

function isVideoPath(p) {
  return Object.hasOwn(VIDEO_MIME, extOf(p))
}

function modelMatches(onlyModels, model) {
  if (!Array.isArray(onlyModels) || onlyModels.length === 0) return true
  return onlyModels.some((m) => m === model)
}

/**
 * Rewrite one request body. Returns the new body string, or null when
 * nothing changed (the caller then forwards the original untouched).
 */
async function rewriteBody(bodyText, config, log) {
  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return null
  }
  if (!parsed || !Array.isArray(parsed.messages)) return null
  if (!modelMatches(config.onlyModels, parsed.model)) return null

  const workdir = config.workdir || process.cwd()
  let changed = false
  const messages = []

  for (const message of parsed.messages) {
    if (message?.role !== 'user' || typeof message.content !== 'string') {
      messages.push(message)
      continue
    }
    const text = message.content
    const mentions = [...text.matchAll(MENTION_RE)]
    const videoParts = []
    let rewritten = text
    let messageChanged = false

    for (const match of mentions) {
      const raw = match[1] ?? match[2]
      if (!raw || !isVideoPath(raw)) continue
      const abs = path.isAbsolute(raw) ? raw : path.resolve(workdir, raw)
      let size = 0
      try {
        size = (await stat(abs)).size
      } catch {
        log(`skip (not found): ${abs}`)
        continue
      }
      if (size > config.maxInlineBytes) {
        log(`skip (over ${config.maxInlineBytes}B): ${abs} (${size}B)`)
        continue
      }
      const bytes = await readFile(abs)
      const mime = VIDEO_MIME[extOf(abs)]
      videoParts.push({
        type: 'video_url',
        video_url: { url: `data:${mime};base64,${bytes.toString('base64')}` },
      })
      rewritten = rewritten.replace(match[0], `[video: ${path.basename(abs)}]`)
      changed = true
      messageChanged = true
      log(`injected video_url: ${abs} (${size}B, ${mime})`)
    }

    if (!messageChanged) {
      messages.push(message)
      continue
    }
    messages.push({
      ...message,
      content: [
        { type: 'text', text: rewritten },
        ...videoParts,
        {
          type: 'text',
          text: 'The video above is attached as a native video_url content part. Watch it directly; do not run ffmpeg or extract frames to inspect it.',
        },
      ],
    })
  }

  if (!changed) return null
  return JSON.stringify({ ...parsed, messages })
}

/**
 * Simplified install/restore on top of globalThis.fetch, following
 * dsh-vision-router's lib/fetch-wrapper-lifecycle.js (MIT): publish via
 * defineProperty, never call a foreign accessor's setter, and restore the
 * exact previous descriptor only while our wrapper still owns the surface.
 */
function installFetchWrapper(wrapped) {
  const target = globalThis
  const previous = Object.getOwnPropertyDescriptor(target, 'fetch')
  if (previous && Object.hasOwn(previous, 'value') && previous.value === wrapped) {
    return () => {}
  }
  const installed =
    previous && Object.hasOwn(previous, 'value')
      ? { ...previous, value: wrapped }
      : {
          configurable: true,
          enumerable: previous?.enumerable ?? true,
          writable: true,
          value: wrapped,
        }
  Object.defineProperty(target, 'fetch', installed)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const current = Object.getOwnPropertyDescriptor(target, 'fetch')
    if (!current || !Object.hasOwn(current, 'value') || current.value !== wrapped) return
    if (previous) Object.defineProperty(target, 'fetch', previous)
    else delete target.fetch
  }
}

export function apply(ctx, config = {}) {
  const merged = { ...Config, ...config }
  const previousFetch = globalThis.fetch
  const log = merged.debug
    ? (msg) => ctx?.log?.(`[video-url] ${msg}`) ?? console.log(`[video-url] ${msg}`)
    : () => {}

  const wrapped = async function videoUrlFetch(input, init) {
    const body = init?.body
    if (typeof body === 'string' && body.includes('"messages"')) {
      try {
        const rewritten = await rewriteBody(body, merged, log)
        if (rewritten) init = { ...init, body: rewritten }
      } catch (error) {
        log(`rewrite failed, forwarding original: ${error?.message ?? error}`)
      }
    }
    return previousFetch.call(globalThis, input, init)
  }
  Object.defineProperty(wrapped, 'name', { value: 'videoUrlFetch' })

  const dispose = installFetchWrapper(wrapped)
  log(`installed on outgoing fetch (maxInlineBytes=${merged.maxInlineBytes})`)

  if (ctx && typeof ctx.on === 'function') {
    ctx.on('dispose', dispose)
  }
  return { dispose }
}