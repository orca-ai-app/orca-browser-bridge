/**
 * Orca Browser Bridge - Background Service Worker (v4)
 *
 * v1/v2: WebSocket bridge to Orca desktop (ws://127.0.0.1:19840)
 * v3: + contextual intelligence overlay (was: direct Supabase; now: over WS)
 * v4: removed all Supabase credentials; all queries route to desktop over WS
 */

// Two Orca desktops can run side by side on this machine: Orca.app (orca-mac,
// the day-to-day automation host) on 19840 and a second Orca instance on
// 19841. The extension maintains a socket to EACH; commands are
// answered on the socket they arrived from, so both apps get served without
// fighting over one port.
const WS_ENDPOINTS = [
  'ws://127.0.0.1:19840', // Orca.app (orca-mac)
  'ws://127.0.0.1:19841', // second Orca instance
]
const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 30000

// url -> { ws: WebSocket|null, reconnectAttempts: number, reconnectPending: boolean }
const sockets = new Map(WS_ENDPOINTS.map((url) => [url, { ws: null, reconnectAttempts: 0, reconnectPending: false }]))

// Pending query promises keyed by query_id, for WS-routed Supabase lookups.
const pendingQueries = {}

// The page side of Ultra Command (`ultra_page` below). Loaded here, at the top
// level, as a service worker requires. A failure to load must not take the
// rest of the bridge down with it, so the command checks for the function.
try {
  importScripts('ultra-page.js')
} catch (e) {
  console.warn('[Orca] ultra-page.js did not load:', e && e.message)
}

// The side panel (panel-bg.js). Off until the Orca app says this install has
// it; loaded the same guarded way, and every call to it below is optional.
try {
  importScripts('panel-bg.js')
} catch (e) {
  console.warn('[Orca] panel-bg.js did not load:', e && e.message)
}

function panelHook(name, ...args) {
  try {
    const p = self.orcaPanel
    return p && typeof p[name] === 'function' ? p[name](...args) : false
  } catch (e) {
    console.warn('[Orca] side panel hook failed:', name, e && e.message)
    return false
  }
}

// ============================================================
// WebSocket lifecycle (per endpoint)
// ============================================================

function connectAll() {
  for (const url of WS_ENDPOINTS) connect(url)
}

function connect(url) {
  const sock = sockets.get(url)
  if (!sock) return
  if (sock.ws && sock.ws.readyState <= WebSocket.OPEN) return

  let ws
  try {
    ws = new WebSocket(url)
  } catch (e) {
    console.warn(`[Orca Bridge] WebSocket creation failed (${url}):`, e.message)
    scheduleReconnect(url)
    return
  }
  sock.ws = ws
  broadcastState()

  ws.onopen = () => {
    console.log(`[Orca Bridge] Connected to Orca (${url})`)
    sock.reconnectAttempts = 0
    broadcastState()
    panelHook('onLink')
  }

  ws.onmessage = async (event) => {
    try {
      const msg = JSON.parse(event.data)

      // Reply from desktop to an overlay query we sent (has query_id, no command)
      if (msg.query_id && pendingQueries[msg.query_id]) {
        const { resolve, reject } = pendingQueries[msg.query_id]
        delete pendingQueries[msg.query_id]
        if (msg.success) {
          resolve(msg.data)
        } else {
          reject(new Error(msg.error || 'Query failed'))
        }
        return
      }

      // Desktop-initiated command request: { id, command, params } —
      // answered on the socket it arrived from.
      if (msg.id && msg.command) {
        const response = await handleCommand(msg)
        ws.send(JSON.stringify(response))
        return
      }

      // Something the desktop pushed without being asked: { event, data }.
      // Only the side panel uses these.
      if (typeof msg.event === 'string') {
        panelHook('onEvent', msg)
        return
      }
    } catch (err) {
      console.error('[Orca Bridge] Message handling error:', err)
    }
  }

  ws.onclose = () => {
    console.log(`[Orca Bridge] Disconnected from Orca (${url})`)
    if (sock.ws === ws) sock.ws = null
    broadcastState()
    panelHook('onLink')
    scheduleReconnect(url)
  }

  ws.onerror = () => {
    // Connection refused is expected when that Orca desktop is not running
  }
}

function scheduleReconnect(url) {
  const sock = sockets.get(url)
  if (!sock || sock.reconnectPending) return
  sock.reconnectPending = true
  const delaySec = Math.min(RECONNECT_BASE_MS * Math.pow(2, sock.reconnectAttempts), RECONNECT_MAX_MS) / 1000
  sock.reconnectAttempts++
  chrome.alarms.create(`orca-reconnect@${url}`, { delayInMinutes: delaySec / 60 })
}

function disconnectAll() {
  for (const [url, sock] of sockets) {
    chrome.alarms.clear(`orca-reconnect@${url}`)
    sock.reconnectPending = false
    if (sock.ws) {
      sock.ws.close()
      sock.ws = null
    }
    sock.reconnectAttempts = 0
  }
  broadcastState()
}

