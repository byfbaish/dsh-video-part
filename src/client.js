// dsh-video-part · browser half (hand-written lazy-CJS factory, no bundler).
// Registers a compact toggle beside the composer's model/vision controls that
// switches native video rewriting per chat session through the host Remote
// namespace `videoPartToggle`. Only requires React (seeded by the host).
window.__ModuleLoader__.load({
  id: 'dsh-video-part',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const h = React.createElement

    const TOGGLE_PACKAGE = 'dsh-video-part'
    const TOGGLE_NAMESPACE = 'videoPartToggle'
    const TOGGLE_VIEW_TYPE = TOGGLE_PACKAGE + '#VideoPartToggleView'
    const SESSION_ID_TYPE = '@deepseek-ai/dsh-session/types#SessionId'
    const STYLE_ID = 'dsh-video-part-toggle-style'

    function check(predicate) {
      return {
        parse(value) {
          if (!predicate(value)) throw new TypeError('Invalid dsh-video-part toggle wire value')
          return value
        },
      }
    }
    function exact(value, keys) {
      return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === keys.length &&
        keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    }
    const sessionIdSchema = check((value) => typeof value === 'string' && value.length > 0)
    const enabledSchema = check((value) => typeof value === 'boolean')
    const viewSchema = check((value) =>
      exact(value, ['enabled', 'globalEnabled']) &&
      typeof value.enabled === 'boolean' && typeof value.globalEnabled === 'boolean')

    function createContribution() {
      const codec = (typeSymbol, schema) => ({ mode: 'strict', typeSymbol, create: () => schema })
      const viewResult = codec(TOGGLE_VIEW_TYPE, viewSchema)
      return {
        package: TOGGLE_PACKAGE,
        descriptors: [
          {
            id: TOGGLE_PACKAGE + '#' + TOGGLE_NAMESPACE + '/view',
            service: TOGGLE_NAMESPACE,
            namespace: TOGGLE_NAMESPACE,
            method: 'view',
            invocation: { kind: 'direct' },
            parameters: [
              { name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec(SESSION_ID_TYPE, sessionIdSchema) },
            ],
            cancellation: { parameter: 'signal' },
            result: viewResult,
          },
          {
            id: TOGGLE_PACKAGE + '#' + TOGGLE_NAMESPACE + '/set',
            service: TOGGLE_NAMESPACE,
            namespace: TOGGLE_NAMESPACE,
            method: 'set',
            invocation: { kind: 'direct' },
            parameters: [
              { name: 'sessionId', wire: 'sessionId', source: 'json', codec: codec(SESSION_ID_TYPE, sessionIdSchema) },
              { name: 'enabled', wire: 'enabled', source: 'json', codec: codec('boolean', enabledSchema) },
            ],
            cancellation: { parameter: 'signal' },
            result: viewResult,
          },
        ],
      }
    }

    // Chip chrome follows the shipped composer controls (dsh-vision-router's
    // Vision chip): 28px tall, token radius, no border, token hover fill and
    // selected-chip treatment. Labels collapse to the 14px glyph below the
    // composer row's 460px container cut so the model trigger keeps its room.
    const TOGGLE_CSS =
      '.vp-video-toggle{display:inline-flex;align-items:center;gap:4px;min-width:0;height:28px;' +
      'padding:0 8px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;' +
      'color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;font-weight:500;' +
      'line-height:20px;cursor:pointer;white-space:nowrap}' +
      '.vp-video-toggle:hover:not(:disabled):not([aria-disabled="true"]){background:var(--dsw-alias-interactive-bg-hover)}' +
      '.vp-video-toggle:focus-visible{outline:var(--dsw-focus-ring-width) solid ' +
      'var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px}' +
      '.vp-video-toggle:disabled,.vp-video-toggle[aria-disabled="true"]{cursor:default}' +
      '.vp-video-toggle[data-dimmed="true"]{opacity:.65}' +
      '.vp-video-toggle[data-active="true"]{color:var(--dsw-alias-label-primary);' +
      'background:var(--dsw-alias-button-ghost-active-fill);' +
      'box-shadow:inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border)}' +
      '.vp-video-toggle[data-active="true"]:hover:not(:disabled):not([aria-disabled="true"]){' +
      'background:var(--dsw-alias-button-ghost-active-hover)}' +
      '.vp-video-toggle-glyph{display:inline-flex;align-items:center;justify-content:center;' +
      'flex:0 0 auto;width:14px;height:14px;color:currentColor}' +
      '@container (max-width:460px){.vp-video-toggle-label{display:none}}'

    function installStyles() {
      if (typeof document === 'undefined' || !document.head) return undefined
      const existing = document.getElementById(STYLE_ID)
      if (existing) existing.remove()
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.setAttribute('data-dsh-video-part', 'toggle-style')
      style.textContent = TOGGLE_CSS
      document.head.appendChild(style)
      return function () {
        try { style.remove() } catch (_) { /* ignore */ }
      }
    }

    function detectLang() {
      try {
        const lang = (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) ||
          (typeof navigator !== 'undefined' && navigator.language) || ''
        return /^zh/i.test(String(lang)) ? 'zh' : 'en'
      } catch (_) {
        return 'en'
      }
    }

    // One Remote mount per client plugin fiber; each ToggleButton instance owns
    // its own session-scoped view fetch and write. No optimistic state: the
    // displayed value only changes after the host confirms it.
    function createToggleBridge(scope) {
      const FAILED = { status: 'failed', api: null }
      const WAITING = { status: 'waiting', api: null }
      let snapshot = WAITING
      const listeners = new Set()
      function publish(next) {
        snapshot = next
        for (const notify of [...listeners]) {
          try { notify() } catch (_) { /* ignore */ }
        }
      }
      const bridge = {
        subscribe(notify) {
          listeners.add(notify)
          return () => listeners.delete(notify)
        },
        getSnapshot() { return snapshot },
      }
      if (typeof scope.inject !== 'function' || typeof scope.effect !== 'function') {
        publish(FAILED)
        return bridge
      }
      try {
        scope.inject(['remote', 'typert'], (owner) => {
          if (typeof owner?.remote?.$mount !== 'function' || typeof owner.effect !== 'function') {
            publish(FAILED)
            return
          }
          owner.effect(async () => {
            let closed = false
            let dispose
            try {
              dispose = await owner.remote.$mount(createContribution())
              owner.inject(['remote.' + TOGGLE_NAMESPACE], (caller) => {
                if (closed) return
                const api = caller.remote[TOGGLE_NAMESPACE]
                const ready = () => { if (!closed) publish({ status: 'ready', api }) }
                ready()
                caller.on?.('connection/reset', ready)
                caller.effect(() => () => {
                  if (!closed) publish(WAITING)
                }, 'dsh-video-part: toggle namespace retirement')
              })
            } catch (error) {
              console.warn('dsh-video-part: toggle Remote client mount failed:', error)
              if (!closed) publish(FAILED)
            }
            return async () => {
              closed = true
              publish(FAILED)
              try { await dispose?.() } catch (_) { /* ignore */ }
            }
          }, 'dsh-video-part: toggle Remote client mount')
        })
      } catch (error) {
        console.warn('dsh-video-part: toggle Remote injection failed:', error)
        publish(FAILED)
      }
      return bridge
    }

    const NOOP_SUBSCRIBE = () => () => {}
    const FAILED_SNAPSHOT = { status: 'failed', api: null }
    const getFailedSnapshot = () => FAILED_SNAPSHOT

    // Solid video-camera glyph used when this session's toggle is on.
    const ICON_VIDEO_PATH =
      'M3.75 3.5h4.25a2.25 2.25 0 0 1 2.25 2.25v4.5a2.25 2.25 0 0 1-2.25 2.25H3.75A2.25 2.25 0 0 1 1.5 10.25v-4.5A2.25 2.25 0 0 1 3.75 3.5z' +
      'M10.25 7l3.38-1.9a.8.8 0 0 1 1.12.72v4.36a.8.8 0 0 1-1.12.72L10.25 9z'
    // Outlined camera + top-left to bottom-right slash used for off/disabled states.
    const ICON_VIDEO_OFF_PATH =
      'M3.75 3.5h4.25a2.25 2.25 0 0 1 2.25 2.25v4.5a2.25 2.25 0 0 1-2.25 2.25H3.75A2.25 2.25 0 0 1 1.5 10.25v-4.5A2.25 2.25 0 0 1 3.75 3.5z' +
      'M10.25 7l3.38-1.9a.8.8 0 0 1 1.12.72v4.36a.8.8 0 0 1-1.12.72L10.25 9' +
      'M2.5 2.5L13.5 13.5'

    function ToggleButton(props) {
      const bridge = props.bridge
      const sessionId = props.sessionId
      const mount = React.useSyncExternalStore(
        bridge && typeof bridge.subscribe === 'function' ? bridge.subscribe : NOOP_SUBSCRIBE,
        bridge && typeof bridge.getSnapshot === 'function' ? bridge.getSnapshot : getFailedSnapshot,
      )
      const viewState = React.useState({ status: 'waiting', enabled: true, globalEnabled: true })
      const view = viewState[0]
      const setView = viewState[1]
      const busyState = React.useState(false)
      const busy = busyState[0]
      const setBusy = busyState[1]
      const alive = React.useRef(true)
      React.useEffect(() => () => { alive.current = false }, [])

      const api = mount && mount.status === 'ready' ? mount.api : null
      const mountStatus = mount ? mount.status : 'waiting'

      React.useEffect(() => {
        let cancelled = false
        if (!api || mountStatus !== 'ready' || typeof sessionId !== 'string' || sessionId === '' ||
            typeof api.view !== 'function') {
          setView((prev) => ({
            status: mountStatus === 'failed' ? 'failed' : api ? 'loading' : 'waiting',
            enabled: prev.enabled,
            globalEnabled: prev.globalEnabled,
          }))
          return undefined
        }
        setView((prev) => ({ status: 'loading', enabled: prev.enabled, globalEnabled: prev.globalEnabled }))
        let request
        try {
          request = Promise.resolve(api.view(sessionId))
        } catch (_) {
          request = Promise.reject(new Error('view failed'))
        }
        request.then((result) => {
          if (cancelled || !alive.current) return
          if (!result || result.ok !== true || !result.value ||
              typeof result.value.enabled !== 'boolean' || typeof result.value.globalEnabled !== 'boolean') {
            setView((prev) => ({ status: 'failed', enabled: prev.enabled, globalEnabled: prev.globalEnabled }))
            return
          }
          setView({ status: 'ready', enabled: result.value.enabled, globalEnabled: result.value.globalEnabled })
        }, () => {
          if (cancelled || !alive.current) return
          setView((prev) => ({ status: 'failed', enabled: prev.enabled, globalEnabled: prev.globalEnabled }))
        })
        return () => { cancelled = true }
      }, [api, mountStatus, sessionId])

      function onClick() {
        if (busy || !api || typeof api.set !== 'function' || view.status !== 'ready' || !view.globalEnabled) return
        const nextEnabled = !view.enabled
        setBusy(true)
        let request
        try {
          request = Promise.resolve(api.set(sessionId, nextEnabled))
        } catch (_) {
          request = Promise.reject(new Error('set failed'))
        }
        request.then((result) => {
          if (!alive.current) return
          if (result && result.ok === true && result.value && typeof result.value.enabled === 'boolean') {
            setView({
              status: 'ready',
              enabled: result.value.enabled,
              globalEnabled: result.value.globalEnabled === true,
            })
          }
          setBusy(false)
        }, () => {
          if (alive.current) setBusy(false)
        })
      }

      const zh = detectLang() === 'zh'
      const label = zh ? '视频' : 'Video'
      const globalOff = view.globalEnabled === false
      const controlled = view.status === 'ready'
      const active = controlled && view.enabled === true && !globalOff
      const disabled = busy || !controlled || globalOff
      const dimmed = !controlled || globalOff || (controlled && !view.enabled)

      let hint
      if (view.status === 'failed') {
        hint = zh ? '视频直传开关不可用' : 'Native video toggle is unavailable'
      } else if (!controlled) {
        hint = zh ? '正在读取本会话的视频直传状态…' : 'Loading native video state for this session…'
      } else if (globalOff) {
        hint = zh ? '视频直传已被全局配置关闭（enabled: false）' : 'Native video is disabled by global config (enabled: false)'
      } else if (busy) {
        hint = zh ? '正在保存本会话设置…' : 'Saving this session setting…'
      } else if (view.enabled) {
        hint = zh ? '关闭本会话的视频直传（当前：开）' : 'Turn off native video for this session (currently on)'
      } else {
        hint = zh ? '开启本会话的视频直传（当前：关）' : 'Turn on native video for this session (currently off)'
      }

      const glyph = h('span', { className: 'vp-video-toggle-glyph', 'aria-hidden': 'true' },
        active
          ? h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'currentColor' },
              h('path', { d: ICON_VIDEO_PATH }))
          : h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 },
              h('path', { d: ICON_VIDEO_OFF_PATH, strokeLinecap: 'round', strokeLinejoin: 'round' })),
      )

      return h('button', {
        type: 'button',
        className: 'vp-video-toggle',
        'data-video-part-toggle': 'true',
        'data-active': String(active),
        'data-global-enabled': String(!globalOff),
        'data-dimmed': String(dimmed),
        'aria-pressed': active,
        'aria-label': label + ' — ' + hint,
        'aria-disabled': disabled ? 'true' : undefined,
        disabled: disabled,
        title: hint,
        onClick: onClick,
      }, glyph, h('span', { className: 'vp-video-toggle-label' }, label))
    }

    function apply(ctx) {
      let bridge
      try {
        bridge = createToggleBridge(ctx)
      } catch (_) {
        bridge = {
          subscribe: NOOP_SUBSCRIBE,
          getSnapshot: getFailedSnapshot,
        }
      }
      try {
        ctx.effect(() => installStyles(), 'dsh-video-part: toggle styles')
      } catch (_) { /* styles are cosmetic */ }
      try {
        ctx.effect(function () {
          return ctx.slots.inject('conversation.input.right', function* () {
            yield ctx.slots.register({
              name: 'conversation.input.right',
              id: 'video-part-toggle',
              order: 41,
              label: 'Video',
            }, function VideoPartToggle(props) {
              return h(ToggleButton, Object.assign({}, props, { bridge: bridge }))
            })
          })
        }, 'dsh-video-part: composer video toggle')
      } catch (error) {
        console.warn('dsh-video-part: failed to register composer toggle:', error)
      }
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})