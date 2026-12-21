// dsh-video-url: native video_url input for DeepSeek Harness.
//
// Problem this solves:
//   1. DSH's prompt content model only has text / image / file parts, so a
//      video attachment reaches the model as a file handle or an @path mention
//      in text — the model then plans "run ffmpeg, look at extracted frames"
//      instead of watching the video natively.
//   2. The usual fix (a loopback proxy plugin, e.g. dsh-native-video) needs the
//      provider's Base URL to point at the proxy. Gateways such as Magpie
//      actively manage provider settings and overwrite manual edits, leaving
//      the proxy with no slot.
//
// This plugin takes the third way: it wraps the outgoing fetch on the host
// (the same defineProperty composition demonstrated by dsh-vision-router's
// lib/fetch-wrapper-lifecycle.js, MIT) and rewrites video references inside
// the request body into real `video_url` content parts (raw bytes, base64
// data URL). Provider settings are never touched; the gateway just passes the
// video_url parts through to an endpoint that understands them.
//
// Rewrite rules adapted from dsh-native-video's index.js (MIT):
//   - two reference forms: the dsh-llm file handle text emitted for uploaded
//     attachments, and the composer's @path / @"path" mentions;
//   - file handles are verified (declared byte count + SHA-256 prefix) before
//     any bytes are read;
//   - relative mentions resolve against the working directory the request
//     declares in its system messages;
//   - user AND tool messages are rewritten (mentions only in user messages);
//   - one digest is attached once per request (dedup);
//   - a system instruction tells the model to watch the video directly
//     instead of shelling out to ffmpeg.

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

export const name = 'video-url'
export const inject = ['llm']

export const Config = {
  // Upper bound for one inlined video, in bytes. Default 128 MiB.
  maxInlineBytes: 134217728,
  // If non-empty, only rewrite requests whose `model` matches one of these.
  onlyModels: [],
  // Base directory for relative @path mentions when the request declares none.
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

/**
 * The exact handle text dsh-llm emits for one stored file (dsh-native-video's
 * FILE_HANDLE, MIT): quoted name, declared bytes, SHA-256 prefix, saved path.
 */
const FILE_HANDLE =
  /\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([0-9a-fA-F]{8})\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")\]/g

/** The composer's @mention grammar (dsh-file-reference formatFileMention). */
const MENTION = /@(?:"([^"\n]+)"|([^\s@]+))/g

/** Prose punctuation after a bare mention that is not part of the path. */
const MENTION_TRAILING = /[.,;:!?，。；：！？、）】》>]+$/

/** The system-prompt line naming the session working directory. */
const CWD_LINE = /Current working directory: ("(?:[^"\\]|\\.)*")/g

const MEDIA_HINT =
  'Native media is attached directly as video parts in this conversation. ' +
  'Inspect those parts directly; do not run ffmpeg, extract frames, or ' +
  'otherwise re-process an attached video to examine it.'

const HINT_MARKER = 'Native media is attached directly'

function quotedValue(segment) {
  try {
    const value = JSON.parse(segment)
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

function extOf(p) {
  return path.extname(p).toLowerCase()
}

function modelMatches(onlyModels, model) {
  if (!Array.isArray(onlyModels) || onlyModels.length === 0) return true
  return onlyModels.some((m) => m === model)
}

/** Last working directory declared by any message, if any. */
function findCwd(messages) {
  let cwd
  for (const message of messages) {
    const content = message?.content
    const texts =
      typeof content === 'string'
        ? [content]
        : Array.isArray(content)
          ? content.filter((p) => p?.type === 'text').map((p) => p.text)
          : []
    for (const text of texts) {
      if (typeof text !== 'string') continue
      for (const match of text.matchAll(CWD_LINE)) {
        const value = quotedValue(match[1])
        if (value !== undefined) cwd = value
      }
    }
  }
  return cwd
}

/** Resolve a mention path against the declared cwd, or undefined. */
function mentionPath(cwd, raw) {
  const value = raw.trim()
  if (value === '') return undefined
  if (/^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\') || value.startsWith('/')) return value
  if (!cwd) return undefined
  return path.resolve(cwd, value)
}

async function sha256Of(file) {
  const { createReadStream } = await import('node:fs')
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', resolve)
    stream.on('error', reject)
  })
  return hash.digest('hex')
}

/**
 * Verify one candidate file and build its content part.
 * @returns { parts?, tooLarge?, summary? } or undefined when unusable.
 */
async function resolveVideo(config, candidate, identity) {
  const mime = VIDEO_MIME[extOf(candidate)]
  if (mime === undefined) return undefined
  let size
  try {
    size = (await stat(candidate)).size
  } catch {
    return undefined
  }
  if (identity?.expectedBytes !== undefined && size !== identity.expectedBytes) return undefined
  if (size > config.maxInlineBytes) {
    return {
      tooLarge: {
        name: identity?.displayName ?? path.basename(candidate),
        bytes: size,
        limit: config.maxInlineBytes,
      },
    }
  }
  if (identity?.expectedDigest !== undefined) {
    const digest = await sha256Of(candidate)
    if (digest.slice(0, 8) !== identity.expectedDigest.toLowerCase()) return undefined
  }
  const bytes = await readFile(candidate)
  return {
    parts: [
      {
        type: 'text',
        text: `Video ${JSON.stringify(identity?.displayName ?? path.basename(candidate))} (${String(size)} bytes) is attached natively below.`,
      },
      { type: 'video_url', video_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } },
    ],
    summary: {
      name: identity?.displayName ?? path.basename(candidate),
      bytes: size,
      mime,
    },
  }
}