function openSockets() {
  return WS_ENDPOINTS
    .map((url) => sockets.get(url)?.ws)
    .filter((ws) => ws && ws.readyState === WebSocket.OPEN)
}

function anyConnected() {
  return openSockets().length > 0
}

function broadcastState() {
  const connected = anyConnected()
  chrome.runtime.sendMessage({
    type: 'status_changed',
    state: connected ? 'connected' : 'disconnected',
    connected,
    reconnectAttempts: Math.max(...[...sockets.values()].map((s) => s.reconnectAttempts)),
  }).catch(() => {})
}

// ============================================================
// Send an overlay query to the desktop and wait for the reply
// ============================================================

function sendQueryToDesktop(type, payload, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    // Overlay queries go to the first connected desktop in endpoint order
    // (19840/Orca.app preferred — it's the daily driver with the CRM data).
    const ws = openSockets()[0]
    if (!ws) {
      return reject(new Error('Not connected to Orca desktop'))
    }

    const query_id = crypto.randomUUID()
    const timer = setTimeout(() => {
      delete pendingQueries[query_id]
      reject(new Error('Desktop query timed out'))
    }, timeoutMs)

    pendingQueries[query_id] = {
      resolve: (data) => { clearTimeout(timer); resolve(data) },
      reject: (err) => { clearTimeout(timer); reject(err) },
    }

    ws.send(JSON.stringify({ query_id, type, ...payload }))
  })
}

// ============================================================
// Overlay query helpers (all go over WS to the desktop)
// ============================================================

const db = {
  searchContactByName: (name) => sendQueryToDesktop('orca_lookup_contact', { name }),
  searchContactsByDomain: (domain) => sendQueryToDesktop('orca_lookup_domain', { domain }),
  searchContactsByCompany: (company) => sendQueryToDesktop('orca_lookup_company', { company }),
  getContactFacts: (contactId) => sendQueryToDesktop('orca_get_facts', { contactId }),
  getRecentMeetingBriefs: (contactName, limit = 5) => sendQueryToDesktop('orca_get_briefs', { contactName, limit }),
  getRelationshipInsights: (contactId) => sendQueryToDesktop('orca_get_insights', { contactId }),
  quickCapture: (content, metadata) => sendQueryToDesktop('orca_quick_capture', { content, metadata }),
  addContact: (name, company, email, role, linkedinUrl) => sendQueryToDesktop('orca_add_contact', { name, company, email, role, linkedinUrl }),
  addContactFact: (contactId, factKey, factValue, category) => sendQueryToDesktop('orca_add_fact', { contactId, factKey, factValue, category }),
  getPendingDraftCount: () => sendQueryToDesktop('orca_get_pending_drafts', {}).then(r => r?.count ?? 0),
}

// ============================================================
// Command router (from Orca desktop via WebSocket)
// ============================================================

