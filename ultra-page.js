/**
 * Orca Browser Bridge - the page side of Ultra Command.
 *
 * One function, run inside a tab by background.js (the `ultra_page` command)
 * in the page's own world, so it can reach the page's editors (CodeMirror,
 * Monaco, Ace, TinyMCE, CKEditor, Quill) through their own objects. It is a
 * real function shipped with the extension, never a string that is evaluated,
 * so a page's content security policy does not stop it.
 *
 * It must stay self-contained: Chrome sends the function's own text to the
 * page, so nothing outside its braces exists when it runs.
 *
 * What it will not do, whatever it is asked: read or fill a password, card
 * number or one-time-code field. Deciding WHICH button may be pressed is the
 * desktop app's job (it classifies the button from the facts returned here);
 * `click` only presses the element it is given, and only if it is still the
 * element that was described.
 *
 * ops:  form     list the fields, editors and buttons, each with a handle
 *       set      put text into one field or editor, then read it back
 *       describe the facts about one element, for the app to classify
 *       click    press one element (refused if it changed since `describe`)
 *       notices  what the page is saying now (alerts, status lines)
 */
function orcaUltraPage(op, params) {
  var HANDLE = 'data-orca-handle'
  var MAX_FIELDS = 60
  var MAX_BUTTONS = 80
  var MAX_LINKS = 30
  var PREVIEW = 80
  var p = params || {}

  function squash(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim() }
  function cut(s, n) { s = squash(s); return s.length > n ? s.slice(0, n) + '...' : s }
  function lines(s) { return String(s == null ? '' : s).replace(/\r\n?/g, '\n') }
  function attr(el, name) { return (el.getAttribute && el.getAttribute(name)) || '' }
  function textOf(el) { return squash(el.innerText || el.textContent || '') }

  // Layout is only trusted where there is one (a test page has none).
  var hasLayout = document.documentElement.getClientRects().length > 0
  function visible(el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hasAttribute('hidden')) return false
      var style = window.getComputedStyle(n)
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return false
    }
    return hasLayout ? el.getClientRects().length > 0 : true
  }

  function handleOf(el) {
    var h = attr(el, HANDLE)
    if (!h) {
      window.__orcaUltraSeq = (window.__orcaUltraSeq || 0) + 1
      h = 'h' + window.__orcaUltraSeq
      el.setAttribute(HANDLE, h)
    }
    return h
  }
  function byHandle(h) {
    if (!/^h\d+$/.test(String(h || ''))) return null
    return document.querySelector('[' + HANDLE + '="' + h + '"]')
  }

  // A label's own words, without the value of any box it wraps.
  function labelWords(label) {
    var copy = label.cloneNode(true)
    var inner = copy.querySelectorAll('input, textarea, select, button')
    for (var i = 0; i < inner.length; i++) inner[i].remove()
    return squash(copy.textContent || '')
  }

  function labelOf(el) {
    var aria = attr(el, 'aria-label')
    if (aria) return cut(aria, 120)
    var ids = attr(el, 'aria-labelledby').split(/\s+/).filter(Boolean)
    for (var i = 0; i < ids.length; i++) {
      var named = document.getElementById(ids[i])
      if (named && textOf(named)) return cut(textOf(named), 120)
    }
    if (el.labels && el.labels.length && labelWords(el.labels[0])) return cut(labelWords(el.labels[0]), 120)
    var wrap = el.closest && el.closest('label')
    if (wrap && labelWords(wrap)) return cut(labelWords(wrap), 120)
    return cut(attr(el, 'placeholder') || attr(el, 'title') || attr(el, 'name') || attr(el, 'id'), 120)
  }

  // Never read, never filled: passwords, card numbers, one-time codes.
  var SECRET_WORDS = /pass(word|wd|code|phrase)?\b|passwd|card.?(number|no|num)\b|cardnumber|cc.?(num|number|exp|csc)|\bcvv\b|\bcvc\b|\bcsc\b|security.?code|\botp\b|one.?time|verification.?code|auth(entication)?.?code|\b2fa\b|\bmfa\b|\bpin\b|sort.?code|account.?number|\biban\b/i
  function sensitive(el) {
    var type = (attr(el, 'type') || '').toLowerCase()
    if (type === 'password') return true
    var auto = attr(el, 'autocomplete').toLowerCase()
    if (/(^|\s)(cc-|one-time-code|current-password|new-password)/.test(auto)) return true
    return SECRET_WORDS.test([attr(el, 'name'), attr(el, 'id'), attr(el, 'placeholder'), attr(el, 'aria-label'), el.labels && el.labels[0] ? labelWords(el.labels[0]) : ''].join(' '))
  }

  // ---- editors: how each kind is read and set --------------------------------

  function tinyEditors() {
    var t = window.tinymce
    if (!t) return []
    try {
      var all = typeof t.get === 'function' ? t.get() : null
      if (Array.isArray(all)) return all
    } catch (e) { /* older TinyMCE */ }
    return Array.isArray(t.editors) ? t.editors : []
  }
  function ck4Editors() {
    var c = window.CKEDITOR
    if (!c || !c.instances) return []
    return Object.keys(c.instances).map(function (k) { return c.instances[k] })
  }
  function quillOf(el) {
    if (el.__quill) return el.__quill
    try { return window.Quill && typeof window.Quill.find === 'function' ? window.Quill.find(el) : null } catch (e) { return null }
  }
  function cm6View(el) {
    var content = el.querySelector('.cm-content')
    var holder = content && (content.cmView || content.cmTile)
    var view = holder && (holder.view || holder.editorView || (holder.root && holder.root.view))
    return view && view.state && typeof view.dispatch === 'function' ? view : null
  }
  function monacoOf(el) {
    var m = window.monaco
    if (!m || !m.editor || typeof m.editor.getEditors !== 'function') return null
    var all = m.editor.getEditors()
    for (var i = 0; i < all.length; i++) {
      var node = all[i].getDomNode && all[i].getDomNode()
      if (node && (node === el || node.contains(el) || el.contains(node))) return all[i]
    }
    return null
  }

  function fromHtml(html) {
    var doc = new DOMParser().parseFromString(String(html), 'text/html')
    var drop = doc.querySelectorAll('script, style, noscript, template')
    for (var i = 0; i < drop.length; i++) drop[i].remove()
    return doc
  }
  function htmlText(html) { return squash(fromHtml(html).body.textContent || '') }
  function escapeHtml(text) {
    return lines(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').split('\n').join('<br>')
  }
  function fire(el, name) {
    var ev
    try { ev = name === 'input' ? new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }) : new Event(name, { bubbles: true }) } catch (e) { ev = new Event(name, { bubbles: true }) }
    el.dispatchEvent(ev)
  }

  /** How one element is read and set, or null when it is not a field. */
  function adapter(el) {
    var cls = el.classList || { contains: function () { return false } }
    var i

    var tiny = tinyEditors()
    for (i = 0; i < tiny.length; i++) {
      var ed = tiny[i]
      var box = ed.getContainer && ed.getContainer()
      if (box === el || (ed.getElement && ed.getElement() === el && !box)) {
        return {
          kind: 'tinymce', rich: true, label: labelOf(ed.getElement ? ed.getElement() || el : el),
          get: function () { return String(ed.getContent()) },
          set: function (html) { ed.setContent(html); if (ed.setDirty) ed.setDirty(true); if (ed.fire) ed.fire('change'); else if (ed.dispatch) ed.dispatch('change'); if (ed.save) ed.save() },
        }
      }
    }
    var ck4 = ck4Editors()
    for (i = 0; i < ck4.length; i++) {
      var inst = ck4[i]
      if (inst.container && inst.container.$ === el) {
        return {
          kind: 'ckeditor4', rich: true, label: labelOf(inst.element && inst.element.$ ? inst.element.$ : el),
          get: function () { return String(inst.getData()) },
          set: function (html) {
            return new Promise(function (done) {
              var t = setTimeout(done, 2000)
              inst.setData(html, { callback: function () { clearTimeout(t); if (inst.updateElement) inst.updateElement(); done() } })
            })
          },
        }
      }
    }
    if (el.ckeditorInstance && typeof el.ckeditorInstance.setData === 'function') {
      var ck5 = el.ckeditorInstance
      return { kind: 'ckeditor5', rich: true, label: labelOf(el), get: function () { return String(ck5.getData()) }, set: function (html) { ck5.setData(html) } }
    }
    if (cls.contains('CodeMirror') && el.CodeMirror && typeof el.CodeMirror.setValue === 'function') {
      var cm = el.CodeMirror
      return {
        kind: 'codemirror5', rich: false, label: labelOf((cm.getTextArea && cm.getTextArea()) || el),
        get: function () { return String(cm.getValue()) },
        set: function (text) { cm.setValue(text); if (cm.save) cm.save() },
      }
    }
    if (cls.contains('cm-editor')) {
      var view = cm6View(el)
      if (!view) return { kind: 'codemirror6', rich: false, label: labelOf(el), unreachable: true }
      return {
        kind: 'codemirror6', rich: false, label: labelOf(el.querySelector('.cm-content') || el),
        get: function () { return String(view.state.doc.toString()) },
        set: function (text) { view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }) },
      }
    }
    if (cls.contains('monaco-editor')) {
      var mon = monacoOf(el)
      if (!mon || !mon.getModel || !mon.getModel()) return { kind: 'monaco', rich: false, label: labelOf(el), unreachable: true }
      return {
        kind: 'monaco', rich: false, label: labelOf(el.querySelector('textarea') || el),
        get: function () { return String(mon.getModel().getValue()) },
        set: function (text) { mon.getModel().setValue(text) },
      }
    }
    if (cls.contains('ace_editor')) {
      var ace = el.env && el.env.editor
      if (!ace || typeof ace.setValue !== 'function') return { kind: 'ace', rich: false, label: labelOf(el), unreachable: true }
      return { kind: 'ace', rich: false, label: labelOf(el), get: function () { return String(ace.getValue()) }, set: function (text) { ace.setValue(text, -1) } }
    }
    if (cls.contains('ql-container')) {
      var quill = quillOf(el)
      if (quill && quill.root) {
        return {
          kind: 'quill', rich: true, label: labelOf(el),
          get: function () { return String(quill.root.innerHTML) },
          set: function (html) { quill.setText('', 'user'); quill.clipboard.dangerouslyPasteHTML(0, html, 'user') },
        }
      }
    }
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
      var desc = Object.getOwnPropertyDescriptor(proto, 'value')
      return {
        kind: el.tagName === 'TEXTAREA' ? 'textarea' : 'input', rich: false, label: labelOf(el),
        get: function () { return String(el.value) },
        // The element's own setter, so a framework that wraps `value` still sees the change.
        set: function (text) { if (desc && desc.set) desc.set.call(el, text); else el.value = text; fire(el, 'input'); fire(el, 'change') },
      }
    }
    var editable = attr(el, 'contenteditable').toLowerCase()
    if (el.hasAttribute && el.hasAttribute('contenteditable') && editable !== 'false') {
      return {
        kind: 'contenteditable', rich: true, label: labelOf(el),
        get: function () { return String(el.innerHTML) },
        set: function (html) {
          // Nothing that runs: no scripts, no on-something attributes, no javascript: links.
          var doc = fromHtml(html)
          var all = doc.body.querySelectorAll('*')
          for (var k = 0; k < all.length; k++) {
            var names = all[k].getAttributeNames()
            for (var j = 0; j < names.length; j++) {
              if (/^on/i.test(names[j]) || /^\s*javascript:/i.test(all[k].getAttribute(names[j]) || '')) all[k].removeAttribute(names[j])
            }
          }
          el.innerHTML = doc.body.innerHTML
          fire(el, 'input')
          fire(el, 'change')
        },
      }
    }
    return null
  }

  var INPUT_TYPES = /^(|text|search|email|url|tel|number|date|datetime-local|month|week|time|color)$/
  function fieldElements() {
    var out = []
    var seen = []
    function inside(el) { for (var i = 0; i < seen.length; i++) if (seen[i] !== el && seen[i].contains(el)) return true; return false }
    function claim(el) { if (el && seen.indexOf(el) < 0) seen.push(el) }
    function take(el) { if (el && out.indexOf(el) < 0 && !inside(el) && seen.indexOf(el) < 0) { out.push(el); claim(el) } }
    var i

    var tiny = tinyEditors()
    for (i = 0; i < tiny.length; i++) {
      var box = tiny[i].getContainer && tiny[i].getContainer()
      var under = tiny[i].getElement && tiny[i].getElement()
      take(box || under)
      claim(under)
    }
    var ck4 = ck4Editors()
    for (i = 0; i < ck4.length; i++) {
      if (ck4[i].container && ck4[i].container.$) take(ck4[i].container.$)
      if (ck4[i].element && ck4[i].element.$) claim(ck4[i].element.$)
    }
    var groups = ['.ck-editor__editable', '.CodeMirror', '.cm-editor', '.monaco-editor', '.ace_editor', '.ql-container']
    for (i = 0; i < groups.length; i++) {
      var found = document.querySelectorAll(groups[i])
      for (var j = 0; j < found.length; j++) {
        var el = found[j]
        if (groups[i] === '.ck-editor__editable' && !el.ckeditorInstance) continue
        if (groups[i] === '.ql-container' && !quillOf(el)) continue
        take(el)
        if (el.CodeMirror && el.CodeMirror.getTextArea) claim(el.CodeMirror.getTextArea())
        if (el.ckeditorInstance && el.ckeditorInstance.sourceElement) claim(el.ckeditorInstance.sourceElement)
      }
    }
    var plain = document.querySelectorAll('textarea, input, [contenteditable]')
    for (i = 0; i < plain.length; i++) {
      var f = plain[i]
      if (f.tagName === 'INPUT' && !INPUT_TYPES.test((attr(f, 'type') || '').toLowerCase()) && (attr(f, 'type') || '').toLowerCase() !== 'password') continue
      take(f)
    }
    return out
  }

  // ---- buttons and links: the facts the app classifies ------------------------

  function facts(el) {
    var tag = el.tagName.toLowerCase()
    var isInput = tag === 'input'
    var form = el.form || (el.closest && el.closest('form'))
    var text = isInput ? squash(el.value || '') : textOf(el)
    var f = {
      tag: tag,
      text: cut(text, 120),
      aria: cut(attr(el, 'aria-label'), 120),
      title: cut(attr(el, 'title'), 120),
      type: tag === 'button' || isInput ? String(el.type || '').toLowerCase() : '',
      name: cut(attr(el, 'name') || attr(el, 'id'), 80),
      role: attr(el, 'role').toLowerCase(),
      href: tag === 'a' ? String(el.href || '') : '',
      target: tag === 'a' ? attr(el, 'target').toLowerCase() : '',
      inForm: !!form,
      formAction: cut(attr(el, 'formaction') || (form ? attr(form, 'action') : ''), 200),
      disabled: !!el.disabled || attr(el, 'aria-disabled') === 'true',
      pageUrl: String(location.href),
    }
    f.sig = [f.tag, f.type, f.text, f.aria, f.title, f.name, f.role, f.href, f.formAction].join('|')
    return f
  }

  var SOURCE_TOGGLE = /^(html|source|source code|view source|code|code view|code editor|html editor|edit html|edit as html|text|<>|<\/>)$/i

  // ---- the ops ----------------------------------------------------------------

  function form() {
    var fields = []
    var els = fieldElements()
    var more = false
    for (var i = 0; i < els.length; i++) {
      var el = els[i]
      if (!visible(el)) continue
      var a = adapter(el)
      if (!a) continue
      if (fields.length >= MAX_FIELDS) { more = true; break }
      var secret = (a.kind === 'input' || a.kind === 'textarea') && sensitive(el)
      var row = { handle: handleOf(el), kind: a.kind, label: a.label || '', rich: !!a.rich }
      if (secret) {
        row.sensitive = true
      } else if (a.unreachable) {
        row.unreachable = true
      } else {
        var value = ''
        try { value = a.get() } catch (e) { row.unreachable = true }
        row.length = value.length
        row.preview = cut(a.rich ? htmlText(value) : value, PREVIEW)
        if (el.readOnly || el.disabled) row.readonly = true
      }
      fields.push(row)
    }

    var buttons = []
    var links = 0
    var pressable = document.querySelectorAll('button, input[type="submit"], input[type="button"], input[type="reset"], input[type="image"], [role="button"], [role="tab"], [role="menuitem"], summary, a[href]')
    for (var b = 0; b < pressable.length; b++) {
      var btn = pressable[b]
      if (!visible(btn)) continue
      // A button that is part of an editor's own toolbar is the editor's business.
      if (btn.closest && btn.closest('.tox, .cke, .ck-toolbar, .ql-toolbar, .monaco-editor, .CodeMirror, .cm-editor, .ace_editor')) continue
      var isLink = btn.tagName === 'A'
      if (isLink && links >= MAX_LINKS) { more = true; continue }
      if (buttons.length >= MAX_BUTTONS) { more = true; break }
      if (isLink) links += 1
      var f = facts(btn)
      f.handle = handleOf(btn)
      var label = f.text || f.aria || f.title
      if (SOURCE_TOGGLE.test(label)) f.toggle = 'source'
      buttons.push(f)
    }
    return { ok: true, url: String(location.href), title: cut(document.title, 160), fields: fields, buttons: buttons, more: more }
  }

  function set() {
    var el = byHandle(p.handle)
    if (!el) return { ok: false, error: 'gone' }
    var a = adapter(el)
    if (!a) return { ok: false, error: 'not_a_field' }
    if ((a.kind === 'input' || a.kind === 'textarea') && sensitive(el)) return { ok: false, error: 'sensitive' }
    if (a.unreachable) return { ok: false, error: 'unreachable', kind: a.kind }
    if (el.readOnly || el.disabled) return { ok: false, error: 'readonly', kind: a.kind }
    var text = lines(p.text)
    var asHtml = !!p.asHtml && a.rich
    var wanted = a.rich ? (asHtml ? text : escapeHtml(text)) : text
    return Promise.resolve()
      .then(function () { return a.set(wanted) })
      .then(function () { return new Promise(function (r) { setTimeout(r, 60) }) })
      .then(function () {
        var got = lines(a.get())
        if (!a.rich) {
          if (got !== text) return { ok: false, error: 'mismatch', kind: a.kind, length: got.length, expected: text.length }
          return { ok: true, kind: a.kind, match: 'exact', length: got.length }
        }
        // A formatting editor rewrites the HTML it is given, so its words are compared, not its tags.
        var gotText = htmlText(got)
        var wantText = htmlText(wanted)
        if (gotText !== wantText) return { ok: false, error: 'mismatch', kind: a.kind, length: gotText.length, expected: wantText.length, compared: 'text' }
        return { ok: true, kind: a.kind, match: 'text', length: got.length, textLength: gotText.length }
      })
      .catch(function (e) { return { ok: false, error: 'failed', kind: a.kind, message: cut(e && e.message, 160) } })
  }

  function describe() {
    var el = byHandle(p.handle)
    if (!el) return { ok: false, error: 'gone' }
    var f = facts(el)
    f.ok = true
    f.title_of_page = cut(document.title, 160)
    return f
  }

  function click() {
    var el = byHandle(p.handle)
    if (!el) return { ok: false, error: 'gone' }
    var f = facts(el)
    if (f.sig !== p.expect) return { ok: false, error: 'changed' }
    if (f.disabled) return { ok: false, error: 'disabled' }
    if (!visible(el)) return { ok: false, error: 'hidden' }
    el.click()
    return { ok: true }
  }

  function notices() {
    var out = []
    var found = document.querySelectorAll('[role="alert"], [role="status"], [aria-live="assertive"], [aria-live="polite"], .notice, .updated, .error, .alert, .toast, .snackbar, .flash, .message, .notification, .success, .warning')
    for (var i = 0; i < found.length && out.length < 6; i++) {
      if (!visible(found[i])) continue
      var t = cut(textOf(found[i]), 200)
      if (t && out.indexOf(t) < 0) out.push(t)
    }
    var invalid = 0
    var bad = document.querySelectorAll('[aria-invalid="true"], input:invalid, textarea:invalid, select:invalid')
    for (var j = 0; j < bad.length; j++) if (visible(bad[j])) invalid += 1
    return { ok: true, url: String(location.href), title: cut(document.title, 160), notices: out, invalid: invalid }
  }

  try {
    if (op === 'form') return form()
    if (op === 'set') return set()
    if (op === 'describe') return describe()
    if (op === 'click') return click()
    if (op === 'notices') return notices()
    return { ok: false, error: 'unknown_op' }
  } catch (e) {
    return { ok: false, error: 'failed', message: cut(e && e.message, 160) }
  }
}
