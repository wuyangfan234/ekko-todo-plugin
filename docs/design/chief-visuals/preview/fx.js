/* 大总管区块视觉方案 · 仿真预览脚本（Todo #216）。样例对话为虚构内容，不含插件真实数据。 */
(function () {
  var q = new URLSearchParams(location.search)
  var fx = (q.get('fx') || 'A').toUpperCase()
  var state = q.get('state') || 'run'
  var withE = q.get('e') === '1'
  var W = Number(q.get('w')) || 620
  var H = Number(q.get('h')) || 820
  var seekT = q.has('t') ? Number(q.get('t')) : null
  var showCaption = q.get('cap') !== '0'

  var NAMES = { A: 'A 呼吸点阵', B: 'B 声波脊线', C: 'C 极光流体', D: 'D 星轨连线', NONE: '无方案（现状）' }
  var STATES = { idle: '空闲', run: '运行中', wait: '等待确认' }
  // 头像策略：A/C=③仅连续段首条  B=②短竖线相位标记  D=②三点星座标记  E 单独/现状=①保留
  var AVATAR = { A: 'first', B: 'bars', C: 'first', D: 'nodes', NONE: 'full' }
  var avatarMode = AVATAR[fx] || 'full'

  var stage = document.getElementById('stage')
  var chat = document.getElementById('chat')
  stage.style.setProperty('--pv-w', W + 'px')
  stage.style.setProperty('--pv-h', H + 'px')
  chat.classList.add('fx-' + fx)
  chat.setAttribute('data-state', state)
  chat.setAttribute('data-e', withE ? '1' : '0')

  var cap = document.getElementById('caption')
  if (showCaption) {
    cap.innerHTML = '<b>仿真预览</b> · ' + (NAMES[fx] || fx) + (withE ? ' + E 聚焦渐晕' : '') + ' · ' + STATES[state] +
      ' · 复刻真实 token 与栏宽，不含插件真实数据'
  } else cap.style.display = 'none'

  var live = document.getElementById('liveDot')
  var meta = document.getElementById('headMeta')
  if (state === 'run') { live.classList.add('pv-live-dot-run'); meta.textContent = '总管回复中…'; meta.className = 'pv-head-meta is-run' }
  else if (state === 'wait') { live.classList.add('pv-live-dot-wait'); meta.textContent = '等你确认'; meta.className = 'pv-head-meta is-wait' }
  else { meta.textContent = '空闲' }

  // ---------- 样例对话（≥6 条，含一条长 Markdown） ----------
  var LONG_MD = [
    '<h4>两张卡的验收要点</h4>',
    '<ol>',
    '<li><strong>#214 冷却分级</strong>：额度耗尽冻结 <code>7 天</code>，上限放宽到 <code>30 天</code>；单套配置可手动解除。</li>',
    '<li><strong>#213 显式判定</strong>：卡上与排队记录的配置不再算显式，返工、续跑都会跳过冷却中的模型。</li>',
    '<li>插件快照与 <code>main</code> 同 sha，重载后设置页显示新版本。</li>',
    '</ol>',
    '<pre><code>git log --oneline -2\n6c9148b feat(ekko-todo): #214 冷却分级\n4feea70 feat(ekko-todo): #213 显式判定</code></pre>',
    '<table><thead><tr><th>检查项</th><th>入口</th><th>预期</th></tr></thead><tbody>',
    '<tr><td>冷却天数</td><td>设置 → 模型配置</td><td>额度耗尽显示「冻结 7 天」</td></tr>',
    '<tr><td>手动解除</td><td>单套配置菜单</td><td>点击后立即可派</td></tr>',
    '<tr><td>续跑跳过</td><td>卡片时间线</td><td>记录「已跳过冷却中模型」</td></tr>',
    '</tbody></table>',
    '<p>今晚对的时候按表从上往下走即可，任何一项不符我再开返工卡。</p>'
  ].join('')

  var msgs = [
    { k: 'time', t: '今天 14:02' },
    { k: 'human', t: '#214 冷却分级合并了吗？顺便看下 #213 有没有遗留。' },
    { k: 'chief', h: '<p><strong>#214</strong> 已合进 main（<code>6c9148b</code>），插件快照 14:01 自动重装，现役版本与 main 同 sha。</p>' },
    { k: 'chief', h: '<p><strong>#213</strong> 没有遗留：返工与续跑都已跳过冷却中的模型，审查结论 APPROVED。</p>' },
    { k: 'human', t: '把这两张的验收要点列给我，我晚上对一遍。' },
    { k: 'chief', h: LONG_MD },
    { k: 'human', t: '好。再帮我盯一下今晚 21:00 的批次。' }
  ]
  if (state === 'idle') msgs.push({ k: 'chief', h: '<p>收到，21:00 批次开跑后我会在这里报进度。</p>' })
  if (state === 'run') {
    msgs.push({ k: 'chief', h: '<p>收到，先看今晚批次的派工清单。</p>' })
    msgs.push({ k: 'chief', live: true, h: '<p>已确认 3 张卡排队：#217 改 <code>dist/server.mjs</code>，#218 只读审计，#219 文档卡；正在核对产物线占用<span class="ot-caret"></span></p>' })
  }
  if (state === 'wait') {
    msgs.push({ k: 'chief', wait: true, h: '<p>今晚批次里 #217 与 #220 都会重建 <code>dist/server.mjs</code>，并行必然冲突。</p>',
      callout: '<div class="ot-decision-callout"><div class="ot-decision-callout-label">等你确认</div><div class="ot-decision-callout-body">两张卡改为串行执行？先跑 #217，合入后再派 #220。</div>' +
        '<div class="ot-brief-opt-row" style="margin-top:6px"><span class="ot-brief-opt-chip is-rec"><span class="ot-brief-opt-key">1</span>串行执行</span><span class="ot-brief-opt-chip"><span class="ot-brief-opt-key">2</span>保持并行</span></div></div>' })
  }

  function avatarNode(isFirst, m) {
    var box = document.createElement('div')
    box.className = 'ot-msg-chief-avatar'
    if (avatarMode === 'full' || (avatarMode === 'first' && isFirst)) {
      box.innerHTML = '<span class="ot-avatar-notion pv-avatar"><img class="ot-avatar-notion-svg" alt="" src="' + window.CHIEF_AVATAR + '"></span>'
    } else if (avatarMode === 'first') {
      box.innerHTML = '<span class="pv-av-spacer pv-thread"></span>'
    } else if (avatarMode === 'bars') {
      box.innerHTML = '<span class="pv-mark-bars"><i></i><i></i><i></i></span>'
    } else if (avatarMode === 'nodes') {
      box.innerHTML = '<span class="pv-mark-nodes"><svg viewBox="0 0 26 26"><line x1="7" y1="17" x2="13" y2="8"/><line x1="13" y1="8" x2="19" y2="15"/><circle cx="7" cy="17" r="2.2"/><circle cx="13" cy="8" r="2.6"/><circle cx="19" cy="15" r="1.9"/></svg></span>'
    }
    return box
  }

  var stream = document.getElementById('stream')
  var prevChief = false
  msgs.forEach(function (m) {
    var el
    if (m.k === 'time') {
      el = document.createElement('div'); el.className = 'ot-msg-time-divider'; el.textContent = m.t; prevChief = false
    } else if (m.k === 'human') {
      el = document.createElement('div'); el.className = 'ot-msg-human-wrap'
      el.innerHTML = '<div class="ot-msg-human"></div>'; el.firstChild.textContent = m.t; prevChief = false
    } else {
      el = document.createElement('div'); el.className = 'ot-msg-chief-row' + (m.live ? ' is-live' : '') + (m.wait ? ' is-wait-msg' : '')
      el.appendChild(avatarNode(!prevChief, m))
      var body = document.createElement('div'); body.className = 'ot-msg-chief'
      body.innerHTML = '<div class="ot-md-wrap"><div class="ot-md' + (m.live ? ' ot-md--streaming' : '') + '">' + m.h + '</div></div>' + (m.callout || '')
      el.appendChild(body); prevChief = true
    }
    stream.appendChild(el)
  })
  stream.scrollTop = stream.scrollHeight

  chat.style.setProperty('--fx-hdr', chat.querySelector('.ot-col-bar').offsetHeight + 'px')
  // ---------- 方案图层 ----------
  var layer = document.getElementById('fx')
  function sineSvg(periods, amp, phase) {
    var d = '', n = 240
    for (var i = 0; i <= n; i++) {
      var x = i / n * 1200
      var y = 12 + amp * Math.sin((i / n) * periods * 2 * Math.PI + phase) * (0.55 + 0.45 * Math.sin((i / n) * 2 * Math.PI * 2))
      d += (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(2)
    }
    return '<svg viewBox="0 0 1200 24" preserveAspectRatio="none"><path d="' + d + '"/></svg>'
  }
  if (fx === 'A') layer.innerHTML = '<div class="a-dots"></div><div class="a-hi in"></div><div class="a-hi out"></div>'
  if (fx === 'B') {
    // 周期数取偶数，保证 200% 宽度平移 -50% 时首尾相接
    layer.innerHTML = '<div class="b-fade"></div><div class="b-glow"></div><div class="b-flat"></div><div class="b-ridge"><div class="b-amp">' +
      '<div class="b-track b-w1">' + sineSvg(8, 9, 0) + '</div><div class="b-track b-w2">' + sineSvg(12, 6, 1.3) + '</div></div></div>' +
      '<div class="b-bump"><svg viewBox="0 0 600 16" preserveAspectRatio="none"><path d="M0 8 L220 8 C265 8 275 2 300 2 C325 2 335 8 380 8 L600 8"/></svg></div>'
  }
  if (fx === 'C') layer.innerHTML = '<div class="c-blob c1"></div><div class="c-blob c2"></div><div class="c-blob c3"></div><div class="c-blob c-run"></div><div class="c-blob c-wait"></div>'
  if (fx === 'D') layer.innerHTML = '<canvas></canvas><div class="d-wait"></div>'

  // ---------- D：Canvas 星轨 ----------
  var dApi = null
  if (fx === 'D') dApi = starfield(layer.querySelector('canvas'))
  function tokenColor(v) {
    var p = document.createElement('span'); p.style.color = 'var(' + v + ')'; chat.appendChild(p)
    var c = getComputedStyle(p).color; p.remove(); return c
  }
  function withAlpha(rgb, a) {
    var m = rgb.match(/[\d.]+/g); return 'rgba(' + m[0] + ',' + m[1] + ',' + m[2] + ',' + a + ')'
  }
  function starfield(cv) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2)
    var w = chat.clientWidth, h = chat.clientHeight
    cv.width = w * dpr; cv.height = h * dpr
    var ctx = cv.getContext('2d'); ctx.scale(dpr, dpr)
    var narrow = w <= 420
    var N = Math.max(14, Math.min(narrow ? 28 : 56, Math.round(w * h / 9000)))
    var LINK = narrow ? 92 : 112
    var ink = tokenColor('--ot-text'), run = tokenColor('--ot-dot-doing'), wait = tokenColor('--ot-dot-confirm')
    var seed = 216; function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
    var P = []
    for (var i = 0; i < N; i++) P.push({ x: rnd() * w, y: rnd() * h, vx: (rnd() - .5) * 12, vy: (rnd() - .5) * 12, r: 1 + rnd() * 1.4 })
    function pos(p, t) { // 确定性位置：反射边界
      var x = (p.x + p.vx * t) % (2 * w); if (x < 0) x += 2 * w; if (x > w) x = 2 * w - x
      var y = (p.y + p.vy * t) % (2 * h); if (y < 0) y += 2 * h; if (y > h) y = 2 * h - y
      return [x, y]
    }
    function draw(t) {
      ctx.clearRect(0, 0, w, h)
      var pts = P.map(function (p) { return pos(p, t) })
      for (var i = 0; i < pts.length; i++) for (var j = i + 1; j < pts.length; j++) {
        var dx = pts[i][0] - pts[j][0], dy = pts[i][1] - pts[j][1], d = Math.sqrt(dx * dx + dy * dy)
        if (d < LINK) {
          ctx.strokeStyle = withAlpha(state === 'run' ? run : ink, (1 - d / LINK) * (state === 'run' ? .5 : .26))
          ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(pts[i][0], pts[i][1]); ctx.lineTo(pts[j][0], pts[j][1]); ctx.stroke()
        }
      }
      pts.forEach(function (q, k) {
        var near = state === 'wait' && q[1] > h * .7
        ctx.fillStyle = near ? withAlpha(wait, .7) : withAlpha(state === 'run' && k % 3 === 0 ? run : ink, state === 'idle' ? .45 : .7)
        ctx.beginPath(); ctx.arc(q[0], q[1], P[k].r + (near ? .6 : 0), 0, Math.PI * 2); ctx.fill()
      })
    }
    var raf = 0, last = 0, t0 = performance.now()
    var reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
    function loop(now) {
      raf = requestAnimationFrame(loop)
      if (now - last < 33) return // 30fps 上限
      last = now; draw((now - t0) / 1000)
    }
    function start() { if (!raf && state === 'run' && !reduce && !document.hidden) raf = requestAnimationFrame(loop) }
    function stop() { cancelAnimationFrame(raf); raf = 0 }
    document.addEventListener('visibilitychange', function () { document.hidden ? stop() : start() })
    draw(0); start() // 空闲 / 等待确认：只画一帧，不跑 rAF
    return { seek: function (t) { stop(); draw(t) } }
  }

  // ---------- 截图定格 ----------
  window.__fxSeek = function (t) {
    document.getAnimations().forEach(function (a) { a.pause(); a.currentTime = t * 1000 })
    if (dApi) dApi.seek(t)
  }
  if (seekT !== null) requestAnimationFrame(function () { window.__fxSeek(seekT) })
})()