async function handleCommand(request) {
  const { id, command, params } = request

  try {
    switch (command) {
      case 'ping':
        // Read the manifest rather than a literal: the hardcoded string had
        // drifted to 4.1.7 against a 3.x manifest, so a ping could not tell
        // you whether a reload had actually picked up new code.
        return success(id, { status: 'ok', version: chrome.runtime.getManifest().version })

      case 'reload':
        // Restart this extension so it re-reads its files from disk. For an
        // unpacked extension that is how the desktop app pushes an update: it
        // stages the new files, then sends this, and the user does nothing.
        //
        // The acknowledgement is returned FIRST and the reload runs on a short
        // timer, so the reply is on the wire before the service worker dies.
        // Callers should still tolerate no reply arriving at all.
        //
        // Safe to do: connectAll() and both chrome.alarms.create calls sit at
        // the top level of this file, so the socket and the keepalive and
        // draft-badge alarms all come back on their own after the restart.
        setTimeout(() => chrome.runtime.reload(), 250)
        return success(id, { status: 'reloading', version: chrome.runtime.getManifest().version })

      case 'list_tabs':
        return await cmdListTabs(id)

      case 'get_active_tab':
        return await cmdGetActiveTab(id)

      case 'open_url':
        return await cmdOpenUrl(id, params)

      case 'close_tab':
        return await cmdCloseTab(id, params)

      case 'get_page_content':
        return await cmdGetPageContent(id, params)

      case 'extract_elements':
        return await cmdExtractElements(id, params)

      case 'click_element':
        return await cmdClickElement(id, params)

      case 'fill_input':
        return await cmdFillInput(id, params)

      case 'execute_script':
        return await cmdExecuteScript(id, params)

      case 'take_screenshot':
        return await cmdTakeScreenshot(id, params)

      // Ultra Command: read a page's form, set a field or editor, press one
      // element. Eval-free: a fixed function (ultra-page.js) run in the page.
      case 'ultra_page':
        return await cmdUltraPage(id, params)

      case 'linkedin_post_comment':
        return await cmdLinkedInAction(id, 'orca-post-comment', params)

      case 'linkedin_create_post':
        return await cmdLinkedInAction(id, 'orca-create-post', params)

      case 'linkedin_extract_metas':
        return await cmdLinkedinExtractMetas(id, params)

      case 'linkedin_resolve_url':
        return await cmdLinkedinResolveUrl(id, params)

      case 'linkedin_profile_location':
        return await cmdLinkedinProfileLocation(id, params)

      case 'linkedin_probe':
        return await cmdLinkedinProbe(id)

      case 'linkedin_company_id':
        return await cmdLinkedinCompanyId(id, params)

      // LinkedIn messaging (inbox triage) — background-tab, passive,
      // NEVER focuses a tab or window
      case 'linkedin_ensure_messaging_tab':
        return await cmdLinkedInEnsureMessagingTab(id)

      case 'linkedin_read_conversations':
        return await cmdLinkedInMessagingAction(id, 'orca-linkedin-list-conversations', params, 15000)

      case 'linkedin_read_thread':
        return await cmdLinkedInMessagingAction(id, 'orca-linkedin-read-thread', params, 20000)

      case 'linkedin_send_message':
        return await cmdLinkedInMessagingAction(id, 'orca-linkedin-send-dm', params, 25000)

      // WhatsApp Web — routes to the content script on an open web.whatsapp.com
      // tab. They are inert in any build that
      // does not, which is why the extension can stay a single artefact.
      case 'whatsapp_list_chats':
        return await cmdWhatsAppAction(id, 'orca-whatsapp-list-chats', params)

      case 'whatsapp_open_chat':
        return await cmdWhatsAppAction(id, 'orca-whatsapp-open-chat', params)

      case 'whatsapp_send_message':
        return await cmdWhatsAppAction(id, 'orca-whatsapp-send-message', params, 20000)

      case 'whatsapp_read_messages':
        return await cmdWhatsAppAction(id, 'orca-whatsapp-read-messages', params)

      case 'whatsapp_check_unread':
        return await cmdWhatsAppAction(id, 'orca-whatsapp-check-unread', params)

      default:
        return error(id, `Unknown command: ${command}`)
    }
  } catch (err) {
    return error(id, err.message || String(err))
  }
}

// ============================================================
// Tab commands
// ============================================================

async function cmdListTabs(id) {
  const tabs = await chrome.tabs.query({})
  const result = tabs.map(t => ({
    id: t.id,
    url: t.url,
    title: t.title,
    active: t.active,
    windowId: t.windowId,
  }))
  return success(id, result)
}

async function cmdGetActiveTab(id) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab) return error(id, 'No active tab')
  return success(id, {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    windowId: tab.windowId,
  })
}

// Bring a harvest tab's window forward, un-minimised, and make the tab the
// active one. Always the window the tab is already in: this never creates a
// window or touches another profile, so the tab stays in the logged-in Chrome.
//
// WHY. Chrome throttles pages it considers hidden (a background tab, or a
// window that is minimised or covered): timers are batched, and rendering,
// and with it LinkedIn's infinite scroll, stops. The app asks for this only
// overnight (linkedinHarvest.harvestMayFocusChrome), when nobody is using the
// Mac; in the day the tab opens as the active tab but the window stays where
// the owner put it, so the harvest never jumps in front of their work. If the
// screen itself is off or locked, nothing an extension does makes a window
// visible; the page reports its visibility so the app can say so.
async function focusHarvestTab(tabId) {
  try {
    const tab = await chrome.tabs.update(tabId, { active: true })
    const win = await chrome.windows.get(tab.windowId)
    const update = { focused: true }
    if (win.state === 'minimized') update.state = 'normal'
    await chrome.windows.update(tab.windowId, update)
  } catch (e) {
    // Focus is a nicety; the page still loads and is read without it.
  }
}

async function cmdOpenUrl(id, params) {
  const { url, new_tab, background, focus } = params || {}
  if (!url) return error(id, 'url is required')

  if (new_tab === false) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (tab) {
      await chrome.tabs.update(tab.id, { url })
      return success(id, { tabId: tab.id, url })
    }
  }
  // background: true opens without stealing focus (PR listener X reads —
  // same passive pattern as the pinned LinkedIn messaging tab).
  const tab = await chrome.tabs.create({ url, active: background !== true })
  if (focus === true && background !== true) await focusHarvestTab(tab.id)
  return success(id, { tabId: tab.id, url })
}

async function cmdCloseTab(id, params) {
  const { tab_id } = params || {}
  if (!tab_id) return error(id, 'tab_id is required')
  await chrome.tabs.remove(tab_id)
  return success(id, { closed: true })
}