/** Too-large refusal note replacing one reference. */
function tooLargeNote(name, bytes, limit) {
  return {
    type: 'text',
    text: `[Video ${JSON.stringify(name)} is ${String(bytes)} bytes, above the ${String(limit)} bytes this plugin can send inline, so it was not attached. Ask the user to compress, trim, or split it before resending.]`,
  }
}

/** Replace every file handle in one text value with native parts. */
async function rewriteHandles(config, text, info, seen) {
  if (!text.includes('verbatim read-only copy saved at')) return undefined
  const matches = [...text.matchAll(FILE_HANDLE)]
  if (matches.length === 0) return undefined
  const parts = []
  let cursor = 0
  let changed = false
  for (const match of matches) {
    const displayName = quotedValue(match[1])
    const file = quotedValue(match[4])
    const identity = {
      displayName,
      expectedBytes: Number(match[2]),
      expectedDigest: match[3],
    }
    if (displayName === undefined || file === undefined) {
      info.unmatched += 1
      continue
    }
    let resolved
    try {
      resolved = await resolveVideo(config, file, identity)
    } catch {
      resolved = undefined
    }
    if (resolved === undefined) {
      info.unmatched += 1
      continue
    }
    if (match.index > cursor) parts.push({ type: 'text', text: text.slice(cursor, match.index) })
    if (resolved.tooLarge !== undefined) {
      const { name, bytes, limit } = resolved.tooLarge
      parts.push(tooLargeNote(name, bytes, limit))
      cursor = match.index + match[0].length
      changed = true
      info.refused.push({ name, bytes })
      continue
    }
    const digestKey = path.resolve(file)
    if (seen.has(digestKey)) {
      cursor = match.index + match[0].length
      changed = true
      continue
    }
    seen.add(digestKey)
    parts.push(...resolved.parts)
    cursor = match.index + match[0].length
    changed = true
    info.media.push(resolved.summary)
  }
  if (!changed) return undefined
  if (cursor < text.length) parts.push({ type: 'text', text: text.slice(cursor) })
  return parts
}

/** Replace every @mention in one text value with native parts. */
async function rewriteMentions(config, text, info, seen, cwd) {
  if (!text.includes('@')) return undefined
  const matches = [...text.matchAll(MENTION)]
  if (matches.length === 0) return undefined
  const parts = []
  let cursor = 0
  let changed = false
  for (const match of matches) {
    let raw = match[1] ?? match[2] ?? ''
    let end = match.index + match[0].length
    if (match[1] === undefined) {
      const trimmed = raw.replace(MENTION_TRAILING, '')
      if (trimmed !== raw) {
        end -= raw.length - trimmed.length
        raw = trimmed
      }
    }
    const candidate = mentionPath(cwd, raw)
    if (candidate === undefined || VIDEO_MIME[extOf(candidate)] === undefined) {
      info.unresolved += 1
      continue
    }
    let resolved
    try {
      resolved = await resolveVideo(config, candidate, { displayName: path.basename(candidate) })
    } catch {
      resolved = undefined
    }
    if (resolved === undefined) continue
    if (match.index > cursor) parts.push({ type: 'text', text: text.slice(cursor, match.index) })
    if (resolved.tooLarge !== undefined) {
      const { name, bytes, limit } = resolved.tooLarge
      parts.push(tooLargeNote(name, bytes, limit))
      cursor = end
      changed = true
      info.refused.push({ name, bytes })
      continue
    }
    const digestKey = candidate
    if (seen.has(digestKey)) {
      cursor = end
      changed = true
      continue
    }
    seen.add(digestKey)
    parts.push(...resolved.parts)
    cursor = end
    changed = true
    info.media.push(resolved.summary)
  }
  if (!changed) return undefined
  if (cursor < text.length) parts.push({ type: 'text', text: text.slice(cursor) })
  return parts
}

