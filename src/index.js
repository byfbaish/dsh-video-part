// dsh-video-part: native video_url input for DeepSeek Harness.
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
import { appendFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { currentSessionId, installSessionScope } from './session-scope.js'
import { createToggleStore } from './toggle-store.js'
import { installToggleRemote } from './toggle-remote.js'

/**
 * Always-on hook log (independent of `debug`): ctx.logger has no confirmed
 * on-disk sink on this host, so live verification needs a file we can read.
 * Best effort — any failure here must never affect the request path.
 */
function makeFileLogger() {
  const override = process.env.DSH_VIDEO_PART_LOG_FILE
  const candidates = [
    ...(typeof override === 'string' && override.trim() !== '' ? [override] : []),
    path.join(os.homedir(), '.dsh', 'logs', 'video-part.log'),
    path.join(os.tmpdir(), 'dsh-video-part.log'),
  ]
  for (const file of candidates) {
    try {
      mkdirSync(path.dirname(file), { recursive: true })
      appendFileSync(file, `--- hook log start ${new Date().toISOString()} pid=${process.pid} ---\n`)
      return (msg) => {
        try { appendFileSync(file, `${new Date().toISOString()} ${msg}\n`) } catch { /* ignore */ }
      }
    } catch { /* try next candidate */ }
  }
  return () => {}
}

export const name = 'video-part'
export const inject = ['llm']

/**
 * Cordis 4.x validates plugin Config through Standard Schema. A hand-rolled
 * schema keeps this plugin dependency-free: validate passes the object
 * through; per-key bounds are enforced in apply().
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-video-part',
    validate: (value) => ({ value: value !== null && typeof value === 'object' ? value : {} }),
  },
}

const DEFAULTS = {
  // Master switch. `false` leaves the outgoing fetch completely untouched —
  // no wrapper installed, no rewrite, no hint. Only an explicit false turns
  // it off; anything else keeps it on.
  enabled: true,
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
 * installed host (dsh-llm/lib/index.js fileHandleText): the handle is followed
 * by an explanatory suffix ending in `]`; the optional suffix group consumes
 * it (and the closing bracket) so the residue never reaches the model. The
 * group also matches the older suffix-less shape.
 */
const FILE_HANDLE =
  /\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([0-9a-fA-F]{8})\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")(?:\.[^\]\n]*)?\]?/g

/** The composer's @mention grammar. Lookbehind keeps the leading whitespace out of match[0]. */
const MENTION = /(?<!\S)@(?:"([^"\n]+)"|([^\s@]+))/g

/**
 * Punctuation prose puts after a bare mention that is not part of the path.
 * Bare mentions may also run straight into CJK/latin prose; trimBareMention()
 * additionally truncates at the last video-extension boundary.
 */
const MENTION_TRAILING = /[.,;:!?，。；：！？、）】》>)\]}"'”’]+$/

/** The system-prompt line naming the session working directory. */
const CWD_LINE = /Current working directory: ("(?:[^"\\]|\\.)*")/g

const MEDIA_HINT =
  ' Native media is attached directly as video parts in this conversation. ' +
  'Inspect those parts directly; do not run ffmpeg, extract frames, or ' +
  'otherwise re-process an attached video to examine it.'

const HINT_MARKER = 'Native media is attached directly'

/** Marks parts we synthesized ourselves, so the mention pass skips them. */
const SYNTHETIC = Symbol('video-url-synthetic')

function markSynthetic(parts) {
  for (const part of parts) part[SYNTHETIC] = true
  return parts
}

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

