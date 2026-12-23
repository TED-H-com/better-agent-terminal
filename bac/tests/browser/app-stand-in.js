// What the page finds in place of the app when ./agent-screens.mjs runs it in a browser. The
// page's commands go to the runner (window.__app), and the runner hands the page the app's
// events (window.__appEvent).
(() => {
  const callbacks = new Map()
  const listeners = new Map()
  let nextId = 1
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback(callback, once) {
      const id = nextId++
      callbacks.set(id, (payload) => {
        if (once) callbacks.delete(id)
        return callback && callback(payload)
      })
      return id
    },
    unregisterCallback(id) { callbacks.delete(id) },
    convertFileSrc: (path) => path,
    async invoke(cmd, args = {}) {
      if (cmd === 'plugin:event|listen') {
        if (!listeners.has(args.event)) listeners.set(args.event, new Set())
        listeners.get(args.event).add(args.handler)
        return args.handler
      }
      if (cmd === 'plugin:event|unlisten') {
        listeners.get(args.event)?.delete(args.eventId)
        return null
      }
      const reply = await window.__app(cmd, args)
      if (!reply.ok) throw reply.error
      return reply.value
    },
  }
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener(event, id) { listeners.get(event)?.delete(id) } }
  window.__appEvent = (event, payload) => {
    for (const id of [...(listeners.get(event) ?? [])]) callbacks.get(id)?.({ event, id, payload })
  }
})()
