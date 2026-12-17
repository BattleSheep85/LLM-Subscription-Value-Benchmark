// Progressive enhancement for the results site: charts, table sorting, tooltips and a
// theme switch. Every number and label comes from the page itself (the tables and the
// chart-data block written at build time). This file computes no results.
'use strict'
;(function () {
  var SVG = 'http://www.w3.org/2000/svg'

  // Theme: auto (follows the system), light or dark.
  var root = document.documentElement
  function storedTheme() {
    try {
      return localStorage.getItem('theme') || 'auto'
    } catch (e) {
      return 'auto'
    }
  }
  function applyTheme(t) {
    if (t === 'light' || t === 'dark') root.setAttribute('data-theme', t)
    else root.removeAttribute('data-theme')
  }
  applyTheme(storedTheme())

  function el(name, attrs, parent) {
    var n = document.createElementNS(SVG, name)
    for (var k in attrs) if (attrs[k] != null) n.setAttribute(k, attrs[k])
    if (parent) parent.appendChild(n)
    return n
  }
  function text(parent, x, y, str, attrs) {
    var t = el('text', Object.assign({ x: x, y: y }, attrs || {}), parent)
    t.textContent = str
    return t
  }
  var gradientSeq = 0
  // A fading fill for a range with no upper bound: it runs off the plot instead of ending.
  function fadeGradient(svg, vertical) {
    var id = 'fade' + ++gradientSeq
    var defs = el('defs', {}, svg)
    var g = el('linearGradient', vertical ? { id: id, x1: '0', y1: '1', x2: '0', y2: '0' } : { id: id, x1: '0', y1: '0', x2: '1', y2: '0' }, defs)
    el('stop', { offset: '0', class: 'fade-a' }, g)
    el('stop', { offset: '1', class: 'fade-b' }, g)
    return 'url(#' + id + ')'
  }
  function isNum(x) {
    return typeof x === 'number' && isFinite(x)
  }

  // One tooltip for the page. Values lead, labels follow; text only via textContent.
  var tip = document.createElement('div')
  tip.className = 'tooltip'
  tip.setAttribute('role', 'status')
  tip.hidden = true
  function showTip(title, lines, x, y) {
    tip.textContent = ''
    var h = document.createElement('div')
    h.className = 'tt-title'
    h.textContent = title
    tip.appendChild(h)
    lines.forEach(function (l, i) {
      if (!l) return
      var r = document.createElement('div')
      r.className = 'tt-row'
      if (i === 0) {
        var key = document.createElement('span')
        key.className = 'tt-key'
        r.appendChild(key)
      }
      var s = document.createElement('span')
      s.textContent = l
      r.appendChild(s)
      tip.appendChild(r)
    })
    tip.hidden = false
    var w = tip.offsetWidth
    var hgt = tip.offsetHeight
    var left = Math.min(window.innerWidth - w - 8, x + 14)
    var top = y + 14 + hgt > window.innerHeight ? y - hgt - 10 : y + 14
    tip.style.left = Math.max(8, left) + 'px'
    tip.style.top = Math.max(8, top) + 'px'
  }
  function hideTip() {
    tip.hidden = true
  }

  function niceStep(max, count) {
    var raw = max / count
    var mag = Math.pow(10, Math.floor(Math.log10(raw)))
    var f = raw / mag
    var nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10
    return nice * mag
  }
  function fmtTick(v, step, prefix, suffix) {
    var d = 0
    while (d < 6 && Math.abs(Math.round(step * Math.pow(10, d)) - step * Math.pow(10, d)) > 1e-6) d++
    return (prefix || '') + v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) + (suffix || '')
  }

  // Weekly chart: one series per chart. Bar = exact range, dot = pooled figure with
  // one-sigma whisker, line joins the pooled figures.
  function weeklyChart(host, d) {
    host.textContent = ''
    var pts = d.points
    var W = Math.max(280, host.clientWidth || 600)
    var H = 220
    var m = { l: 60, r: 16, t: 16, b: 30 }
    var pw = W - m.l - m.r
    var ph = H - m.t - m.b
    var vals = []
    pts.forEach(function (p) {
      ;[p.lo, p.hi, isNum(p.est) && isNum(p.err) ? p.est + p.err : p.est].forEach(function (v) {
        if (isNum(v)) vals.push(v)
      })
    })
    var svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': d.title + '. ' + d.unit + ', by week. The values are in the table view.' }, host)
    if (!vals.length) {
      host.textContent = ''
      return false
    }
    var openFill = fadeGradient(svg, true)
    var max = Math.max.apply(null, vals) * 1.1
    var step = niceStep(max, 4)
    var yMax = Math.ceil(max / step) * step
    var y = function (v) {
      return m.t + ph - (v / yMax) * ph
    }
    var band = pw / pts.length
    var x = function (i) {
      return m.l + band * (i + 0.5)
    }
    for (var k = 0; k * step <= yMax + 1e-9; k++) {
      var v = k * step
      el('line', { class: v === 0 ? 'axis' : 'grid', x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }, svg)
      text(svg, m.l - 6, y(v) + 4, fmtTick(v, step, '$'), { 'text-anchor': 'end' })
    }
    var every = Math.max(1, Math.ceil(pts.length / Math.max(1, Math.floor(pw / 70))))
    pts.forEach(function (p, i) {
      if (i % every === 0) text(svg, x(i), H - 10, p.x.slice(5), { 'text-anchor': 'middle' })
    })
    var bw = Math.min(16, band * 0.45)
    pts.forEach(function (p, i) {
      if (!isNum(p.lo)) return
      var top = isNum(p.hi) ? y(p.hi) : m.t
      el('rect', { class: isNum(p.hi) ? 'range' : 'range-open', fill: isNum(p.hi) ? null : openFill, x: x(i) - bw / 2, y: top, width: bw, height: Math.max(2, y(p.lo) - top), rx: 4 }, svg)
    })
    var dpath = ''
    var pen = false
    pts.forEach(function (p, i) {
      if (isNum(p.est)) {
        dpath += (pen ? 'L' : 'M') + x(i) + ' ' + y(p.est)
        pen = true
      } else pen = false
    })
    if (dpath) el('path', { class: 'line', d: dpath }, svg)
    pts.forEach(function (p, i) {
      if (!isNum(p.est)) return
      if (isNum(p.err) && p.err > 0) el('line', { class: 'whisker', x1: x(i), x2: x(i), y1: y(p.est + p.err), y2: y(Math.max(0, p.est - p.err)) }, svg)
      el('circle', { class: 'dot', cx: x(i), cy: y(p.est), r: 4 }, svg)
    })
    // Hover and keyboard layer: a crosshair that snaps to the nearest week.
    var cross = el('line', { class: 'crosshair', y1: m.t, y2: m.t + ph, visibility: 'hidden' }, svg)
    var hit = el('rect', { class: 'hit', x: m.l, y: m.t, width: pw, height: ph, tabindex: '0', 'aria-label': 'Weekly values. Use the arrow keys to move between weeks.' }, svg)
    var current = pts.length - 1
    function show(i, cx, cy) {
      current = i
      cross.setAttribute('x1', x(i))
      cross.setAttribute('x2', x(i))
      cross.setAttribute('visibility', 'visible')
      showTip(pts[i].label, pts[i].lines, cx, cy)
    }
    function hide() {
      cross.setAttribute('visibility', 'hidden')
      hideTip()
    }
    hit.addEventListener('pointermove', function (e) {
      var r = svg.getBoundingClientRect()
      var px = ((e.clientX - r.left) / r.width) * W
      var i = Math.max(0, Math.min(pts.length - 1, Math.floor((px - m.l) / band)))
      show(i, e.clientX, e.clientY)
    })
    hit.addEventListener('pointerleave', hide)
    hit.addEventListener('blur', hide)
    function focusShow() {
      var r = svg.getBoundingClientRect()
      show(current, r.left + (x(current) / W) * r.width, r.top + r.height * 0.3)
    }
    hit.addEventListener('focus', focusShow)
    hit.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        current = Math.max(0, Math.min(pts.length - 1, current + (e.key === 'ArrowLeft' ? -1 : 1)))
        focusShow()
        e.preventDefault()
      } else if (e.key === 'Escape') hide()
    })
    return true
  }

  // Range strips on one shared horizontal axis: bar = exact range, dot = pooled figure
  // with one-sigma whisker, dashed line = the reference (a claim, or the plan price).
  // The reference value is part of each row label, so the line needs no text of its own.
  function stripChart(host, rows, suffix, refName) {
    host.textContent = ''
    var W = Math.max(280, host.clientWidth || 600)
    var rowH = 50
    var sharedRef = rows.every(function (r) {
      return r.ref === rows[0].ref
    })
    var m = { l: 12, r: 24, t: sharedRef ? 20 : 4, b: 26 }
    var H = m.t + rows.length * rowH + m.b
    var pw = W - m.l - m.r
    var vals = []
    rows.forEach(function (r) {
      ;[r.lo, r.hi, r.ref, isNum(r.est) && isNum(r.err) ? r.est + r.err : r.est].forEach(function (v) {
        if (isNum(v)) vals.push(v)
      })
    })
    if (!vals.length) return false
    var max = Math.max.apply(null, vals) * 1.08
    var step = niceStep(max, 5)
    var xMax = Math.ceil(max / step) * step
    var x = function (v) {
      return m.l + (Math.min(v, xMax) / xMax) * pw
    }
    var svg = el('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Ranges on one axis. The values are in the table.' }, host)
    var openFill = fadeGradient(svg, false)
    var bottom = m.t + rows.length * rowH
    for (var k = 0; k * step <= xMax + 1e-9; k++) {
      var v = k * step
      el('line', { class: v === 0 ? 'axis' : 'grid', x1: x(v), x2: x(v), y1: m.t, y2: bottom }, svg)
      text(svg, x(v), bottom + 16, fmtTick(v, step, '', suffix), { 'text-anchor': 'middle' })
    }
    if (sharedRef && isNum(rows[0].ref)) text(svg, x(rows[0].ref), 12, rows[0].ref_label, { class: 'ref-label', 'text-anchor': 'middle' })
    rows.forEach(function (r, i) {
      var top = m.t + i * rowH
      var cy = top + 34
      if (i > 0) el('line', { class: 'grid', x1: 0, x2: W, y1: top, y2: top }, svg)
      text(svg, m.l, top + 17, sharedRef ? r.label : r.label + ', ' + r.ref_label, { class: 'row-label' })
      if (isNum(r.lo) && r.lo > 0) {
        var open = !isNum(r.hi)
        var x2 = open ? m.l + pw : x(r.hi)
        el('rect', { class: open ? 'range-open' : 'range', fill: open ? openFill : null, x: x(r.lo), y: cy - 4, width: Math.max(3, x2 - x(r.lo)), height: 8, rx: 4 }, svg)
      }
      if (isNum(r.ref)) el('line', { class: 'ref', x1: x(r.ref), x2: x(r.ref), y1: cy - 10, y2: cy + 10 }, svg)
      if (isNum(r.est)) {
        if (isNum(r.err) && r.err > 0) el('line', { class: 'whisker', x1: x(Math.max(0, r.est - r.err)), x2: x(r.est + r.err), y1: cy, y2: cy }, svg)
        el('circle', { class: 'dot', cx: x(r.est), cy: cy, r: 4 }, svg)
      }
      var hit = el('rect', { class: 'row-hit', x: 0, y: top, width: W, height: rowH, tabindex: '0', 'aria-label': r.label + '. ' + r.lines.join('. ') }, svg)
      hit.addEventListener('pointermove', function (e) {
        hit.classList.add('active')
        showTip(r.label, r.lines, e.clientX, e.clientY)
      })
      hit.addEventListener('pointerleave', function () {
        hit.classList.remove('active')
        hideTip()
      })
      hit.addEventListener('focus', function () {
        var b = hit.getBoundingClientRect()
        hit.classList.add('active')
        showTip(r.label, r.lines, b.left + b.width / 2, b.top + b.height)
      })
      hit.addEventListener('blur', function () {
        hit.classList.remove('active')
        hideTip()
      })
    })
    return true
  }

  // Sorting for tables marked "sortable". Cells carry data-sort values.
  function makeSortable(table) {
    var ths = table.querySelectorAll('thead th')
    ths.forEach(function (th, col) {
      var type = th.getAttribute('data-type')
      if (!type) return
      var b = document.createElement('button')
      b.type = 'button'
      b.className = 'sort'
      b.textContent = th.textContent
      th.textContent = ''
      th.appendChild(b)
      b.addEventListener('click', function () {
        var dir = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending'
        ths.forEach(function (o) {
          o.removeAttribute('aria-sort')
        })
        th.setAttribute('aria-sort', dir)
        var body = table.tBodies[0]
        var rows = Array.prototype.slice.call(body.rows)
        var key = function (r) {
          var c = r.cells[col]
          var v = c ? c.getAttribute('data-sort') : null
          if (v == null || v === '') v = c ? c.textContent.trim() : ''
          if (type === 'num') {
            var n = parseFloat(v)
            return isNaN(n) ? null : n
          }
          return v
        }
        rows.sort(function (a, b2) {
          var ka = key(a)
          var kb = key(b2)
          if (ka === null && kb === null) return 0
          if (ka === null || ka === '') return 1
          if (kb === null || kb === '') return -1
          var c = ka < kb ? -1 : ka > kb ? 1 : 0
          return dir === 'ascending' ? c : -c
        })
        rows.forEach(function (r) {
          body.appendChild(r)
        })
      })
    })
  }

  function init() {
    document.body.appendChild(tip)
    var header = document.querySelector('.site-header')
    if (header) {
      var btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'theme-toggle'
      var label = function () {
        btn.textContent = 'Theme: ' + storedTheme()
      }
      label()
      btn.addEventListener('click', function () {
        var order = ['auto', 'light', 'dark']
        var next = order[(order.indexOf(storedTheme()) + 1) % order.length]
        try {
          localStorage.setItem('theme', next)
        } catch (e) {
          /* storage off: the change lasts for this page only */
        }
        applyTheme(next)
        label()
      })
      header.appendChild(btn)
    }
    document.querySelectorAll('table.sortable').forEach(makeSortable)

    var node = document.getElementById('chart-data')
    if (!node) return
    var data
    try {
      data = JSON.parse(node.textContent)
    } catch (e) {
      return
    }
    function drawAll() {
      document.querySelectorAll('[data-chart="weekly"]').forEach(function (host) {
        var d = data.weekly[Number(host.getAttribute('data-index'))]
        if (!d) return
        var drawn = weeklyChart(host, d)
        var det = host.parentNode.querySelector('details.table-view')
        if (drawn && det && !det.dataset.touched) {
          det.open = false
          det.dataset.touched = '1'
        }
      })
      var slots = [
        ['tier-chart', data.tiers, 'x'],
        ['multiple-chart', data.multiples, 'x'],
      ]
      slots.forEach(function (s) {
        var fig = document.getElementById(s[0])
        if (!fig || !s[1] || !s[1].length) return
        fig.hidden = false
        var ok = stripChart(fig.querySelector('.chart'), s[1], s[2])
        fig.hidden = !ok
      })
    }
    drawAll()
    var timer = null
    var lastW = window.innerWidth
    window.addEventListener('resize', function () {
      if (window.innerWidth === lastW) return
      lastW = window.innerWidth
      clearTimeout(timer)
      timer = setTimeout(drawAll, 150)
    })
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()
})()
