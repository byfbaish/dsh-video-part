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
// This plugin takes the third way: it wraps the outgoing fetch on the host and
// rewrites video references inside the request body into real `video_url`
// content parts (raw bytes, base64 data URL). Provider settings are never
// touched; the gateway just passes the video_url parts through to an endpoint
// that understands them.
//
// Rewrite rules adapted from dsh-native-video's index.js (MIT); the fetch
// wrapper lifecycle follows dsh-vision-router's lib/fetch-wrapper-lifecycle.js
// (MIT): register installations in a WeakMap, resolve live descriptors through
// accessors, and restore only while our wrapper still owns the surface.

import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export const name = 'video-url'
export const inject = ['llm']

/**
 * Cordis 4.x validates plugin Config through Standard Schema. A hand-rolled
 * schema keeps this plugin dependency-free: validate passes the object
 * through; per-key bounds are enforced in apply().
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-video-url',
    validate: (value) => ({ value: value !== null && typeof value === 'object' ? value : {} }),
  },
}

const DEFAULTS = {
  // Upper bound for one inlined video, in bytes. Default 128 MiB.
  maxInlineBytes: 134217728,
  // If non-empty, only rewrite requests whose `model` matches one of these.
  onlyModels: [],
  // Base directory for relative @path mentions when the request declares none.
  workdir: '',
  // When true, mentions outside the workdir subtree are refused.
  restrictToWorkdir: false,
  // Log every rewrite decision.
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
 * The handle text dsh-llm emits for one stored file. Verified against the
 * installed host (dsh-llm/lib/index.js fileHandleText): the handle ends at
 * the quoted saved path; the explanatory suffix after it varies by host
 * version, so the regex stops at the closing quote.
 */
const FILE_HANDLE =
  /\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([0-9a-fA-F]{8})\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")/g

/** The composer's @mention grammar, with a left boundary. */
const MENTION = /(?:^|\s)@(?:"([^"\n]+)"|([^\s@]+))/g

/**
 * Punctuation prose puts after a bare mention that is not part of the path.
 * Trimmed iteratively until the remaining text has a known video extension.
 */
const MENTION_TRAILING = /[.,;:!?，。；：！？、）】》>)\]}"'”’]+$/

/** The system-prompt line naming the session working directory. */
const CWD_LINE = /Current working directory: ("(?:[^"\\]|\\.)*")/g

const MEDIA_HINT =
  ' Native media is attached directly as video parts in this conversation. ' +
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