async function cmdTakeScreenshot(id, params) {
  const { tab_id } = params || {}
  let windowId

  if (tab_id) {
    const tab = await chrome.tabs.get(tab_id)
    windowId = tab.windowId
    await chrome.tabs.update(tab_id, { active: true })
    await sleep(300)
  }

  const dataUrl = await chrome.tabs.captureVisibleTab(windowId || undefined, { format: 'png' })
  return success(id, { screenshot: dataUrl })
}

// ============================================================
// Content script commands
// ============================================================

async function getTargetTabId(params) {
  if (params?.tab_id) return params.tab_id
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab) throw new Error('No active tab')
  return tab.id
}

async function sendToContentScript(tabId, action, params, timeoutMs = 15000) {
  // Ensure the content script is actually present. The previous version ran
  // this check but ignored its result, only injecting when executeScript
  // THREW — which never happens on a still-loading page, only on restricted
  // ones. A freshly-created background tab would then be messaged with no
  // listener ("Receiving end does not exist"). content.js is idempotent
  // (window.__orcaBridgeLoaded guard), so re-injecting is a safe no-op.
  let loaded = false
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => !!window.__orcaBridgeLoaded,
    })
    loaded = !!results?.[0]?.result
  } catch {
    loaded = false
  }
  if (!loaded) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })
      await sleep(400)
    } catch (e) {
      throw new Error(`Cannot inject content script: ${e.message}`)
    }
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Content script timeout')), timeoutMs)

    chrome.tabs.sendMessage(tabId, { action, ...params }, (response) => {
      clearTimeout(timer)
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message))
      } else {
        resolve(response)
      }
    })
  })
}

async function cmdGetPageContent(id, params) {
  const tabId = await getTargetTabId(params)
  const result = await sendToContentScript(tabId, 'get_page_content', {
    format: params?.format || 'text',
  })
  return success(id, result)
}

async function cmdExtractElements(id, params) {
  const tabId = await getTargetTabId(params)
  const result = await sendToContentScript(tabId, 'extract_elements', {
    selector: params?.selector,
    attributes: params?.attributes,
    limit: params?.limit,
  })
  return success(id, result)
}

async function cmdClickElement(id, params) {
  const tabId = await getTargetTabId(params)
  const result = await sendToContentScript(tabId, 'click_element', {
    selector: params?.selector,
  })
  return success(id, result)
}

async function cmdFillInput(id, params) {
  const tabId = await getTargetTabId(params)
  const result = await sendToContentScript(tabId, 'fill_input', {
    selector: params?.selector,
    value: params?.value,
    submit: params?.submit,
  })
  return success(id, result)
}

async function cmdLinkedinExtractMetas(id, params) {
  const tabId = await getTargetTabId(params)
  // Overnight the app asks for the tab to be in front while it scrolls, so
  // the page renders and loads more posts (see focusHarvestTab).
  if (params?.focus === true) await focusHarvestTab(tabId)
  // Content script scrolls progressively (up to ~19 s) then reads the DOM.
  // Kept under Orca's 30 s bridge timeout.
  const result = await sendToContentScript(tabId, 'orca-extract-metas', {}, 28000)
  return success(id, result)
}

async function cmdLinkedinResolveUrl(id, params) {
  const tabId = await getTargetTabId(params)
  // The content script now polls for the menu and the toast (up to ~10s
  // combined), so the old 15s budget could expire mid-resolve.
  const result = await sendToContentScript(
    tabId,
    'orca-resolve-url',
    { menuLabel: params?.menuLabel, menuIndex: params?.menuIndex },
    25000
  )
  if (result && result.url) {
    result.url = await expandLinkedInShortlink(result.url)
  }
  return success(id, result)
}

// Where a harvested post's author is based: the app opens their profile (or
// company About page) in a background tab and asks for this, then closes the
// tab. The content script polls for up to ~8 s while the page renders.
async function cmdLinkedinProfileLocation(id, params) {
  const tabId = await getTargetTabId(params)
  const result = await sendToContentScript(tabId, 'orca-profile-location', {}, 15000)
  return success(id, result)
}

// Can Chrome reach LinkedIn, logged in? One GET of the feed with Chrome's own
// cookies (no tab, nothing rendered), so the app can check before it starts a
// harvest rather than discover a dead session half-way. Reports where the
// request landed: a login, authwall or checkpoint URL means not logged in.
async function cmdLinkedinProbe(id) {
  try {
    const res = await fetch('https://www.linkedin.com/feed/', { method: 'GET', redirect: 'follow', credentials: 'include' })
    const finalUrl = (res.url || '').split('?')[0]
    const loggedIn = !/\/(login|uas\/login|authwall|signup|checkpoint)(\/|$)/i.test(finalUrl)
    return success(id, { ok: res.ok, status: res.status, url: finalUrl, loggedIn })
  } catch (e) {
    return success(id, { ok: false, status: 0, error: e.message })
  }
}

