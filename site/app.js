// Progressive enhancement for the results site: the theme switch and the tooltips of the
// history charts. Every number and every label comes from the page itself, where the
// build wrote it. This file computes no result, makes no request and writes text to the
// page only through textContent.
'use strict'
;(function () {
  var SVG = 'http://www.w3.org/2000/svg'
  var MODES = ['auto', 'light', 'dark']
  var root = document.documentElement

  // Theme: auto (follows the system), light or dark. Set at once, before the page paints.
  function storedTheme() {
    try {
      var t = localStorage.getItem('theme')
      return MODES.indexOf(t) >= 0 ? t : 'auto'
    } catch (e) {
      return 'auto'
    }
  }
  function applyTheme(t) {
    if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t)
    else root.removeAttribute('data-theme')
  }
  applyTheme(storedTheme())

  function each(list, fn) {
    Array.prototype.forEach.call(list, fn)
  }

  function themeSwitch() {
    var header = document.querySelector('.site-header')
    if (!header) return
    var mode = storedTheme()
    var button = document.createElement('button')
    button.type = 'button'
    button.className = 'theme-toggle'
    function label() {
      button.textContent = 'Theme: ' + mode
    }
    button.addEventListener('click', function () {
      mode = MODES[(MODES.indexOf(mode) + 1) % MODES.length]
      applyTheme(mode)
      try {
        localStorage.setItem('theme', mode)
      } catch (e) {
        // The choice then lasts for this page only.
      }
      label()
    })
    label()
    header.appendChild(button)
  }

  // One tooltip for the page. The value leads, and the other lines follow.
  var tip = null
  function showTip(lines, x, y) {
    if (!tip) {
      tip = document.createElement('div')
      tip.className = 'tooltip'
      tip.setAttribute('role', 'status')
      document.body.appendChild(tip)
    }
    tip.textContent = ''
    lines.forEach(function (text, i) {
      var row = document.createElement('div')
      row.className = i === 0 ? 'tt-title' : i === 1 ? 'tt-value' : 'tt-line'
      row.textContent = text
      tip.appendChild(row)
    })
    tip.hidden = false
    var w = tip.offsetWidth
    var h = tip.offsetHeight
    var left = Math.min(window.innerWidth - w - 8, x + 14)
    var top = y + 14 + h > window.innerHeight ? y - h - 10 : y + 14
    tip.style.left = Math.max(8, left) + 'px'
    tip.style.top = Math.max(8, top) + 'px'
  }
  function hideTip() {
    if (tip) tip.hidden = true
  }

  function linesOf(hit) {
    try {
      var a = JSON.parse(hit.getAttribute('data-tip'))
      return Array.isArray(a) ? a.map(String) : []
    } catch (e) {
      return []
    }
  }

  function chart(svg) {
    var hits = svg.querySelectorAll('rect.hit')
    if (!hits.length) return
    var holder = svg.parentNode
    var current = -1
    var cross = document.createElementNS(SVG, 'line')
    cross.setAttribute('class', 'crosshair')
    cross.setAttribute('visibility', 'hidden')
    svg.insertBefore(cross, svg.querySelector('g.pt'))

    function mark(i) {
      each(svg.querySelectorAll('g.pt'), function (g) {
        var on = g.getAttribute('data-i') === String(i)
        if (on) g.setAttribute('class', g.getAttribute('class').replace(/ active/g, '') + ' active')
        else g.setAttribute('class', g.getAttribute('class').replace(/ active/g, ''))
      })
      if (i < 0) {
        cross.setAttribute('visibility', 'hidden')
        return
      }
      var hit = hits[i]
      var x = hit.getAttribute('data-x')
      cross.setAttribute('x1', x)
      cross.setAttribute('x2', x)
      cross.setAttribute('y1', hit.getAttribute('y'))
      cross.setAttribute('y2', Number(hit.getAttribute('y')) + Number(hit.getAttribute('height')))
      cross.setAttribute('visibility', 'visible')
    }
    function show(i, x, y) {
      current = i
      mark(i)
      showTip(linesOf(hits[i]), x, y)
    }
    function hide() {
      current = -1
      mark(-1)
      hideTip()
    }
    function showAtPoint(i) {
      var r = hits[i].getBoundingClientRect()
      show(i, r.left + r.width / 2, r.top + 8)
    }

    each(hits, function (hit, i) {
      // The page has its own tooltip now. The built-in one would show the same text twice.
      var title = hit.querySelector('title')
      if (title) hit.removeChild(title)
      hit.addEventListener('pointermove', function (ev) {
        show(i, ev.clientX, ev.clientY)
      })
      hit.addEventListener('pointerdown', function (ev) {
        show(i, ev.clientX, ev.clientY)
      })
      hit.addEventListener('pointerleave', function (ev) {
        if (ev.pointerType === 'mouse') hide()
      })
    })

    // Keyboard: the chart takes focus, and the arrow keys step through the runs.
    holder.setAttribute('tabindex', '0')
    holder.setAttribute('role', 'group')
    holder.setAttribute('aria-label', (svg.getAttribute('aria-label') || 'Chart') + '. The left and right arrow keys step through the runs.')
    holder.addEventListener('keydown', function (ev) {
      var n = hits.length
      var next = null
      if (ev.key === 'ArrowRight') next = current < 0 ? 0 : Math.min(n - 1, current + 1)
      else if (ev.key === 'ArrowLeft') next = current < 0 ? n - 1 : Math.max(0, current - 1)
      else if (ev.key === 'Home') next = 0
      else if (ev.key === 'End') next = n - 1
      else if (ev.key === 'Escape') hide()
      if (next == null) return
      ev.preventDefault()
      showAtPoint(next)
    })
    holder.addEventListener('blur', hide)
  }

  function start() {
    themeSwitch()
    each(document.querySelectorAll('.chart > svg.history'), chart)
    window.addEventListener('scroll', hideTip, { passive: true })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
})()
