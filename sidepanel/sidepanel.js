/**
 * Orca side panel.
 *
 * Two halves. "This page" is the owner's own data about the page in view:
 * who on it they already know, the company, and what the Brain holds. It
 * runs as they browse and sends nothing to a model: the page is read here
 * and compared, on this machine, with the owner's contacts by the Orca app.
 *
 * "Ultra" is Ultra Command by typing. A page only goes to Claude when the
 * owner asks something or presses Deeper look. Anything that would leave
 * (an email, a comment) comes back as a card with every word on it; Go
 * counts only after the card has been in view here for a moment, and the
 * Orca app, not this page, decides whether it has.
 *
 * Everything is built with textContent: nothing from a page or from the app
 * is ever written as HTML.
 */

/* global chrome */

(function () {
  'use strict'

  const $ = (id) => document.getElementById(id)
  const MIN_SEEN_MS = 1500
  const HERE_EVERY_MS = 8000
  const PHASE_WORD = { off: '', listening: '', thinking: 'Thinking', speaking: 'Answering', confirming: 'Waiting for you', acting: 'Working' }

  let on = false
  let connected = false
  let myWindowId = null
  let windowFocused = true
  let tab = null
  let page = null
  let pageSeq = 0
  let pickedText = ''
  let snap = null
  /** The card being timed: its id, how long it has been in view, and when that was last told to the app. */
  let seen = { id: '', ms: 0, told: 0, ok: false }
  let lastTick = Date.now()

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------

  function el(tag, cls, text) {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined && text !== null) n.textContent = String(text)
    return n
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild)
  }

  function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean)
    return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase()
  }

  function ago(iso) {
    const t = Date.parse(iso || '')
    if (!Number.isFinite(t)) return ''
    const days = Math.round((Date.now() - t) / 86400000)
    if (days < 0) return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
    if (days === 0) return 'today'
    if (days === 1) return 'yesterday'
    if (days < 14) return `${days} days ago`
    if (days < 70) return `${Math.round(days / 7)} weeks ago`
    if (days < 365) return `${Math.round(days / 30)} months ago`
    return new Date(t).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })
  }

  function day(iso) {
    const t = Date.parse(iso || '')
    if (!Number.isFinite(t)) return ''
    return new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
  }

  /** Ask the Orca app something, through the background worker. */
  function ask(q, payload, timeout) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'orca_panel_query', q, payload: payload || {}, timeout: timeout || 10000 }, (res) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message))
        if (!res || !res.ok) return reject(new Error((res && res.error) || 'No answer from Orca'))
        resolve(res.data)
      })
    })
  }

  function plainError(err) {
    const m = String((err && err.message) || err || '')
    if (/timed out|Not connected|No answer/i.test(m)) return 'Orca did not answer. Check Orca is open on this Mac.'
    if (/Not available/i.test(m)) return 'This panel is switched off.'
    return m || 'Something went wrong.'
  }

  // ---------------------------------------------------------------------
  // Status: is the panel on, is Orca there
  // ---------------------------------------------------------------------

  function showStatus() {
    $('dot').className = connected ? 'dot on' : 'dot'
    const notice = $('notice')
    if (!connected) {
      notice.hidden = false
      notice.textContent = 'Orca is not running on this Mac. Open Orca and this panel carries on.'
    } else if (!on) {
      notice.hidden = false
      notice.textContent = 'This panel needs Ultra Command switched on in Orca.'
    } else {
      notice.hidden = true
    }
    $('main').hidden = !on || !connected
    document.querySelector('.ask').hidden = !on || !connected
  }

  /** Wear the app's look: the console theme when the app is in it, otherwise the plain one. */
  function setTheme(theme) {
    if (theme === 'orcars') document.documentElement.dataset.theme = 'orcars'
    else if (theme) delete document.documentElement.dataset.theme
  }

  function setStatus(s) {
    setTheme(s && s.theme)
    const was = on && connected
    on = !!(s && s.on)
    connected = !!(s && s.connected)
    showStatus()
    if (on && connected && !was) {
      refreshPage()
      here()
    }
  }

  let port = null
  function connectPort() {
    try {
      port = chrome.runtime.connect({ name: 'orca-panel' })
    } catch (_) {
      setTimeout(connectPort, 2000)
      return
    }
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg.event !== 'string') return
      if (msg.event === 'panel_status') setStatus(msg.data)
      else if (msg.event === 'ultra_state') renderUltra(msg.data)
      else if (msg.event === 'panel_pending') takePending(msg.data)
    })
    // The worker sleeps and the port goes with it: join again.
    port.onDisconnect.addListener(() => { port = null; setTimeout(connectPort, 500) })
  }

  // ---------------------------------------------------------------------
  // This page
  // ---------------------------------------------------------------------

  function activeTab() {
    return new Promise((resolve) => {
      const q = myWindowId !== null ? { active: true, windowId: myWindowId } : { active: true, currentWindow: true }
      chrome.tabs.query(q, (tabs) => resolve((tabs && tabs[0]) || null))
    })
  }

  function readPage(tabId) {
    const send = () => new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(tabId, { action: 'orca_page_people' }, (res) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message))
        resolve(res || null)
      })
    })
    // A tab that was open before the extension loaded has no content script yet.
    return send().catch(() => chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }).then(send))
  }

  function pageState(text) {
    const s = $('pageState')
    s.hidden = !text
    s.textContent = text || ''
  }

  function clearPage() {
    for (const id of ['primary', 'people', 'company', 'brain']) clear($(id))
    $('pageSaid').hidden = true
  }

  let pageTimer = null
  function refreshPage() {
    clearTimeout(pageTimer)
    pageTimer = setTimeout(doRefreshPage, 350)
  }

  async function doRefreshPage() {
    if (!on || !connected || document.visibilityState !== 'visible') return
    const seq = ++pageSeq
    const fresh = () => seq === pageSeq
    tab = await activeTab()
    if (!fresh()) return
    page = null
    $('where').textContent = tab ? (tab.title || tab.url || '') : ''
    renderChips()
    clearPage()
    const readable = tab && /^https?:/i.test(tab.url || '')
    $('pageActions').hidden = !readable
    if (!readable) return pageState('There is nothing to read on this page.')
    pageState('Looking…')
    try {
      const allowed = await ask('orca_panel_allowed', { url: tab.url })
      if (!fresh()) return
      if (!allowed || !allowed.allowed) {
        $('pageActions').hidden = true
        return pageState('Orca keeps out of this page.')
      }
      const got = await readPage(tab.id)
      if (!fresh()) return
      if (!got) return pageState('This page could not be read.')
      if (got.isPrivate) {
        $('pageActions').hidden = true
        return pageState('This looks like a sign-in page, so Orca has not read it.')
      }
      page = got
      renderChips()
      const match = await ask('orca_panel_match', {
        page: { url: got.url, title: got.title, primary: got.primary, names: got.names, emails: got.emails, linkedin: got.linkedin, text: got.text },
      }, 15000)
      if (!fresh()) return
      if (match.blocked) {
        $('pageActions').hidden = true
        return pageState('Orca keeps out of this page.')
      }
      renderMatch(match)
      loadBrain(match, fresh)
    } catch (err) {
      if (fresh()) pageState(plainError(err))
    }
  }

  function personRow(p, open) {
    const wrap = el('div', 'cardlet')
    const row = el('button', 'person')
    row.type = 'button'
    row.appendChild(el('span', 'avatar', initials(p.name)))
    const who = el('span', 'who')
    who.appendChild(el('div', 'name', p.name + (p.starred ? ' ★' : '')))
    who.appendChild(el('div', 'meta', [p.role, p.company].filter(Boolean).join(', ') || p.email || ''))
    row.appendChild(who)
    row.appendChild(el('span', 'when', p.lastInteraction ? ago(p.lastInteraction) : ''))
    wrap.appendChild(row)
    const detail = el('div', 'detail')
    detail.hidden = true
    wrap.appendChild(detail)
    let loaded = false
    const toggle = async () => {
      detail.hidden = !detail.hidden
      if (detail.hidden || loaded) return
      loaded = true
      detail.textContent = 'Looking…'
      try {
        renderPersonDetail(detail, await ask('orca_panel_person', { contactId: p.contactId, email: p.email || undefined, name: p.name }, 25000))
      } catch (err) {
        loaded = false
        detail.textContent = plainError(err)
      }
    }
    row.addEventListener('click', toggle)
    if (open) toggle()
    return wrap
  }

  function section(parent, title, items, render) {
    if (!items || items.length === 0) return
    parent.appendChild(el('h4', '', title))
    const ul = el('ul')
    for (const item of items) ul.appendChild(render(item))
    parent.appendChild(ul)
  }

  function renderPersonDetail(node, c) {
    clear(node)
    let any = false
    const sec = (title, items, render) => { if (items && items.length) { any = true; section(node, title, items, render) } }
    if (c.lastContact && c.lastContact.at) {
      any = true
      const kind = { inbound: 'they wrote', outbound: 'you wrote', meeting: 'you met', note: '' }[c.lastContact.kind] || ''
      node.appendChild(el('div', 'muted', `Last contact ${ago(c.lastContact.at)}${kind ? ` (${kind})` : ''}`))
    }
    sec('Waiting', c.waiting, (w) => {
      const li = el('li', '', w.subject)
      li.appendChild(el('span', 'tag', `${w.on === 'you' ? 'on you' : 'on them'}, ${ago(w.since)}`))
      return li
    })
    sec('Promises', c.commitments, (m) => {
      const li = el('li', m.overdue ? 'overdue' : '', m.description)
      li.appendChild(el('span', 'tag', `${m.direction === 'owed_by_me' ? 'you owe' : 'they owe'}${m.dueDate ? `, due ${day(m.dueDate)}` : ''}`))
      return li
    })
    sec('Meetings', c.meetings, (m) => {
      const li = el('li', '', m.title)
      li.appendChild(el('span', 'tag', `${m.upcoming ? 'coming' : 'was'} ${day(m.start)}`))
      return li
    })
    sec('Known', c.facts, (f) => el('li', '', `${f.label}: ${f.value}`))
    sec('In the Brain', c.notes, noteItem)
    if (c.failed && c.failed.length) node.appendChild(el('div', 'muted', `Could not read: ${c.failed.join(', ')}.`))
    if (!any) node.appendChild(el('div', 'muted', 'Nothing on record yet.'))
  }

  function noteItem(n) {
    const li = el('li')
    li.appendChild(el('strong', '', n.title))
    if (n.occurredAt) li.appendChild(el('span', 'tag', ago(n.occurredAt)))
    if (n.snippet) li.appendChild(el('div', 'muted', n.snippet))
    return li
  }

  function renderMatch(match) {
    clearPage()
    const people = match.people || []
    const primary = $('primary')
    const main = people.find((p) => p.why === 'profile')
    if (main) {
      primary.appendChild(personRow(main, true))
    } else if (page && page.primary && page.primary.kind === 'person') {
      const c = el('div', 'cardlet')
      c.appendChild(el('h3', '', page.primary.name))
      c.appendChild(el('div', 'sub', 'Not in your contacts.'))
      const acts = el('div', 'row-actions')
      const add = el('button', 'btn small', 'Add to contacts')
      add.type = 'button'
      add.addEventListener('click', async () => {
        add.disabled = true
        try {
          await ask('orca_add_contact', { name: page.primary.name, company: null, email: null, role: null, linkedinUrl: page.primary.linkedinUrl || null })
          refreshPage()
        } catch (err) {
          add.disabled = false
          c.appendChild(el('div', 'error', plainError(err)))
        }
      })
      acts.appendChild(add)
      c.appendChild(acts)
      primary.appendChild(c)
    }

    const others = people.filter((p) => p !== main)
    const list = $('people')
    if (others.length > 0) {
      list.appendChild(el('h2', '', main ? 'Also on this page' : 'People you know on this page'))
      for (const p of others) list.appendChild(personRow(p, false))
    }

    const co = match.company
    const box = $('company')
    if (co) {
      const c = el('div', 'cardlet')
      c.appendChild(el('h3', '', co.name || co.domain || 'This company'))
      c.appendChild(el('div', 'sub', co.people.length === 0 ? 'Nobody you know here yet.' : `You know ${co.people.length} ${co.people.length === 1 ? 'person' : 'people'} here.`))
      for (const p of co.people) c.appendChild(personRow(p, false))
      if (co.name) {
        const acts = el('div', 'row-actions')
        const news = el('button', 'btn small', 'News and filings')
        news.type = 'button'
        const out = el('div', 'detail')
        out.hidden = true
        news.addEventListener('click', async () => {
          news.disabled = true
          out.hidden = false
          out.textContent = 'Looking…'
          try {
            const r = await ask('orca_panel_company', { company: co.name, domain: co.domain || undefined }, 25000)
            clear(out)
            section(out, 'Headlines', r.headlines, (h) => {
              const li = el('li')
              if (h.url && /^https?:/i.test(h.url)) {
                const a = el('a', '', h.title)
                a.href = h.url
                a.target = '_blank'
                a.rel = 'noreferrer'
                li.appendChild(a)
              } else li.appendChild(el('span', '', h.title))
              li.appendChild(el('span', 'tag', [h.source, h.date ? ago(h.date) : ''].filter(Boolean).join(', ')))
              return li
            })
            section(out, 'Companies House', r.changes, (ch) => {
              const li = el('li', '', ch.text)
              if (ch.date) li.appendChild(el('span', 'tag', day(ch.date)))
              return li
            })
            if (!r.headlines.length && !r.changes.length) out.textContent = 'Nothing new found.'
          } catch (err) {
            news.disabled = false
            out.textContent = plainError(err)
          }
        })
        acts.appendChild(news)
        c.appendChild(acts)
        c.appendChild(out)
      }
      box.appendChild(c)
    }

    pageState(!main && others.length === 0 && !co && !(page && page.primary) ? 'Nobody you know is named on this page.' : '')
  }

  async function loadBrain(match, fresh) {
    const main = (match.people || []).find((p) => p.why === 'profile')
    // A person's own notes are on their card; the strip is for the company, or the subject of an article.
    if (main) return
    let query = ''
    if (page && page.primary) query = page.primary.name
    else if (match.company && match.company.name) query = match.company.name
    else if (page && page.kind === 'article') query = String(page.title || '').split(/\s[|–—-]\s/)[0].trim()
    if (query.length < 4) return
    try {
      const notes = await ask('orca_panel_notes', { query }, 15000)
      if (!fresh() || !notes || notes.length === 0) return
      const box = $('brain')
      clear(box)
      const c = el('div', 'cardlet')
      c.appendChild(el('h3', '', 'In your Brain'))
      c.appendChild(el('div', 'sub', `Notes that match "${query.slice(0, 60)}"`))
      const d = el('div', 'detail')
      const ul = el('ul')
      for (const n of notes) ul.appendChild(noteItem(n))
      d.appendChild(ul)
      c.appendChild(d)
      box.appendChild(c)
    } catch (_) { /* the strip is a nicety: say nothing */ }
  }

  function said(text) {
    const s = $('pageSaid')
    s.hidden = false
    s.textContent = text
  }

  function selectionOf(tabId) {
    return chrome.scripting.executeScript({ target: { tabId }, func: () => String(window.getSelection ? window.getSelection() : '').trim().slice(0, 4000) })
      .then((r) => String((r && r[0] && r[0].result) || ''))
      .catch(() => '')
  }

  async function saveToBrain() {
    if (!tab || !page) return
    const btn = $('saveBtn')
    btn.disabled = true
    try {
      const picked = await selectionOf(tab.id)
      await ask('orca_panel_capture', { url: page.url, title: page.title, text: picked || page.text, note: $('box').value.trim() || undefined }, 20000)
      said(picked ? 'Saved the selection to the Brain.' : 'Saved the page to the Brain.')
    } catch (err) {
      said(plainError(err))
    } finally {
      btn.disabled = false
    }
  }

  async function addTask() {
    if (!tab) return
    const btn = $('taskBtn')
    btn.disabled = true
    const typed = $('box').value.trim()
    const title = typed || `Look at: ${String(tab.title || tab.url).slice(0, 150)}`
    try {
      await ask('orca_panel_task', { title, url: tab.url })
      if (typed) $('box').value = ''
      said(`Task added: ${title}`)
    } catch (err) {
      said(plainError(err))
    } finally {
      btn.disabled = false
    }
  }

  // ---------------------------------------------------------------------
  // Ultra
  // ---------------------------------------------------------------------

  const DEEPER = 'Have a deeper look at the page I am on. Read it, then tell me briefly: what it is, the people and organisations on it that matter to me and what I already have with them (check my contacts, mail and notes), and what I might do about it. Do not draft or send anything unless I ask.'

  const CHIPS = {
    linkedin_profile: [
      ['Brief me on them', 'Brief me on the person whose LinkedIn profile I am on: what I have with them (mail, meetings, notes, promises) and anything on the profile worth knowing before I speak to them.'],
      ['Write a message', 'Write me a short message I could send to the person whose LinkedIn profile I am on, in my voice. Just show me the words.'],
    ],
    linkedin_post: [
      ['Draft a comment', 'Draft a comment from me on the LinkedIn post I am on, by my comment rules, and put it up as a card for me to approve.'],
      ['What is this saying', 'Tell me in two or three lines what the LinkedIn post I am on is arguing, and who wrote it.'],
    ],
    linkedin_company: [
      ['Who do I know here', 'Who do I know at the company whose LinkedIn page I am on, and what is live with them: open threads, promises, meetings?'],
    ],
    article: [
      ['Summarise and file', 'Summarise the page I am on in a few lines and save that to my notes with its address.'],
      ['Draft a post from this', 'Draft a LinkedIn post from me reacting to the page I am on, in my voice. Just show me the words.'],
    ],
    page: [
      ['Who do I know here', 'Who do I know connected with the site I am on, and what is live with them: open threads, promises, meetings?'],
      ['Summarise this page', 'Summarise the page I am on in a few lines.'],
    ],
  }

  function renderChips() {
    const box = $('chips')
    clear(box)
    if (!tab || !/^https?:/i.test(tab.url || '')) return
    const kind = (page && page.kind) || 'page'
    for (const [label, text] of (CHIPS[kind] || CHIPS.page)) {
      const b = el('button', 'chip', label)
      b.type = 'button'
      b.addEventListener('click', () => say(text))
      box.appendChild(b)
    }
  }

  function takePending(p) {
    if (!p || !p.selection) return
    pickedText = String(p.selection)
    const box = $('picked')
    clear(box)
    box.hidden = false
    box.appendChild(el('span', '', `About: "${pickedText}"`))
    const x = el('button', '', 'Clear')
    x.type = 'button'
    x.addEventListener('click', () => { pickedText = ''; box.hidden = true })
    box.appendChild(x)
    $('box').focus()
  }

  async function say(text) {
    const words = String(text || '').trim()
    if (!words || !on || !connected) return
    $('ultraError').hidden = true
    if (!tab) tab = await activeTab()
    let selection = pickedText
    if (!selection && tab && /^https?:/i.test(tab.url || '')) selection = await selectionOf(tab.id)
    pickedText = ''
    $('picked').hidden = true
    try {
      const r = await ask('orca_ultra_say', {
        text: words,
        page: tab ? { url: tab.url, title: tab.title, tabId: tab.id, selection } : null,
      }, 25000)
      if (!r || !r.ok) throw new Error('Ultra Command did not start. Open Orca and try again.')
      here()
    } catch (err) {
      const e = $('ultraError')
      e.hidden = false
      e.textContent = plainError(err)
    }
  }

  function decide(id, answer) {
    return ask('orca_ultra_decide', { cardId: id, answer }).then((r) => {
      if (r && !r.ok && r.line) {
        const e = $('ultraError')
        e.hidden = false
        e.textContent = r.line
      }
    }).catch((err) => {
      const e = $('ultraError')
      e.hidden = false
      e.textContent = plainError(err)
    })
  }

  let lineKey = ''
  function renderUltra(s) {
    if (!s) return
    snap = s
    setTheme(s.theme)
    $('phase').textContent = PHASE_WORD[s.phase] || ''
    $('stopBtn').hidden = !(s.phase === 'thinking' || s.phase === 'speaking' || s.phase === 'acting')

    const lines = $('lines')
    const key = (s.lines || []).map((l) => `${l.id}:${l.text.length}:${l.partial ? 1 : 0}`).join('|')
    if (key !== lineKey) {
      lineKey = key
      const main = $('main')
      const atEnd = main.scrollHeight - main.scrollTop - main.clientHeight < 80
      clear(lines)
      for (const l of s.lines || []) lines.appendChild(el('div', `line ${l.who}${l.partial ? ' partial' : ''}`, l.text))
      if (atEnd) main.scrollTop = main.scrollHeight
    }

    const act = $('activity')
    const running = (s.activity || []).filter((a) => a.state !== 'done').slice(-3)
    act.hidden = running.length === 0 || s.phase === 'off'
    clear(act)
    for (const a of running) act.appendChild(el('div', a.state === 'failed' ? 'failed' : '', a.label + (a.detail ? `: ${a.detail}` : '')))

    const e = $('ultraError')
    if (s.error) { e.hidden = false; e.textContent = s.error }

    renderCard(s.card, s.hold)
  }

  let cardKey = ''
  function renderCard(card, hold) {
    const box = $('card')
    if (!card || card.state === 'cancelled') {
      cardKey = ''
      clear(box)
      seen = { id: '', ms: 0, told: 0, ok: false }
      return
    }
    if (seen.id !== card.id) seen = { id: card.id, ms: 0, told: 0, ok: false }
    const holding = !!(hold && hold.id === card.id)
    const key = JSON.stringify([card.id, card.state, card.summary, card.rows, card.blocks, card.go, card.progress, card.error, holding])
    if (key !== cardKey) {
      cardKey = key
      clear(box)
      const c = el('div', 'confirm')
      c.id = 'confirmCard'
      c.dataset.state = card.state
      c.dataset.kind = card.heading.startsWith('Press') ? 'commit' : 'other'
      c.appendChild(el('div', 'kind', card.heading))
      c.appendChild(el('div', 'sum', card.summary))
      if (card.sub) c.appendChild(el('div', 'csub', card.sub))
      if (card.rows.length > 0) {
        const dl = el('dl')
        for (const r of card.rows) { dl.appendChild(el('dt', '', r.label)); dl.appendChild(el('dd', '', r.value)) }
        c.appendChild(dl)
      }
      for (const b of card.blocks) {
        if (b.label) c.appendChild(el('div', 'wlabel', b.label))
        c.appendChild(el('div', 'words', b.text))
      }
      if (card.state === 'waiting') {
        const acts = el('div', 'acts')
        if (holding) {
          const count = el('span', 'hint')
          count.id = 'holdCount'
          const undo = el('button', 'btn strong', 'Undo')
          undo.type = 'button'
          undo.addEventListener('click', () => decide(card.id, 'undo'))
          const now = el('button', 'btn', card.heading.startsWith('LinkedIn') ? 'Post now' : 'Send now')
          now.type = 'button'
          now.addEventListener('click', () => decide(card.id, 'now'))
          acts.appendChild(undo); acts.appendChild(now); acts.appendChild(count)
        } else {
          const go = el('button', 'btn strong', card.go)
          go.type = 'button'
          go.id = 'goBtn'
          go.addEventListener('click', () => decide(card.id, 'go'))
          const leave = el('button', 'btn', 'Leave it')
          leave.type = 'button'
          leave.addEventListener('click', () => decide(card.id, 'leave'))
          const hint = el('span', 'hint')
          hint.id = 'goHint'
          acts.appendChild(go); acts.appendChild(leave); acts.appendChild(hint)
        }
        c.appendChild(acts)
      } else if (card.state === 'running') {
        c.appendChild(el('div', 'state', card.progress ? `${card.running} (${card.progress.done} of ${card.progress.total})` : card.running))
      } else if (card.state === 'done') {
        c.appendChild(el('div', 'state done', card.done))
      } else if (card.state === 'failed') {
        c.appendChild(el('div', 'state failed', card.error || 'That did not work. Nothing was sent.'))
      }
      box.appendChild(c)
      $('main').scrollTop = $('main').scrollHeight
    }
    paintGo(card, hold)
  }

  function paintGo(card, hold) {
    const go = $('goBtn')
    if (go) {
      const ready = !card.needsLook || seen.ms >= MIN_SEEN_MS
      go.disabled = !ready
      const hint = $('goHint')
      if (hint) hint.textContent = ready ? '' : 'Read it first.'
    }
    const count = $('holdCount')
    if (count && hold) {
      count.textContent = hold.endsAt ? `Going in ${Math.max(0, Math.ceil((hold.endsAt - Date.now()) / 1000))}s` : 'About to go'
    }
  }

  /** Is the card in front of the owner right now: this panel showing, its browser window in front, the card on screen. */
  function cardInView() {
    const c = $('confirmCard')
    if (!c || document.visibilityState !== 'visible') return false
    if (!(windowFocused || document.hasFocus())) return false
    const r = c.getBoundingClientRect()
    const m = $('main').getBoundingClientRect()
    return Math.min(r.bottom, m.bottom) - Math.max(r.top, m.top) >= Math.min(60, r.height)
  }

  function tick() {
    const now = Date.now()
    const dt = Math.min(now - lastTick, 1000)
    lastTick = now
    const card = snap && snap.card
    if (!card || card.state !== 'waiting' || card.id !== seen.id) return
    if (cardInView()) {
      seen.ms += dt
      if (now - seen.told >= 500) {
        seen.told = now
        ask('orca_ultra_seen', { cardId: card.id, ms: Math.round(seen.ms) }).then((r) => { seen.ok = !!(r && r.seen) }).catch(() => {})
      }
    }
    paintGo(card, snap.hold)
  }

  function here() {
    if (!on || !connected || document.visibilityState !== 'visible') return
    ask('orca_ultra_here', {}).then(renderUltra).catch(() => {})
  }

  // ---------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------

  function sendBox() {
    const box = $('box')
    const text = box.value.trim()
    if (!text) return
    box.value = ''
    box.style.height = ''
    say(text)
  }

  function start() {
    $('saveBtn').addEventListener('click', saveToBrain)
    $('taskBtn').addEventListener('click', addTask)
    $('deepBtn').addEventListener('click', () => say(DEEPER))
    $('sendBtn').addEventListener('click', sendBox)
    $('stopBtn').addEventListener('click', () => ask('orca_ultra_stop', {}).catch(() => {}))
    const box = $('box')
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendBox() }
    })
    box.addEventListener('input', () => { box.style.height = ''; box.style.height = `${Math.min(box.scrollHeight, 120)}px` })

    chrome.windows.getCurrent((w) => {
      if (w) { myWindowId = w.id; windowFocused = w.focused !== false }
      chrome.runtime.sendMessage({ type: 'orca_panel_status' }, (s) => {
        void chrome.runtime.lastError
        setStatus(s || { on: false, connected: false })
      })
      chrome.runtime.sendMessage({ type: 'orca_panel_pending' }, (r) => {
        void chrome.runtime.lastError
        if (r && r.pending) takePending(r.pending)
      })
    })
    connectPort()

    chrome.tabs.onActivated.addListener((info) => { if (myWindowId === null || info.windowId === myWindowId) refreshPage() })
    chrome.tabs.onUpdated.addListener((id, change, t) => {
      if (!t.active || (myWindowId !== null && t.windowId !== myWindowId)) return
      if (change.status === 'complete' || change.url) refreshPage()
    })
    chrome.windows.onFocusChanged.addListener((id) => { windowFocused = id === myWindowId })
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { refreshPage(); here() } })

    setInterval(tick, 250)
    setInterval(here, HERE_EVERY_MS)
    showStatus()
  }

  start()
})()