// ============================================================
// LinkedIn company page -> organisation id (3.8.0)
// ============================================================
//
// The set-up wizard tags companies in posts, which needs the page's
// urn:li:organization:<id>. The app paces every call (at most 3 LinkedIn
// loads a sitting, 60 s apart) and judges block pages; this side only reads.
//
// Which token to trust (checked on a real company page, 5 Nov 2026):
//   - pages.topCard.<id>, organizationFollowDrawer-<id> and
//     pages.section.StickyTopCard.<id> each carry exactly one id, the page's
//     own, in both the raw server HTML and the rendered page.
//   - urn:li:organization:<id> appears only in the raw payload, and other
//     organisations (affiliated and similar pages) can outnumber the page's
//     own id. It is NEVER used to pick the id.
//   - urn:li:fsd_company:<id> and "companyId" JSON belong to older layouts
//     and are kept as a fallback only.
// These are front-end keys LinkedIn can rename without notice, so the reader
// fails loudly (not_found / ambiguous) rather than guess: a wrong URN would
// tag someone else's Page in public.
//
// Route A (default): one fetch with Chrome's own cookies, no tab, nothing
// rendered. Route B (params.via === 'tab', the app asks only after route A
// found no id, and counts it as a second load): one background tab, never
// focused, read by the content script, always closed. No eval anywhere.

const COMPANY_ID_PRIMARY = [
  ['topCard', /pages\.topCard\.(\d+)/g],
  ['followDrawer', /organizationFollowDrawer-(\d+)/g],
  ['stickyTopCard', /pages\.section\.StickyTopCard\.(\d+)/g],
]
const COMPANY_ID_LEGACY = [
  ['fsdCompany', /urn:li:fsd_company:(\d+)/g],
  ['companyIdJson', /"companyId"\s*:\s*"?(\d+)/g],
]

function distinctMatches(text, re) {
  const out = new Set()
  re.lastIndex = 0
  let m
  while ((m = re.exec(text)) !== null) out.add(m[1])
  return [...out]
}

// Pure: which organisation id a company page's HTML belongs to.
// Returns { id, source } or { error: 'not_found' | 'ambiguous', ids? }.
function parseCompanyIdHtml(html) {
  const text = String(html || '')
  const seen = new Set()
  let source = null
  for (const [name, re] of COMPANY_ID_PRIMARY) {
    const ids = distinctMatches(text, re)
    if (ids.length && !source) source = name
    ids.forEach((v) => seen.add(v))
  }
  if (seen.size === 1) return { id: [...seen][0], source }
  if (seen.size > 1) return { error: 'ambiguous', ids: [...seen].slice(0, 5) }
  // Older layouts: accept a legacy token only when it names one id.
  for (const [name, re] of COMPANY_ID_LEGACY) {
    const ids = distinctMatches(text, re)
    if (ids.length === 1) return { id: ids[0], source: name }
    if (ids.length > 1) return { error: 'ambiguous', ids: ids.slice(0, 5) }
  }
  return { error: 'not_found' }
}

function decodeHtmlEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

// The page's display name from its <title> ("Acme: Home | LinkedIn"), or
// null. The raw HTML is a streamed payload, so the title is the dependable
// place; og:title is absent for a logged-in session.
function companyNameFromTitle(title) {
  let t = decodeHtmlEntities(String(title || '')).replace(/\s+/g, ' ').trim()
  t = t.replace(/^\(\d+\+?\)\s*/, '') // "(3) Acme | LinkedIn": notification count
  t = t.replace(/\s*\|\s*LinkedIn\s*$/i, '')
  t = t.replace(/:\s*(Home|About|Posts|Jobs|People|Life|Events|Videos|Products|Overview)\s*$/i, '')
  t = t.trim()
  if (!t || /^linkedin$/i.test(t)) return null
  return t.substring(0, 200)
}

function htmlTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ''))
  return m ? m[1] : ''
}