/** Canonical path key: realpath, case-folded on Windows. */
async function dedupKey(file) {
  let resolved = file
  try {
    resolved = await realpath(file)
  } catch {
    // Unreadable path: fall back to the given form.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * A bare mention may run straight into prose (`@clip.mp4请分析`). Trailing
 * punctuation is stripped first; otherwise truncate at the last
 * video-extension boundary so CJK text after the path does not kill the match.
 */
function trimBareMention(raw) {
  const punctTrimmed = raw.replace(MENTION_TRAILING, '')
  if (isVideo(punctTrimmed)) return { value: punctTrimmed, consumed: raw.length - punctTrimmed.length }
  let best
  let bestEnd = -1
  const lower = raw.toLowerCase()
  for (const ext of Object.keys(VIDEO_MIME)) {
    let idx = lower.lastIndexOf(ext)
    while (idx !== -1) {
      const end = idx + ext.length
      if (end > bestEnd) {
        bestEnd = end
        best = raw.slice(0, end)
      }
      idx = lower.lastIndexOf(ext, idx - 1)
    }
  }
  if (best !== undefined && isVideo(best)) return { value: best, consumed: raw.length - best.length }
  return { value: raw, consumed: 0 }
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
  let bytes
  try {
    bytes = await readFile(candidate)
  } catch {
    return undefined
  }
  if (bytes.length > config.maxInlineBytes) return undefined
  const digest8 = createHash('sha256').update(bytes).digest('hex').slice(0, 8)
  if (identity?.expectedDigest !== undefined && digest8 !== identity.expectedDigest.toLowerCase()) {
    return undefined
  }
  const displayName = identity?.displayName ?? path.basename(candidate)
  return {
    name: displayName,
    digest8,
    parts: markSynthetic([
      {
        type: 'text',
        text: `Video ${JSON.stringify(displayName)} (${String(bytes.length)} bytes) is attached natively below.`,
      },
      { type: 'video_url', video_url: { url: `data:${mime};base64,${bytes.toString('base64')}` } },
    ]),
    summary: { name: displayName, bytes: bytes.length, mime },
  }
}

/** Too-large refusal note replacing one reference. */
function tooLargeNote(name, bytes, limit) {
  return {
    [SYNTHETIC]: true,
    type: 'text',
    text: `[Video ${JSON.stringify(name)} is ${String(bytes)} bytes, above the ${String(limit)} bytes this plugin can send inline, so it was not attached. Ask the user to compress, trim, or split it before resending.]`,
  }
}

/** Short marker left when a reference was already attached in this request. */
function dedupNote(name) {
  return { [SYNTHETIC]: true, type: 'text', text: `[video: ${name} — already attached above]` }
}

/** Shared per-request state: path keys, content digests, statistics. */
function freshState() {
  return { paths: new Set(), digests: new Set(), media: [], refused: [], unmatched: 0, unresolved: 0 }
}

/** Replace every file handle in one text value with native parts. */
async function rewriteHandles(config, text, info) {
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
    if (info.paths.has(key)) {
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
    // Content-level dedup: the same bytes via a different path (e.g. the
    // content-addressed attachment copy vs the user's @mention) attach once.
    if (info.digests.has(resolved.digest8)) {
      parts.push(dedupNote(resolved.name))
      cursor = match.index + match[0].length
      changed = true
      continue
    }
    info.digests.add(resolved.digest8)
    info.paths.add(key)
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
async function rewriteMentions(config, text, info, cwd, rootKey) {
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
      const trimmed = trimBareMention(raw)
      end -= trimmed.consumed
      raw = trimmed.value
    }
    const candidate = mentionPath(cwd, raw)
    if (candidate === undefined || !isVideo(candidate)) {
      info.unresolved += 1
      continue
    }
    const key = await dedupKey(candidate)
    if (config.restrictToWorkdir && rootKey !== undefined) {
      if (!(key === rootKey || key.startsWith(rootKey + path.sep))) {
        info.unresolved += 1
        continue
      }
    }
    if (info.paths.has(key)) {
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
    if (info.digests.has(resolved.digest8)) {
      parts.push(dedupNote(resolved.name))
      cursor = end
      changed = true
      continue
    }
    info.digests.add(resolved.digest8)
    info.paths.add(key)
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
async function rewriteText(config, text, info, cwd, rootKey, allowMentions) {
  const afterHandles = await rewriteHandles(config, text, info)
  const source = afterHandles ?? [{ type: 'text', text }]
  const next = []
  let changed = afterHandles !== undefined
  for (const part of source) {
    if (
      allowMentions &&
      !part[SYNTHETIC] &&
      part?.type === 'text' &&
      typeof part.text === 'string'
    ) {
      const mentionParts = await rewriteMentions(config, part.text, info, cwd, rootKey)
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

function systemHasHint(message) {
  const content = message?.content
  if (typeof content === 'string') return content.includes(HINT_MARKER)
  if (Array.isArray(content)) {
    return content.some((p) => p?.type === 'text' && typeof p.text === 'string' && p.text.includes(HINT_MARKER))
  }
  return false
}

/** Attach the media hint to the first system message, or insert one. */
function injectHint(body) {
  if (typeof body.system === 'string') {
    if (!body.system.includes(HINT_MARKER)) body.system = `${body.system}${MEDIA_HINT}`
    return
  }
  if (Array.isArray(body.system)) {
    if (!body.system.some((p) => p?.type === 'text' && p.text?.includes?.(HINT_MARKER))) {
      body.system.push({ type: 'text', text: MEDIA_HINT.trim() })
    }
    return
  }
  const systems = body.messages.filter((m) => m?.role === 'system')
  if (systems.some(systemHasHint)) return
  if (systems.length === 0) {
    body.messages.unshift({ role: 'system', content: MEDIA_HINT.trim() })
    return
  }
  const first = systems[0]
  if (typeof first.content === 'string') {
    first.content = `${first.content}${MEDIA_HINT}`
    return
  }
  first.content.push({ type: 'text', text: MEDIA_HINT.trim() })
}

/** Rewrite the whole request body in place; returns whether anything changed. */
async function rewriteBody(body, config, log) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) return false
  if (!modelMatches(config.onlyModels, body.model)) return false

  const cwd = findCwd(body.messages) || config.workdir || process.cwd()
  const rootKey = config.restrictToWorkdir ? await dedupKey(cwd) : undefined
  const info = freshState()
  let changed = false

  for (const message of body.messages) {
    if (!message || typeof message !== 'object') continue
    const isUser = message.role === 'user'
    if (!isUser && message.role !== 'tool') continue
    const { content } = message
    if (typeof content === 'string') {
      const parts = await rewriteText(config, content, info, isUser ? cwd : undefined, rootKey, isUser)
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
        const parts = await rewriteText(config, part.text, info, isUser ? cwd : undefined, rootKey, isUser)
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
  if (typeof merged.workdir !== 'string') merged.workdir = DEFAULTS.workdir
  merged.restrictToWorkdir = raw.restrictToWorkdir === true
  merged.debug = raw.debug === true
  merged.enabled = raw.enabled !== false

  const logger =
    typeof ctx?.logger === 'function'
      ? ctx.logger('video-part')
      : { info: (msg) => console.log(`[video-part] ${msg}`) }
  const fileLog = makeFileLogger()
  const log = (msg) => {
    fileLog(msg)
    if (merged.debug) logger.info(msg)
  }
  log(`apply: pid=${process.pid} enabled=${String(merged.enabled)} debug=${String(merged.debug)} maxInlineBytes=${String(merged.maxInlineBytes)} onlyModels=${JSON.stringify(merged.onlyModels)}`)

  // Session toggles and the UI Remote exist even when enabled:false, so the
  // chat button can show the master switch as disabled instead of vanishing.
  const toggleStore = createToggleStore({ log })
  installToggleRemote(ctx, toggleStore, { getGlobalEnabled: () => merged.enabled, log })

  if (!merged.enabled) {
    log('disabled by config, outgoing fetch untouched')
    return { dispose: () => {} }
  }

  // Capture the pre-install fetch once; the fallback must never be the
  // wrapper itself (self-recursion when fetch is missing or non-configurable).
  const originalFetch = globalThis.fetch
  let delegate = captureFetchDelegate()
  if (typeof delegate !== 'function') delegate = originalFetch

  const forward = (to, from) => {
    const target = typeof delegate === 'function' ? delegate : originalFetch
    if (typeof target !== 'function') {
      throw new TypeError('video-part: no underlying fetch available')
    }
    return target.call(globalThis, to, from)
  }

  const wrapped = async function videoUrlFetch(input, init) {
    // Per-session switch (default off): fetch calls made while an LLM stream
    // for a session with its toggle off — including non-session direct calls —
    // are forwarded completely untouched (no body read, no rewrite, no hint)
    // and leave a skip record in the hook log.
    const sessionId = currentSessionId()
    if (!toggleStore.get(sessionId)) {
      log(`skipped by session toggle: session=${sessionId ?? 'non-session'}`)
      return forward(input, init)
    }

    // Request-object form: the host's pi-ai wire path calls fetch(request)
    // with init undefined (hook-log evidence 2026-12-21: chat/completions
    // arrives with bodyType=undefined). Clone, rewrite the body, rebuild.
    if (
      input && typeof input === 'object' && !(input instanceof URL) &&
      typeof input.clone === 'function' && typeof input.text === 'function'
    ) {
      try {
        fileLog(`fetch seen: url=${String(input.url ?? '').slice(0, 120)} form=request`)
        const cloned = input.clone()
        const text = await cloned.text()
        if (text.includes('messages')) {
          const parsed = JSON.parse(text)
          const changed = await rewriteBody(parsed, merged, log)
          if (changed) {
            input = new Request(cloned.url, {
              method: input.method,
              headers: input.headers,
              body: JSON.stringify(parsed),
              ...(input.signal ? { signal: input.signal } : {}),
            })
          }
        }
      } catch (error) {
        log(`request-form rewrite failed, forwarding original: ${error?.message ?? error}`)
      }
      return forward(input, init)
    }

    const body = init?.body
    try {
      let url = ''
      if (typeof input === 'string') url = input
      else if (input && typeof input.url === 'string') url = input.url
      fileLog(`fetch seen: url=${url.slice(0, 120)} bodyType=${typeof body}${typeof body === 'string' ? ` len=${body.length}` : ''}`)
    } catch { /* never affect the request */ }
    if (typeof body === 'string' && body.includes('messages')) {
      try {
        const parsed = JSON.parse(body)
        const changed = await rewriteBody(parsed, merged, log)
        if (changed) init = { ...init, body: JSON.stringify(parsed) }
      } catch (error) {
        log(`rewrite failed, forwarding original: ${error?.message ?? error}`)
      }
    }
    return forward(input, init)
  }
  Object.defineProperty(wrapped, 'name', { value: 'videoUrlFetch' })

  let dispose = () => {}
  try {
    dispose = installFetchWrapper(wrapped)
  } catch (error) {
    log(`install failed, plugin inactive: ${error?.message ?? error}`)
  }
  log(`installed on outgoing fetch (maxInlineBytes=${String(merged.maxInlineBytes)})`)

  const disposeSessionScope = installSessionScope(ctx, { log })
  let disposed = false
  const cleanup = () => {
    if (disposed) return
    disposed = true
    try { disposeSessionScope() } catch { /* ignore */ }
    try { dispose() } catch { /* ignore */ }
  }
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup, 'video-part: fetch wrapper + session scope')
  }
  return { dispose: cleanup }
}