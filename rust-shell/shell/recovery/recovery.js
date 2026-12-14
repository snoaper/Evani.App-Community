// The recovery screen's page: reads the shell's facts (state.json), draws them
// with recoveryView.js, and asks the shell for each action (POST do/<action>,
// recovery.rs). Light or dark as Windows is.
;(function () {
  'use strict'
  var View = window.EvaniRecoveryView
  var $ = function (id) {
    return document.getElementById(id)
  }

  var darkQuery = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null
  function theme() {
    document.documentElement.setAttribute('data-theme', darkQuery && darkQuery.matches ? 'dark' : 'light')
  }
  theme()
  if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', theme)
  document.addEventListener('contextmenu', function (e) {
    e.preventDefault()
  })

  var busy = false
  var state = null

  function setStatus(text, bad) {
    var s = $('status')
    s.textContent = text || ''
    s.classList.toggle('bad', !!bad)
  }

  function draw(st) {
    state = st || {}
    var v = View.view(state)
    document.title = v.title + ' · Evani.App'
    $('title').textContent = v.title
    $('text').textContent = v.text
    var ul = $('actions')
    ul.textContent = ''
    v.actions.forEach(function (a) {
      var li = document.createElement('li')
      var b = document.createElement('button')
      b.type = 'button'
      b.className = 'act' + (a.primary ? ' primary' : '') + (a.quiet ? ' quiet' : '')
      b.setAttribute('data-action', a.id)
      var l = document.createElement('span')
      l.className = 'label'
      l.textContent = a.label
      var d = document.createElement('span')
      d.className = 'desc'
      d.textContent = a.desc
      b.appendChild(l)
      b.appendChild(d)
      b.addEventListener('click', function () {
        run(a.id)
      })
      li.appendChild(b)
      ul.appendChild(li)
    })
    $('report').textContent = state.report || 'No report yet.'
    var first = ul.querySelector('button')
    if (first && document.hasFocus()) first.focus()
  }

  function setBusy(on) {
    busy = on
    Array.prototype.forEach.call(document.querySelectorAll('button.act'), function (b) {
      b.disabled = on
    })
  }

  function run(id) {
    if (busy) return
    setBusy(true)
    setStatus(id === 'copy-report' ? 'Copying…' : 'One moment…')
    fetch('do/' + id, { method: 'POST', cache: 'no-store' })
      .then(function (r) {
        return r.json()
      })
      .then(function (answer) {
        setStatus(View.after(id, answer), answer && answer.ok === false)
        // The app closes for these: the buttons stay off.
        if (!(answer && answer.ok && answer.closing)) setBusy(false)
        if (answer && answer.state) draw(answer.state)
      })
      .catch(function () {
        setStatus(View.after(id, { ok: false }), true)
        setBusy(false)
      })
  }

  function load() {
    fetch('state.json', { cache: 'no-store' })
      .then(function (r) {
        return r.json()
      })
      .then(draw)
      .catch(function () {
        draw({ why: 'start-failed' })
      })
  }

  window.evaniRecoveryState = draw
  load()
})()