// Only LinkedIn company and showcase pages, so the command can never be used
// as a general fetcher with the user's cookies.
function companyPageUrl(raw) {
  try {
    const u = new URL(String(raw || ''))
    if (u.protocol !== 'https:' || !/(^|\.)linkedin\.com$/i.test(u.hostname)) return null
    const m = /^\/(company|showcase)\/([^/?#]+)\/?/i.exec(u.pathname)
    if (!m) return null
    return `https://www.linkedin.com/${m[1].toLowerCase()}/${m[2]}/`
  } catch {
    return null
  }
}

// Where a request landed: a login, checkpoint or non-company page.
function classifyCompanyLanding(finalUrl) {
  const path = (() => {
    try {
      return new URL(finalUrl).pathname
    } catch {
      return ''
    }
  })()
  if (/\/checkpoint(\/|$)/i.test(path)) return 'checkpoint'
  if (/\/(login|uas\/login|authwall|signup)(\/|$)/i.test(path)) return 'not_logged_in'
  if (!/^\/(company|showcase)\//i.test(path)) return 'not_found'
  return null
}

function landingError(landing, page) {
  return landing === 'not_found' ? { error: 'not_found', reason: 'page', page } : { error: landing, page }
}

function companyResult(id, source, name, page) {
  return { urn: `urn:li:organization:${id}`, id, name, source, page }
}

async function cmdLinkedinCompanyId(id, params) {
  const url = companyPageUrl(params?.url)
  if (!url) return success(id, { error: 'not_a_company_url' })
  if (params?.via === 'tab') return success(id, await companyIdViaTab(url))
  return success(id, await companyIdViaFetch(url))
}

async function companyIdViaFetch(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20000)
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow', credentials: 'include', signal: controller.signal })
    const finalUrl = (res.url || url).split('?')[0]
    const page = { url: finalUrl, title: '', status: res.status }
    if (res.status === 429 || res.status === 999) return { error: 'rate_limited', page }
    const landing = classifyCompanyLanding(finalUrl)
    if (landing) return landingError(landing, page)
    if (res.status === 404) return { error: 'not_found', reason: 'page', page }
    const html = await res.text()
    page.title = decodeHtmlEntities(htmlTitle(html)).trim().substring(0, 200)
    if (!res.ok) return { error: 'not_found', reason: 'page', page }
    const parsed = parseCompanyIdHtml(html)
    if (parsed.error) return { error: parsed.error, reason: parsed.error === 'not_found' ? 'no_id' : undefined, page }
    return companyResult(parsed.id, parsed.source, companyNameFromTitle(page.title), page)
  } catch (e) {
    return { error: 'fetch_failed', message: e.message }
  } finally {
    clearTimeout(timer)
  }
}

async function companyIdViaTab(url) {
  let tab = null
  try {
    tab = await chrome.tabs.create({ url, active: false })
    // Up to ~10 s for the page to load; a background tab loads throttled.
    for (let i = 0; i < 40; i++) {
      await sleep(250)
      const t = await chrome.tabs.get(tab.id)
      if (t.status === 'complete' && t.url && !t.url.startsWith('about:')) break
    }
    const settled = await chrome.tabs.get(tab.id)
    const finalUrl = (settled.url || url).split('?')[0]
    const landing = classifyCompanyLanding(finalUrl)
    if (landing) return landingError(landing, { url: finalUrl, title: settled.title || '' })
    const read = (await sendToContentScript(tab.id, 'orca-company-id', {}, 12000)) || {}
    const page = read.page || { url: finalUrl, title: settled.title || '' }
    const ids = Array.isArray(read.ids) ? read.ids : []
    if (ids.length > 1) return { error: 'ambiguous', ids: ids.slice(0, 5), page }
    if (ids.length === 0) return { error: 'not_found', reason: 'no_id', page }
    return companyResult(ids[0], 'topCard', read.name || companyNameFromTitle(page.title), page)
  } catch (e) {
    return { error: 'fetch_failed', message: e.message }
  } finally {
    if (tab && tab.id) {
      try {
        await chrome.tabs.remove(tab.id)
      } catch (e) {
        /* tab already gone */
      }
    }
  }
}

// "Copy link to post" yields an lnkd.in shortlink, which carries no activity
// or share id — and the app derives the URN it comments with by regexing
// `share-NNN` / `activity-NNN` out of the URL. Left unexpanded, every
// harvested post would draft fine and then fail to post. Follow the redirect
// to recover the canonical /posts/...-share-NNN-tok/ form.
async function expandLinkedInShortlink(url) {
  if (!/^https?:\/\/lnkd\.in\//i.test(url)) return url

  // Cheap path: the worker has host permissions, so no CORS. Cookies are
  // included because LinkedIn 403s unauthenticated shortlink fetches.
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow', credentials: 'include' })
    const finalUrl = (res.url || '').split('?')[0]
    if (/linkedin\.com\/(posts|feed)\//i.test(finalUrl)) return finalUrl
  } catch (e) {
    // fall through to the tab route
  }

  // Fallback: resolve it the way a browser would. Background tab, never
  // focused, matching the messaging handlers' etiquette.
  return await expandViaBackgroundTab(url)
}

async function expandViaBackgroundTab(url) {
  let tab = null
  try {
    tab = await chrome.tabs.create({ url, active: false })
    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, 250))
      const t = await chrome.tabs.get(tab.id)
      const settled = (t.url || '').split('?')[0]
      if (t.status === 'complete' && /linkedin\.com\/(posts|feed)\//i.test(settled)) {
        return settled
      }
    }
    const last = await chrome.tabs.get(tab.id)
    return (last.url || url).split('?')[0]
  } catch (e) {
    return url
  } finally {
    if (tab && tab.id) {
      try {
        await chrome.tabs.remove(tab.id)
      } catch (e) {
        /* tab already gone */
      }
    }
  }
}