function isVideo(p) {
  return VIDEO_MIME[extOf(p)] !== undefined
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

/** Canonical dedup key: realpath, case-folded on Windows. */
async function dedupKey(file) {
  let resolved = file
  try {
    resolved = await realpath(file)
  } catch {
    // Unreadable path: fall back to the given form.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Read a file once; returns the Buffer or undefined. */
async function readOne(file) {
  try {
    return await readFile(file)
  } catch {
    return undefined
  }
}

/**
 * Verify one candidate file (single read; identity checked against the same
 * buffer that will be sent) and build its content part.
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
  const bytes = await readOne(candidate)
  if (bytes === undefined) return undefined
  if (bytes.length > config.maxInlineBytes) return undefined
  if (identity?.expectedDigest !== undefined) {
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest.slice(0, 8) !== identity.expectedDigest.toLowerCase()) return undefined
  }
  const displayName = identity?.displayName ?? path.basename(candidate)
  return {
    parts: [
      {
        type: 'text',
        text: `Video ${JSON.stringify(displayName)} (${String(bytes.length)} bytes) is attached natively below.`,
      },
      { type: 'video_url', video_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } },
    ],
    summary: { name: displayName, bytes: bytes.length, mime },
  }
}

/** Too-large refusal note replacing one reference. */
function tooLargeNote(name, bytes, limit) {
  return {
    type: 'text',
    text: `[Video ${JSON.stringify(name)} is ${String(bytes)} bytes, above the ${String(limit)} bytes this plugin can send inline, so it was not attached. Ask the user to compress, trim, or split it before resending.]`,
  }
}

/** Short marker left when a reference was already attached in this request. */
function dedupNote(name) {
  return { type: 'text', text: `[video: ${name} — already attached above]` }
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
    if (!isVideo(file ?? '') || displayName === undefined || file === undefined) continue
    const identity = {
      displayName,
      expectedBytes: Number(match[2]),
      expectedDigest: match[3],
    }
    const key = await dedupKey(file)
    if (seen.has(key)) {
      if (match.index > cursor) parts.push({ type: 'text', text: text.slice(cursor, match.index) })
      parts.push(dedupNote(displayName))
      cursor = match.index + match[0].length
      changed = true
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
    seen.add(key)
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
    // Trim prose punctuation iteratively until a known video extension remains.
    while (raw !== '' && !isVideo(raw)) {
      const trimmed = raw.replace(MENTION_TRAILING, '')
      if (trimmed === raw) break
      end -= raw.length - trimmed.length
      raw = trimmed
    }
    const candidate = mentionPath(cwd, raw)
    if (candidate === undefined || !isVideo(candidate)) {
      info.unresolved += 1
      continue
    }
    if (config.restrictToWorkdir && cwd) {
      const root = path.resolve(cwd)
      let real
      try {
        real = await realpath(candidate)
      } catch {
        real = undefined
      }
      if (real === undefined || !(real === root || real.startsWith(root + path.sep))) {
        info.unresolved += 1
        continue
      }
    }
    const key = await dedupKey(candidate)
    if (seen.has(key)) {
      if (match.index > cursor) parts.push({ type: 'text', text: text.slice(cursor, match.index) })
      parts.push(dedupNote(path.basename(candidate)))
      cursor = end
      changed = true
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
    seen.add(key)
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

/** Attach the media hint to the first system message, or insert one. */
function injectHint(body) {
  const firstSystem = body.messages.find(
    (m) => m?.role === 'system' && (typeof m.content === 'string' || Array.isArray(m.content)),
  )
  if (typeof body.system === 'string') {
    if (!body.system.includes(HINT_MARKER)) body.system = `${body.system}${MEDIA_HINT}`
    return
  }
  if (firstSystem === undefined) {
    body.messages.unshift({ role: 'system', content: MEDIA_HINT.trim() })
    return
  }
  if (typeof firstSystem.content === 'string') {
    if (!firstSystem.content.includes(HINT_MARKER)) {
      firstSystem.content = `${firstSystem.content}${MEDIA_HINT}`
    }
    return
  }
  // Array content: skip if the hint is already there, else append a text part.
  const has = firstSystem.content.some((p) => p?.type === 'text' && p.text?.includes?.(HINT_MARKER))
  if (!has) firstSystem.content.push({ type: 'text', text: MEDIA_HINT.trim() })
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
  // Only claim "media attached" when at least one video actually went out.
  if (info.media.length > 0) injectHint(body)
  log(
    `rewritten: media=${JSON.stringify(info.media)} refused=${JSON.stringify(info.refused)} unmatched=${String(info.unmatched)} unresolved=${String(info.unresolved)}`,
  )
  return true
}

// ---------------------------------------------------------------------------
// Fetch wrapper lifecycle — semantics copied from dsh-vision-router's
// lib/fetch-wrapper-lifecycle.js (MIT): WeakMap registration so abandoned
// chains can be collected, live descriptor resolution through accessors, and
// restoration only while our wrapper still owns the surface.
// ---------------------------------------------------------------------------

const installations = new WeakMap()

function livePreviousDescriptor(descriptor) {
  let previous = descriptor
  while (previous && Object.hasOwn(previous, 'value')) {
    const installation = installations.get(previous.value)
    if (!installation?.disposed) break
    previous = installation.previous
  }
  return previous
}

/** Capture the current fetch through its accessor, if it has one. */
function captureFetchDelegate(target = globalThis) {
  const descriptor = Object.getOwnPropertyDescriptor(target, 'fetch')
  const current = target.fetch
  if (typeof current !== 'function' || typeof descriptor?.get !== 'function') return current
  return (input, init) =>
    Reflect.apply(Reflect.apply(descriptor.get, target, []), target, [input, init])
}

function sameSurface(current, installed) {
  return (
    current !== undefined &&
    Object.hasOwn(current, 'value') &&
    current.value === installed.value &&
    current.configurable === installed.configurable &&
    current.enumerable === installed.enumerable &&
    current.writable === installed.writable
  )
}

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
  const installation = { previous, disposed: false }
  installations.set(wrapped, installation)
  return () => {
    if (installation.disposed) return
    installation.disposed = true
    const current = Object.getOwnPropertyDescriptor(target, 'fetch')
    if (!sameSurface(current, installed)) return
    const restore = livePreviousDescriptor(previous)
    if (restore) Object.defineProperty(target, 'fetch', restore)
    else delete target.fetch
  }
}

export function apply(ctx, config = {}) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  const merged = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = raw[key]
    if (value === undefined) continue
    merged[key] = value
  }
  if (!Number.isFinite(merged.maxInlineBytes) || merged.maxInlineBytes <= 0) {
    merged.maxInlineBytes = DEFAULTS.maxInlineBytes
  }
  if (!Array.isArray(merged.onlyModels)) merged.onlyModels = []

  const logger =
    typeof ctx?.logger === 'function'
      ? ctx.logger('video-url')
      : { info: (msg) => console.log(`[video-url] ${msg}`) }
  const log = merged.debug ? (msg) => logger.info(msg) : () => {}

  const delegate = captureFetchDelegate()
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
    const target = typeof delegate === 'function' ? delegate : globalThis.fetch
    return target.call(globalThis, input, init)
  }
  Object.defineProperty(wrapped, 'name', { value: 'videoUrlFetch' })

  const dispose = installFetchWrapper(wrapped)
  log(`installed on outgoing fetch (maxInlineBytes=${String(merged.maxInlineBytes)})`)

  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, 'video-url: fetch wrapper')
  }
  return { dispose }
}