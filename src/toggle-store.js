// Per-session video rewrite toggle store.
//
// Absent entry = disabled: video inlining is opt-in per session (default off,
// like the vision toggle). Only explicit per-session values are persisted, as
// a small JSON file written atomically so a crash never leaves a half-written
// state file.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_STATE_FILE = path.join(os.homedir(), '.dsh', 'video-part-toggles.json')

const MAX_SESSIONS = 5000

export function resolveStateFile() {
  const override = process.env.DSH_VIDEO_PART_STATE_FILE
  return typeof override === 'string' && override.trim() !== '' ? override : DEFAULT_STATE_FILE
}

function readStates(raw) {
  const states = new Map()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return states
  const sessions = raw.sessions
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return states
  for (const [sessionId, enabled] of Object.entries(sessions)) {
    if (typeof sessionId === 'string' && sessionId !== '' && typeof enabled === 'boolean') {
      states.set(sessionId, enabled)
    }
  }
  return states
}

export function createToggleStore(options = {}) {
  const file = typeof options.file === 'string' && options.file !== '' ? options.file : resolveStateFile()
  const log = typeof options.log === 'function' ? options.log : () => {}
  const states = new Map()

  try {
    states.clear()
    for (const [sessionId, enabled] of readStates(JSON.parse(readFileSync(file, 'utf8')))) {
      states.set(sessionId, enabled)
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      log(`toggle store: ignoring unreadable state file (${error?.code ?? 'parse error'})`)
    }
  }

  function persist() {
    const text = `${JSON.stringify({ version: 1, sessions: Object.fromEntries(states) }, null, 2)}\n`
    const dir = path.dirname(file)
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmp, text, 'utf8')
      try {
        renameSync(tmp, file)
      } catch {
        // Windows can refuse a rename over an existing file; fall back to a
        // direct write and clean the temporary file.
        writeFileSync(file, text, 'utf8')
        try { unlinkSync(tmp) } catch { /* ignore */ }
      }
    } catch (error) {
      log(`toggle store: persist failed (${error?.code ?? 'error'})`)
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
  }

  return {
    file,
    get(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      const value = states.get(sessionId)
      return typeof value === 'boolean' ? value : false
    },
    set(sessionId, enabled) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      if (typeof enabled !== 'boolean') return false
      states.delete(sessionId)
      states.set(sessionId, enabled)
      while (states.size > MAX_SESSIONS) {
        const oldest = states.keys().next().value
        if (oldest === undefined) break
        states.delete(oldest)
      }
      persist()
      return true
    },
    snapshot() {
      return Object.fromEntries(states)
    },
  }
}