// ============================================================
// WhatsApp Web (routes to content script on WhatsApp tab)
// ============================================================

async function cmdWhatsAppAction(id, action, params, timeoutMs = 15000) {
  let tabId
  if (params?.tab_id) {
    tabId = params.tab_id
  } else {
    const tabs = await chrome.tabs.query({ url: '*://web.whatsapp.com/*' })
    if (tabs.length > 0) {
      tabId = tabs[0].id
    } else {
      return error(id, 'No WhatsApp Web tab found. Open web.whatsapp.com in Chrome.')
    }
  }

  const result = await sendToContentScript(tabId, action, params || {}, timeoutMs)
  return success(id, result)
}

async function cmdExecuteScript(id, params) {
  const tabId = await getTargetTabId(params)
  const { javascript } = params || {}
  if (!javascript) return error(id, 'javascript is required')

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: (code) => {
        try {
          return { success: true, result: String(eval(code)) }
        } catch (e) {
          return { success: false, error: e.message }
        }
      },
      args: [javascript],
    })

    const result = results?.[0]?.result
    if (result && !result.success) {
      return error(id, result.error)
    }
    return success(id, { result: result?.result ?? null })
  } catch (e) {
    return error(id, e.message)
  }
}

// ============================================================
// Ultra Command (ultra-page.js)
// ============================================================

// Runs the one fixed page function in the tab's own world, so it can reach
// the page's editors through their own objects. The tab is always named:
// this never falls back to whichever tab happens to be active.
async function cmdUltraPage(id, params) {
  const { tab_id, op, args } = params || {}
  if (!Number.isInteger(tab_id)) return error(id, 'tab_id is required')
  if (typeof orcaUltraPage !== 'function') return error(id, 'ultra-page.js is not loaded')
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab_id },
      world: 'MAIN',
      func: orcaUltraPage,
      args: [String(op || ''), args || {}],
    })
    const result = results?.[0]?.result
    if (!result) return error(id, 'The page gave no answer')
    return success(id, result)
  } catch (e) {
    return error(id, e.message || String(e))
  }
}

// ============================================================
// LinkedIn-specific (backwards compat)
// ============================================================

async function cmdLinkedInAction(id, action, params) {
  let tabId
  if (params?.tab_id) {
    tabId = params.tab_id
  } else {
    const tabs = await chrome.tabs.query({ url: '*://*.linkedin.com/*' })
    if (tabs.length > 0) {
      tabId = tabs[0].id
      await chrome.tabs.update(tabId, { active: true })
    } else {
      return error(id, 'No LinkedIn tab found')
    }
  }

  const contentParams = { ...params }
  if (params?.imageBase64) {
    contentParams.imageBase64 = params.imageBase64
  }

  const result = await sendToContentScript(tabId, action, contentParams, 25000)
  return success(id, result)
}

// ============================================================
// LinkedIn messaging (inbox triage). Unlike cmdLinkedInAction above,
// these NEVER call tabs.update({active:true}) — the user's desktop must not
// move while the inbox is read or replied to in the background.
// ============================================================

const LI_MESSAGING_URL = 'https://www.linkedin.com/messaging/'

// A background/pinned tab loads lazily and throttled, so wait for it to reach
// document 'complete' on a LinkedIn URL before anyone talks to its content
// script. Returns true once ready, false on timeout.
async function waitForTabReady(tabId, timeoutMs = 25000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    let tab
    try {
      tab = await chrome.tabs.get(tabId)
    } catch {
      return false // tab closed
    }
    // A frozen/discarded background tab needs a nudge to reload.
    if (tab.discarded) {
      try { await chrome.tabs.reload(tabId) } catch { /* ignore */ }
    }
    if (tab.status === 'complete' && /linkedin\.com/.test(tab.url || '')) {
      return true
    }
    await sleep(500)
  }
  return false
}

async function cmdLinkedInEnsureMessagingTab(id) {
  const existing = await chrome.tabs.query({ url: '*://*.linkedin.com/messaging*' })
  if (existing.length > 0) {
    const ready = await waitForTabReady(existing[0].id)
    return success(id, { tab_id: existing[0].id, created: false, ready })
  }
  // Created unfocused and pinned — parks quietly at the far left of the tab
  // strip and never takes over the screen.
  const tab = await chrome.tabs.create({ url: LI_MESSAGING_URL, active: false, pinned: true })
  const ready = await waitForTabReady(tab.id)
  return success(id, { tab_id: tab.id, created: true, ready })
}

async function cmdLinkedInMessagingAction(id, action, params, timeoutMs = 15000) {
  let tabId
  if (params?.tab_id) {
    tabId = params.tab_id
  } else {
    const messagingTabs = await chrome.tabs.query({ url: '*://*.linkedin.com/messaging*' })
    const tab = messagingTabs[0] || (await chrome.tabs.query({ url: '*://*.linkedin.com/*' }))[0]
    if (!tab) {
      return error(id, 'No LinkedIn tab found. Call linkedin_ensure_messaging_tab first.')
    }
    tabId = tab.id
  }

  const result = await sendToContentScript(tabId, action, params || {}, timeoutMs)
  return success(id, result)
}

