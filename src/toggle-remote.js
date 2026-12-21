// Host half of the per-session toggle Remote (Typert manual contribution).
//
// The chat UI calls `remote.videoPartToggle.view(sessionId)` and
// `remote.videoPartToggle.set(sessionId, enabled)`. The receiver is provided
// as a Cordis service with a `typertRemote` binding so DSH's API gateway can
// dispatch to it without any extra HTTP route or provider configuration.
export const TOGGLE_PACKAGE = 'dsh-video-part'
export const TOGGLE_NAMESPACE = 'videoPartToggle'
export const TOGGLE_VIEW_TYPE = `${TOGGLE_PACKAGE}#VideoPartToggleView`
const SESSION_ID_TYPE = '@deepseek-ai/dsh-session/types#SessionId'

function makeViewSchema() {
  return {
    parse(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('video-part toggle view must be an object')
      }
      if (typeof value.enabled !== 'boolean' || typeof value.globalEnabled !== 'boolean') {
        throw new TypeError('video-part toggle view fields must be booleans')
      }
      return { enabled: value.enabled, globalEnabled: value.globalEnabled }
    },
  }
}

const SESSION_ID_CODEC = {
  mode: 'strict',
  typeSymbol: SESSION_ID_TYPE,
  create: () => ({
    parse(value) {
      if (typeof value !== 'string' || value === '') throw new TypeError('sessionId must be a non-empty string')
      return value
    },
  }),
}

const ENABLED_CODEC = {
  mode: 'strict',
  typeSymbol: 'boolean',
  create: () => ({
    parse(value) {
      if (typeof value !== 'boolean') throw new TypeError('enabled must be a boolean')
      return value
    },
  }),
}

export function createToggleDescriptors() {
  const codec = (typeSymbol, create) => ({ mode: 'strict', typeSymbol, create })
  const viewResult = codec(TOGGLE_VIEW_TYPE, makeViewSchema)
  return [
    {
      id: `${TOGGLE_PACKAGE}#${TOGGLE_NAMESPACE}/view`,
      service: TOGGLE_NAMESPACE,
      namespace: TOGGLE_NAMESPACE,
      method: 'view',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'sessionId', wire: 'sessionId', source: 'json', codec: SESSION_ID_CODEC }],
      cancellation: { parameter: 'signal' },
      result: viewResult,
    },
    {
      id: `${TOGGLE_PACKAGE}#${TOGGLE_NAMESPACE}/set`,
      service: TOGGLE_NAMESPACE,
      namespace: TOGGLE_NAMESPACE,
      method: 'set',
      invocation: { kind: 'direct' },
      parameters: [
        { name: 'sessionId', wire: 'sessionId', source: 'json', codec: SESSION_ID_CODEC },
        { name: 'enabled', wire: 'enabled', source: 'json', codec: ENABLED_CODEC },
      ],
      cancellation: { parameter: 'signal' },
      result: viewResult,
    },
  ]
}

export function installToggleRemote(ctx, store, options = {}) {
  if (
    typeof ctx?.inject !== 'function' ||
    typeof store?.get !== 'function' ||
    typeof store?.set !== 'function'
  ) {
    return
  }
  const getGlobalEnabled = typeof options.getGlobalEnabled === 'function' ? options.getGlobalEnabled : () => true
  const log = typeof options.log === 'function' ? options.log : () => {}
  const descriptors = createToggleDescriptors()
  try {
    ctx.inject(['typert'], (owner) => {
      const registry = owner?.typert
      if (typeof registry?.register !== 'function' || typeof owner.provide !== 'function' || typeof owner.effect !== 'function') {
        log('toggle Remote unavailable: typert service has no manual register API')
        return
      }
      const viewOf = (sessionId) => ({
        enabled: store.get(sessionId),
        globalEnabled: getGlobalEnabled() === true,
      })
      const receiver = {
        async view(sessionId, signal) {
          signal?.throwIfAborted?.()
          return viewOf(sessionId)
        },
        async set(sessionId, enabled, signal) {
          signal?.throwIfAborted?.()
          const before = viewOf(sessionId)
          // Global enabled:false is the master switch: per-session writes are ignored.
          if (!before.globalEnabled) return before
          if (!store.set(sessionId, enabled)) return before
          log(`session toggle updated: session=${sessionId} enabled=${String(enabled)}`)
          return viewOf(sessionId)
        },
      }
      Object.defineProperty(receiver, 'typertRemote', {
        value: Object.freeze({
          service: receiver,
          serviceKey: TOGGLE_NAMESPACE,
          namespace: TOGGLE_NAMESPACE,
        }),
        enumerable: true,
      })
      let unprovide
      let withdraw
      let active = true
      const dispose = () => {
        if (!active) return
        active = false
        try { void Promise.resolve(withdraw?.()).catch(() => {}) } catch { /* ignore */ }
        try { void Promise.resolve(unprovide?.()).catch(() => {}) } catch { /* ignore */ }
      }
      try {
        unprovide = owner.provide(TOGGLE_NAMESPACE, receiver)
        withdraw = registry.register({
          package: TOGGLE_PACKAGE,
          face: 'host',
          schemas: [],
          model: { services: [], events: [], objects: [] },
          invocations: descriptors,
        })
      } catch (error) {
        log(`toggle Remote registration failed: ${error?.message ?? error}`)
        dispose()
        return
      }
      owner.effect(() => dispose, 'video-part: toggle Remote lifetime')
    })
  } catch (error) {
    log(`toggle Remote unavailable: ${error?.message ?? error}`)
  }
}