/** Rewrite one text value: handles first, then (optionally) mentions. */
async function rewriteText(config, text, info, seen, cwd, allowMentions) {
  const afterHandles = await rewriteHandles(config, text, info, seen)
  const source = afterHandles ?? [{ type: 'text', text }]
  const next = []
  let changed = afterHandles !== undefined
  for (const part of source) {
    if (allowMentions && part?.type === 'text' && typeof part.text === 'string') {
      const mentionParts = await rewriteMentions(config, part.text, info, seen, cwd)
      if (mentionParts !== undefined) {
        next.push(...mentionParts)
        changed = true
        continue
      }
    }
    next.push(part)
  }
  return changed ? next : undefined
}

/** Rewrite the whole request body in place; returns whether anything changed. */
async function rewriteBody(body, config, log) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) return false
  if (!modelMatches(config.onlyModels, body.model)) return false

  const cwd = findCwd(body.messages) || config.workdir || process.cwd()
  const info = { media: [], refused: [], unmatched: 0, unresolved: 0 }
  const seen = new Set()
  let changed = false

  for (const message of body.messages) {
    if (!message || typeof message !== 'object') continue
    const isUser = message.role === 'user'
    if (!isUser && message.role !== 'tool') continue
    const { content } = message
    if (typeof content === 'string') {
      const parts = await rewriteText(config, content, info, seen, isUser ? cwd : undefined, isUser)
      if (parts !== undefined) {
        message.content = parts
        changed = true
      }
      continue
    }
    if (!Array.isArray(content)) continue
    const next = []
    let local = false
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        const parts = await rewriteText(config, part.text, info, seen, isUser ? cwd : undefined, isUser)
        if (parts !== undefined) {
          next.push(...parts)
          local = true
          continue
        }
      }
      next.push(part)
    }
    if (local) {
      message.content = next
      changed = true
    }
  }

  if (!changed) return false
  const hasHint = body.messages.some(
    (m) =>
      m?.role === 'system' &&
      (typeof m.content === 'string'
        ? m.content.includes(HINT_MARKER)
        : Array.isArray(m.content) &&
          m.content.some((p) => p?.type === 'text' && p.text?.includes?.(HINT_MARKER))),
  )
  if (!hasHint) {
    body.messages.unshift({ role: 'system', content: MEDIA_HINT })
  }
  log(
    `rewritten: media=${JSON.stringify(info.media)} refused=${JSON.stringify(info.refused)} unmatched=${String(info.unmatched)} unresolved=${String(info.unresolved)}`,
  )
  return true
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
    ? (msg) => {
        try {
          ctx?.log?.(`[video-url] ${msg}`)
        } catch {
          console.log(`[video-url] ${msg}`)
        }
      }
    : () => {}

  const wrapped = async function videoUrlFetch(input, init) {
    const body = init?.body
    if (typeof body === 'string' && body.includes('messages')) {
      try {
        const parsed = JSON.parse(body)
        const changed = await rewriteBody(parsed, merged, log)
        if (changed) init = { ...init, body: JSON.stringify(parsed) }
      } catch (error) {
        log(`rewrite failed, forwarding original: ${error?.message ?? error}`)
      }
    }
    return previousFetch.call(globalThis, input, init)
  }
  Object.defineProperty(wrapped, 'name', { value: 'videoUrlFetch' })

  const dispose = installFetchWrapper(wrapped)
  log(`installed on outgoing fetch (maxInlineBytes=${String(merged.maxInlineBytes)})`)

  if (ctx && typeof ctx.on === 'function') {
    ctx.on('dispose', dispose)
  }
  return { dispose }
}