// ============================================================
// v3/v4: Overlay query handler (now routes over WS to desktop)
// ============================================================

async function handleOverlayMessage(msg) {
  try {
    switch (msg.type) {
      case 'orca_lookup_contact':
        return await db.searchContactByName(msg.name)

      case 'orca_lookup_domain':
        return await db.searchContactsByDomain(msg.domain)

      case 'orca_lookup_company':
        return await db.searchContactsByCompany(msg.company)

      case 'orca_get_facts':
        return await db.getContactFacts(msg.contactId)

      case 'orca_get_briefs':
        return await db.getRecentMeetingBriefs(msg.contactName, msg.limit)

      case 'orca_get_insights':
        return await db.getRelationshipInsights(msg.contactId)

      case 'orca_quick_capture':
        return await db.quickCapture(msg.content, msg.metadata)

      case 'orca_add_contact':
        return await db.addContact(msg.name, msg.company, msg.email, msg.role, msg.linkedinUrl)

      case 'orca_add_fact':
        return await db.addContactFact(msg.contactId, msg.factKey, msg.factValue, msg.category)

      default:
        return { error: `Unknown overlay message: ${msg.type}` }
    }
  } catch (err) {
    console.error('[Orca Bridge] Overlay query error:', err)
    return { error: err.message }
  }
}

// ============================================================
// Badge management
// ============================================================

async function updateBadge(state, tabId) {
  const target = tabId ? { tabId } : {}

  switch (state) {
    case 'known':
      await chrome.action.setBadgeBackgroundColor({ color: '#4ade80', ...target })
      await chrome.action.setBadgeText({ text: ' ', ...target })
      break
    case 'new':
      await chrome.action.setBadgeBackgroundColor({ color: '#fb923c', ...target })
      await chrome.action.setBadgeText({ text: ' ', ...target })
      break
    default:
      await chrome.action.setBadgeText({ text: '', ...target })
  }
}

async function checkDraftBadge() {
  try {
    const count = await db.getPendingDraftCount()
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({ color: '#fb923c' })
      await chrome.action.setBadgeText({ text: String(count) })
    }
  } catch {
    // Desktop unreachable, ignore
  }
}

// ============================================================
// Helpers
// ============================================================

function success(id, data) {
  return { id, success: true, data: data ?? {} }
}

function error(id, message) {
  return { id, success: false, data: {}, error: message }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

// ============================================================
// Extension lifecycle
// ============================================================

chrome.runtime.onInstalled.addListener(() => {
  console.log('[Orca Bridge] Extension installed (v4.1.1, dual-desktop)')
  connectAll()
})

chrome.runtime.onStartup.addListener(() => {
  console.log('[Orca Bridge] Chrome started')
  connectAll()
})

connectAll()

chrome.alarms.create('orca-keepalive', { periodInMinutes: 0.4 })
chrome.alarms.create('orca-draft-badge', { periodInMinutes: 5 })

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'orca-keepalive') {
    for (const ws of openSockets()) {
      ws.send(JSON.stringify({ type: 'keepalive' }))
    }
    panelHook('onTick')
  }
  if (alarm.name === 'orca-draft-badge') {
    checkDraftBadge()
  }
  if (alarm.name.startsWith('orca-reconnect@')) {
    const url = alarm.name.slice('orca-reconnect@'.length)
    const sock = sockets.get(url)
    if (sock) sock.reconnectPending = false
    connect(url)
  }
})

checkDraftBadge()

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // The side panel's own messages first; it takes only its own.
  if (panelHook('onMessage', msg, sender, sendResponse)) return true

  if (msg.type === 'get_status') {
    const connected = anyConnected()
    sendResponse({
      connected,
      state: connected ? 'connected' : 'disconnected',
      reconnectAttempts: Math.max(...[...sockets.values()].map((s) => s.reconnectAttempts)),
    })
    return true
  }

  if (msg.type === 'reconnect') {
    disconnectAll()
    connectAll()
    sendResponse({ ok: true })
    return true
  }

  if (msg.type === 'orca_update_badge') {
    updateBadge(msg.state, sender.tab?.id).then(() => sendResponse({ ok: true }))
    return true
  }

  if (msg.type?.startsWith('orca_')) {
    handleOverlayMessage(msg).then(sendResponse)
    return true
  }
})

chrome.commands.onCommand.addListener((command, tab) => {
  if (panelHook('onCommand', command, tab)) return
  if (command === 'quick-capture') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0]) {
        chrome.tabs.sendMessage(tabs[0].id, { action: 'orca_show_capture' })
      }
    })
  }
})
