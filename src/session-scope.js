// Maps an outgoing fetch() back to the chat session whose LLM stream issued it.
//
// DSH runs every chat completion through the `llm/stream` waterfall with
// `options.sessionId`. The actual HTTP request is made lazily while the
// returned async iterable is consumed (pi-ai keeps the request inside its
// provider stream), so the session id is carried with AsyncLocalStorage and
// every iterator step is executed inside that scope. The global fetch wrapper
// can then ask currentSessionId() which session a request belongs to.
import { AsyncLocalStorage } from 'node:async_hooks'

const sessionScope = new AsyncLocalStorage()

export function currentSessionId() {
  const value = sessionScope.getStore()
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function runInSession(sessionId, fn) {
  return sessionScope.run(sessionId, fn)
}

/** Wrap an async iterable so each next()/return()/throw() runs inside the session scope. */
export function bindSessionIterable(iterable, sessionId) {
  if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') return iterable
  const iterator = sessionScope.run(sessionId, () => iterable[Symbol.asyncIterator]())
  const bound = {
    next(...args) {
      return sessionScope.run(sessionId, () => iterator.next(...args))
    },
    [Symbol.asyncIterator]() {
      return bound
    },
  }
  if (typeof iterator.return === 'function') {
    bound.return = (...args) => sessionScope.run(sessionId, () => iterator.return(...args))
  }
  if (typeof iterator.throw === 'function') {
    bound.throw = (...args) => sessionScope.run(sessionId, () => iterator.throw(...args))
  }
  return {
    [Symbol.asyncIterator]() {
      return bound
    },
  }
}

/** One `llm/stream` waterfall step: enter the session scope and keep it across iteration. */
export function wrapLlmStream(options, next) {
  const raw = options?.sessionId
  const sessionId = typeof raw === 'string' && raw !== '' ? raw : undefined
  if (sessionId === undefined) return next()
  const downstream = sessionScope.run(sessionId, () => next())
  return bindSessionIterable(downstream, sessionId)
}

/**
 * Subscribe to the `llm/stream` waterfall. Returns a disposer; the caller owns
 * lifecycle cleanup through its own ctx.effect.
 */
export function installSessionScope(ctx, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {}
  if (!ctx || typeof ctx.on !== 'function') return () => {}
  let off
  try {
    off = ctx.on('llm/stream', (streamOptions, next) => wrapLlmStream(streamOptions, next), { global: true })
  } catch (error) {
    log(`llm/stream hook unavailable: ${error?.message ?? error}`)
    return () => {}
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    if (typeof off === 'function') {
      try { off() } catch { /* ignore */ }
    }
  }
}