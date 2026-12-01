/**
 * Orca Browser Bridge: the side panel's half of the background worker.
 *
 * Loaded by background.js with importScripts, inside a try, so nothing here
 * can take the bridge down. Everything is off until the Orca app on this
 * machine answers `orca_panel_hello` with `ultra: true`:
 *
 *   - an older Orca app answers "unknown query type"   -> no panel
 *   - an Orca app without Ultra Command never answers   -> no panel
 *   - no Orca app running                               -> no change
 *
 * So an install that has not been given the panel keeps exactly the popup,
 * the floating button and the commands it had before. The manifest names no
 * default side panel for the same reason: the path is set here, on a yes.
 */

/* global chrome, sendQueryToDesktop, anyConnected */

(function () {
  const PANEL_PATH = 'sidepanel/sidepanel.html'
  const HELLO_TIMEOUT_MS = 4000
  const MENU_ASK = 'orca-ask-selection'
  const MENU_OPEN = 'orca-open-panel'

  let on = false
  /** The look the app wears ('orcars' or 'default'); the panel wears the same. */
  let theme = 'default'
  let asking = false
  /** Side panel pages that are open, by port. */
  const ports = new Set()
  /** Words picked with the right-click menu, waiting for the panel to open and ask for them. */
  let pending = null

  const hasPanel = () => typeof chrome !== 'undefined' && !!chrome.sidePanel && typeof chrome.sidePanel.setOptions === 'function'

  function tellPages() {
    chrome.runtime.sendMessage({ type: 'panel_status', on, theme }).catch(() => {})
    for (const port of ports) {
      try { port.postMessage({ event: 'panel_status', data: { on, theme, connected: anyConnected() } }) } catch (_) { /* closed */ }
    }
  }

  function menus(show) {
    if (!chrome.contextMenus) return
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError
      if (!show) return
      chrome.contextMenus.create({ id: MENU_ASK, title: 'Ask Orca about this', contexts: ['selection'] }, () => void chrome.runtime.lastError)
      chrome.contextMenus.create({ id: MENU_OPEN, title: 'Open Orca side panel', contexts: ['page'] }, () => void chrome.runtime.lastError)
    })
  }

  function set(next, look) {
    if (!hasPanel()) next = false
    const nextTheme = look === 'orcars' ? 'orcars' : 'default'
    if (next === on) {
      if (nextTheme !== theme) {
        theme = nextTheme
        try { chrome.storage.session.set({ orcaPanelTheme: theme }) } catch (_) { /* not available */ }
        tellPages()
      }
      return
    }
    on = next
    theme = nextTheme
    try {
      const done = on
        ? chrome.sidePanel.setOptions({ path: PANEL_PATH, enabled: true })
        : chrome.sidePanel.setOptions({ enabled: false })
      if (done && done.catch) done.catch(() => {})
    } catch (_) { /* this browser has no side panel */ }
    menus(on)
    try { chrome.storage.session.set({ orcaPanelOn: on, orcaPanelTheme: theme }) } catch (_) { /* not available */ }
    tellPages()
  }

  /** Ask the app whether this install has the panel. Silence, or an app that does not know the question, means no. */
  function hello() {
    if (asking || !hasPanel()) return
    if (!anyConnected()) return
    asking = true
    sendQueryToDesktop('orca_panel_hello', {}, HELLO_TIMEOUT_MS)
      .then((r) => set(!!(r && r.ultra === true), r && r.theme))
      .catch(() => set(false))
      .finally(() => { asking = false })
  }

  function openFor(tab) {
    if (!on || !tab || !hasPanel() || typeof chrome.sidePanel.open !== 'function') return
    // Called straight from the press: the browser only opens a side panel in answer to one.
    const opening = chrome.sidePanel.open({ windowId: tab.windowId })
    if (opening && opening.catch) opening.catch(() => {})
  }

  const fromPanel = (sender) => !!sender && sender.id === chrome.runtime.id && !sender.tab
    && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL('sidepanel/'))

  self.orcaPanel = {
    /** A socket to the app opened or closed. */
    onLink() {
      if (anyConnected()) setTimeout(hello, 600)
      tellPages()
    },

    /** Every keep-alive: notices Ultra Command being switched on or off in the app. */
    onTick() {
      hello()
    },

    /** Something the app pushed without being asked: `{ event, data }`. */
    onEvent(msg) {
      if (msg.event === 'panel_hello') {
        set(!!(msg.data && msg.data.ultra === true), msg.data && msg.data.theme)
        return
      }
      for (const port of ports) {
        try { port.postMessage({ event: msg.event, data: msg.data }) } catch (_) { /* closed */ }
      }
    },

    /** True when the message was the panel's and has been taken. */
    onMessage(msg, sender, sendResponse) {
      if (!msg || typeof msg.type !== 'string') return false

      if (msg.type === 'orca_panel_status') {
        sendResponse({ on, theme, connected: anyConnected() })
        return true
      }

      // The popup's and the floating button's "open the side panel".
      if (msg.type === 'orca_open_panel') {
        if (sender.tab) openFor(sender.tab)
        sendResponse({ ok: on })
        return true
      }

      if (msg.type === 'orca_panel_pending') {
        if (!fromPanel(sender)) return false
        sendResponse({ pending })
        pending = null
        return true
      }

      // The panel's questions to the app. Only the panel page itself may ask:
      // a page's content script must never be able to speak to Ultra Command.
      if (msg.type === 'orca_panel_query') {
        if (!fromPanel(sender)) {
          sendResponse({ ok: false, error: 'Not allowed' })
          return true
        }
        const q = String(msg.q || '')
        if (!on || !(q.startsWith('orca_panel_') || q.startsWith('orca_ultra_') || q === 'orca_add_contact')) {
          sendResponse({ ok: false, error: 'Not available' })
          return true
        }
        sendQueryToDesktop(q, msg.payload || {}, Math.min(Math.max(Number(msg.timeout) || 10000, 1000), 30000))
          .then((data) => sendResponse({ ok: true, data }))
          .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }))
        return true
      }

      return false
    },

    /** The keyboard shortcut. True when it was the panel's. */
    onCommand(command, tab) {
      if (command !== 'open-panel') return false
      openFor(tab)
      return true
    },
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'orca-panel' || !fromPanel(port.sender)) return
    ports.add(port)
    port.onDisconnect.addListener(() => ports.delete(port))
    try { port.postMessage({ event: 'panel_status', data: { on, theme, connected: anyConnected() } }) } catch (_) { /* closed */ }
  })

  if (chrome.contextMenus && chrome.contextMenus.onClicked) {
    chrome.contextMenus.onClicked.addListener((info, tab) => {
      if (info.menuItemId !== MENU_ASK && info.menuItemId !== MENU_OPEN) return
      openFor(tab)
      if (info.menuItemId === MENU_ASK && info.selectionText) {
        pending = { selection: String(info.selectionText).slice(0, 4000), tabId: tab && tab.id, at: Date.now() }
        for (const port of ports) {
          try { port.postMessage({ event: 'panel_pending', data: pending }) } catch (_) { /* closed */ }
        }
      }
    })
  }

  // The worker was asleep: pick up where it left off, then ask again.
  try {
    chrome.storage.session.get(['orcaPanelOn', 'orcaPanelTheme']).then((v) => {
      if (v && v.orcaPanelOn === true && hasPanel()) {
        on = true
        theme = v.orcaPanelTheme === 'orcars' ? 'orcars' : 'default'
        const done = chrome.sidePanel.setOptions({ path: PANEL_PATH, enabled: true })
        if (done && done.catch) done.catch(() => {})
        tellPages()
      } else if (hasPanel()) {
        const done = chrome.sidePanel.setOptions({ enabled: false })
        if (done && done.catch) done.catch(() => {})
      }
    }).catch(() => {})
  } catch (_) { /* not available */ }
})()
