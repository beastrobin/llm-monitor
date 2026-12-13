/* Render the dashboard in jsdom against a live /api/snapshot payload.
 *
 * There is no browser here, so this harness exists to catch the failure mode
 * that static checks cannot: a runtime exception halfway through render, which
 * leaves a blank page.  Canvas is stubbed (jsdom has no 2D context) and the CSS
 * custom properties are parsed out of style.css so cssVar() returns real values
 * instead of empty strings.
 *
 *   node tools/render_check.js [http://127.0.0.1:8090]
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const { JSDOM } = require('jsdom');

const BASE = process.argv[2] || 'http://127.0.0.1:8090';
const ROOT = path.resolve(__dirname, '..');
const FRONTEND = path.join(ROOT, 'frontend');

function get(url) {
  return new Promise(function (resolve, reject) {
    http.get(url, function (res) {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', function (chunk) { body += chunk; });
      res.on('end', function () { resolve(body); });
    }).on('error', reject);
  });
}

function cssVariables(text) {
  const out = {};
  const start = text.indexOf(':root');
  const end = text.indexOf('}', start);
  const block = start >= 0 ? text.slice(start, end) : '';
  block.replace(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g, function (_, name, value) {
    out[name] = value.trim();
    return '';
  });
  return out;
}

/* Read the first frames off the real SSE endpoint and parse them.
 *
 * The cards read from `snapshot`, so the server has to put a snapshot in every
 * frame -- not just the opening one.  A stream of point-only frames leaves the
 * numbers frozen while the charts keep moving, which is precisely the bug this
 * whole file failed to catch once.  So check the contract, not just the DOM.
 */
function readFrames(base, count, timeoutMs) {
  return new Promise(function (resolve) {
    let buffer = '';
    let settled = false;
    const finish = function () {
      if (settled) return;
      settled = true;
      try { request.destroy(); } catch (error) { /* already gone */ }
      const frames = buffer.split('\n\n').map(function (part) {
        const line = part.split('\n').find(function (row) {
          return row.indexOf('data: ') === 0;
        });
        if (!line) return null;
        try { return JSON.parse(line.slice(6)); } catch (error) { return null; }
      }).filter(Boolean);
      resolve(frames);
    };
    const request = http.get(base + '/api/stream', function (res) {
      res.setEncoding('utf8');
      res.on('data', function (chunk) {
        buffer += chunk;
        if (buffer.split('\n\n').length >= count + 1) finish();
      });
      res.on('end', finish);
      res.on('error', finish);
    });
    request.on('error', function () { resolve([]); });
    setTimeout(finish, timeoutMs);
  });
}

(async function main() {
  const payload = JSON.parse(await get(BASE + '/api/snapshot'));

  // The stream contract: every frame carries a snapshot, not only the opening
  // one.  Frames 2..n are the ones that keep the panel live, so a point-only
  // steady-state frame means frozen cards even though nothing throws.
  const frames = await readFrames(BASE, 2, 9000);
  const steady = frames[1] || null;
  const hello = frames[0] || null;
  const contract = {
    frames: frames.length,
    hasSnapshot: !!(steady && steady.snapshot),
    hasPoint: !!(steady && steady.point),
    // The opening frame also carries the config block (version / pid / privilege
    // / power menu). A page that reloads into a restart handover can miss its
    // one-shot /api/snapshot request entirely, and without this it would render
    // the rest of the panel happily while the power row sat there with no menu.
    hasConfig: !!(hello && hello.config),
    // Not just the opening frame: a page that reconnects onto a replacement
    // process during a dashboard-initiated restart can attach before the new
    // server has sampled once, so its "opening" frame may be a keepalive and the
    // first real data arrives mid-stream. Config therefore rides on every frame;
    // a steady-state frame without it means the power row can still go menu-less
    // and look like it disappeared.
    steadyHasConfig: !!(steady && steady.config),
    hasPowerMenu: !!(hello && hello.config &&
      (hello.config.power_presets || []).length),
  };
  const html = fs.readFileSync(path.join(FRONTEND, 'index.html'), 'utf8');
  const script = fs.readFileSync(path.join(FRONTEND, 'app.js'), 'utf8');
  const i18nScript = fs.readFileSync(path.join(FRONTEND, 'i18n.js'), 'utf8');
  const vars = cssVariables(fs.readFileSync(path.join(FRONTEND, 'style.css'), 'utf8'));

  const dom = new JSDOM(html, {
    url: BASE + '/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  const doc = win.document;

  const errors = [];
  win.addEventListener('error', function (event) {
    errors.push(String(event.message || event.error));
  });

  // --- canvas stub, recording what the chart engine actually drew
  const paint = { strokes: 0, fills: 0, texts: [], fillStyles: [] };
  win.HTMLCanvasElement.prototype.getContext = function () {
    const canvas = this;
    const ctx = {
      measureText: function (t) { return { width: String(t).length * 6 }; },
      fillText: function (t) { paint.texts.push(String(t)); },
      stroke: function () { paint.strokes += 1; },
      fill: function () {
        paint.fills += 1;
        paint.fillStyles.push(ctx.fillStyle);
        // A curve that fills nothing is the failure the user reported: the old
        // code only painted the per-column high/low band, which on a flat
        // series is a few pixels and reads as a lonely line.
        if (ctx.fillStyle && ctx.fillStyle._stops) canvas._areaFill = true;
      },
      setTransform: function () {}, clearRect: function () {}, beginPath: function () {},
      closePath: function () {}, moveTo: function () {}, lineTo: function () {},
      strokeRect: function () {}, fillRect: function () {}, arc: function () {},
      quadraticCurveTo: function () {}, save: function () {}, restore: function () {},
      setLineDash: function () {},
      createLinearGradient: function () {
        // A real gradient, recorded: the assertion can tell the area fill from
        // the solid-colour fallback the stub would otherwise accept.
        const stops = [];
        return { addColorStop: function (pos, col) { stops.push([pos, col]); },
          _stops: stops };
      },
    };
    return ctx;
  };

  const realComputed = win.getComputedStyle.bind(win);
  win.getComputedStyle = function (element) {
    if (element === doc.documentElement) {
      return { getPropertyValue: function (name) { return vars[name] || ''; } };
    }
    return realComputed(element);
  };

  if (!win.CSS) win.CSS = {};
  if (!win.CSS.escape) {
    win.CSS.escape = function (value) {
      return String(value).replace(/[^a-zA-Z0-9_-]/g, function (c) { return '\\' + c; });
    };
  }

  let streamUrl = null;
  let stream = null;
  win.EventSource = function (url) {
    streamUrl = url;
    this.onmessage = null;
    this.onerror = null;
    this.onopen = null;
    stream = this;
  };

  win.fetch = function () {
    return Promise.resolve({ json: function () { return Promise.resolve(payload); } });
  };

  // RC_BREAK_HANDOVER=1 strips the client half of the restart-handover fix from
  // the script text before it runs, so the check below can be shown to actually
  // bite rather than sit there green forever. A page-level fallback used to be
  // un-provable otherwise; an assertion that cannot fail is worth nothing.
  let appScript = script;
  if (process.env.RC_BREAK_HANDOVER) {
    const needle = 'if (message.config) { S.config = message.config; touched = true; }';
    if (appScript.indexOf(needle) < 0) {
      throw new Error('RC_BREAK_HANDOVER: 在 app.js 里找不到要拆掉的配置回灌语句，检查已经改名了');
    }
    appScript = appScript.replace(needle, '/* sabotaged for the negative control */');
  }
  // RC_BREAK_GPU_PICK=1 pins every watts button to card 0, which is the exact
  // failure the 换卡 check is meant to catch: the chip lights up, the menu
  // changes, and the write still lands on the primary card.  (Breaking the
  // state write instead proves nothing -- the choice is persisted to
  // localStorage and read back on the very next render.)
  if (process.env.RC_BREAK_GPU_PICK) {
    const needle = 'data-index="\' + state.index + \'"';
    if (appScript.indexOf(needle) < 0) {
      throw new Error('RC_BREAK_GPU_PICK: 在 app.js 里找不到按钮的 data-index 写入，检查已经改名了');
    }
    appScript = appScript.replace(needle, 'data-index="0"');
  }

  win.eval(i18nScript);
  win.eval(appScript + '\nwindow.renderEndpointsForTest = renderEndpoints;' +
    '\nwindow.appendPointForTest = appendPoint;' +
    // Read-only probe: the same row rendered for a process without admin
    // rights.  The watts buttons must all disable, while the card selector
    // stays usable -- on a read-only dashboard the limits of every card are
    // still worth reading, so switching cards is not a write.
    '\nwindow.powerReadOnlyProbe = function () {' +
    '  var real = S.config;' +
    '  var copy = JSON.parse(JSON.stringify(real || {}));' +
    '  copy.elevated = false;' +
    '  S.config = copy;' +
    '  renderPowerControl(S.snapshot || {});' +
    '  var box = document.getElementById("power-control");' +
    '  var out = { buttons: 0, disabled: true, chips: 0, chipsEnabled: true,' +
    '    hint: false };' +
    '  if (box) {' +
    '    var btns = box.querySelectorAll("button[data-watts]");' +
    '    out.buttons = btns.length;' +
    '    out.disabled = Array.prototype.every.call(btns, function (b) {' +
    '      return b.disabled; });' +
    '    var chips = box.querySelectorAll("button[data-power-gpu]");' +
    '    out.chips = chips.length;' +
    '    out.chipsEnabled = Array.prototype.every.call(chips, function (b) {' +
    '      return !b.disabled; });' +
    '    out.hint = !!box.querySelector(".pw-hint, .pw-lock");' +
    '  }' +
    '  S.config = real;' +
    '  renderPowerControl(S.snapshot || {});' +
    '  return out;' +
    '};');
  await new Promise(function (resolve) { setTimeout(resolve, 60); });

  // ------------------------------------------------------------------ report

  const lines = [];
  function say(text) { lines.push(text); }
  const text = function (el) { return (el && el.textContent || '').replace(/\s+/g, ' ').trim(); };

  // Switching between two already-loaded providers changes only the current
  // source marker. It must invalidate the DOM even when model data is identical.
  const routingFixture = {
    current_endpoint_id: 'second',
    endpoints: ['first', 'second'].map(function (id, i) {
      return { id: id, label: id, up: true, base_url: 'http://localhost:' + (9000 + i),
        models: [{ id: 'model-' + id, loaded: true, slots: [] }] };
    }),
  };
  win.renderEndpointsForTest(routingFixture);
  const selected = function () {
    const card = doc.querySelector('#endpoints .is-live');
    return card && card.dataset.endpoint;
  };
  const selectedSecond = selected() === 'second';
  routingFixture.current_endpoint_id = 'first';
  win.renderEndpointsForTest(routingFixture);
  const switchedFirst = selected() === 'first';
  routingFixture.current_endpoint_id = 'unavailable';
  win.renderEndpointsForTest(routingFixture);
  const noFalseCurrent = selected() === null;
  const routingOk = selectedSecond && switchedFirst && noFalseCurrent;

  // The empty card stopped explaining itself (user request 2026-10-28).  A live
  // tracker that found nothing used to print "未找到当前模型：<reason>；已询问
  // <address>" under the fallback line: a reason that restated "nothing loaded",
  // plus a port Hermes re-rolls on every restart.  Pin the silence -- the
  // fallback sentence stays, neither the reason nor the address comes back.
  win.renderEndpointsForTest({
    current_endpoint_id: null,
    endpoints: [{
      id: 'hermes', label: 'Hermes', up: false, base_url: null,
      models: [], error: 'no active model', live: true,
      log_reason: 'router unreachable', router_url: 'http://127.0.0.1:47831',
      log_path: 'D:\\AI\\hermes\\logs\\llama-server.log', covered_by: '',
    }],
  });
  const emptyText = text(doc.querySelector('#endpoints'));
  const silentOk = emptyText.indexOf('未找到当前模型') < 0 &&
    emptyText.indexOf('已询问') < 0 &&
    emptyText.indexOf('47831') < 0 &&
    emptyText.indexOf('当前没有已加载的模型') >= 0;

  win.renderEndpointsForTest(payload.snapshot);

  // The live payload is what the user actually sees, so the per-slot section has
  // to be checked against it and not only against the fixture below: a loaded
  // model whose slot host renders neither rows nor an explanation is exactly the
  // "the panel lost the whole section" report, and a fixture-only check walks
  // straight past it.
  const liveHosts = Array.prototype.map.call(
    doc.querySelectorAll('[data-role="slots"]'), function (host) {
      return {
        rows: host.querySelectorAll('.slot-row').length,
        html: host.innerHTML.length,
        note: text(host.querySelector('.slot-none')),
      };
    });
  const liveLoaded = (payload.snapshot.endpoints || []).reduce(function (sum, endpoint) {
    return sum + (endpoint.models || []).filter(function (m) { return m.loaded; }).length;
  }, 0);
  const liveSlotsOk = liveHosts.length >= liveLoaded && liveHosts.every(function (h) {
    return h.rows > 0 || h.html > 0;
  });

  // --- slot detail: the one section the live snapshot may leave empty, so it
  // gets a fixture of its own.  Both slot shapes Strata reports have to render
  // without throwing: a busy slot (state/tok_s/elapsed_s present) and an idle
  // one (held_tokens only, every other field null).  A fixture that only ever
  // carries busy slots would let the idle path rot unnoticed -- which is
  // exactly the state the panel spends most of its time in.
  const slotFixture = {
    current_endpoint_id: 'strata',
    endpoints: [{
      id: 'strata', label: 'Strata', up: true, base_url: 'http://127.0.0.1:8200',
      models: [{
        id: 'slot-fixture', loaded: true, n_ctx: 524288,
        metrics: { counters: {} },
        slots: [
          { id: 0, n_ctx: 524288, is_processing: true, state: 'decoding',
            n_prompt_tokens: 36287, n_decoded: 1582, ctx_used: 37869,
            ctx_ratio: 0.0722, tok_s: 1498.3, elapsed_s: 1.4,
            prefill_tok_s: null, kv_hit: 0.9312 },
          { id: 1, n_ctx: 524288, is_processing: true, state: 'reading',
            n_prompt_tokens: 67489, n_decoded: 0, ctx_used: 67489,
            ctx_ratio: 0.1287, tok_s: null, elapsed_s: 1.1,
            prefill_tok_s: 1191.8, kv_hit: 0.8871 },
          // A near-empty slot: 833 of 524288 tokens is 0.2 %, which is the
          // case that used to draw an invisible rail and read as "no data".
          { id: 2, n_ctx: 524288, is_processing: false, state: 'idle',
            n_prompt_tokens: null, n_decoded: null, ctx_used: 833,
            ctx_ratio: 0.0016, tok_s: null, elapsed_s: null,
            prefill_tok_s: null, kv_hit: null },
        ],
      }],
    }],
  };
  const slotErrorsBefore = errors.length;
  win.renderEndpointsForTest(slotFixture);
  // Re-render so the slot series have more than one sample: a canvas that has
  // never been drawn reports count 0 and would pass a check meant to prove the
  // trend is actually wired up.  All six keys go in, because the panel only
  // pushes what the hub flattened -- a fixture that seeds one key would leave
  // the other five curves empty and prove nothing about them.
  slotFixture.endpoints[0].models[0].slots[0].n_decoded = 1900;
  slotFixture.endpoints[0].models[0].slots[0].tok_s = 1510.5;
  win.appendPointForTest({ ts: Math.floor(Date.now() / 1000) + 5, values: {
    'strata/slot-fixture.slot0.ctx': 37869,
    'strata/slot-fixture.slot0.ratio': 0.0722,
    'strata/slot-fixture.slot0.decoded': 1900,
    'strata/slot-fixture.slot0.tok_s': 1510.5,
    'strata/slot-fixture.slot0.prefill': 1191.8,
    'strata/slot-fixture.slot0.kv': 0.9312,
  } });
  win.renderEndpointsForTest(slotFixture);

  const SLOT_KEYS = ['decoded', 'tok_s', 'prefill', 'ctx', 'ratio', 'kv'];
  const slotFold = doc.querySelector('.slot-fold');
  const slotRows = doc.querySelectorAll('.slot-row');
  const busyRow = slotRows[0];
  const readRow = slotRows[1];
  const idleRow = slotRows[2];
  const slotCard = function (row, key) {
    return row && row.querySelector('[data-card="' + key + '"]');
  };
  const slotValue = function (row, key) {
    const card = slotCard(row, key);
    return card ? text(card.querySelector('.card-value')) : null;
  };
  const railOf = function (row, key) {
    const fill = slotCard(row, key) && slotCard(row, key).querySelector('.bar > i');
    if (!fill) return null;
    // Horizontal rails paint a width, vertical ones a height; slot cards are
    // horizontal since 2026-10-19, the fallback keeps the helper honest.
    return fill.style.width || fill.style.height;
  };
  const hasCanvas = function (row, key) {
    const card = slotCard(row, key);
    return !!(card && card.querySelector('canvas.spark'));
  };
  // The fold leads open: the per-slot breakdown is what the user comes to the
  // panel for, and asking for a click before it appears is a click too many.
  const foldOpen = !!(slotFold && slotFold.open);
  // The six cards carry the headline cards' names wherever the engine can give
  // a per-slot value, and the row is addressed as "slot N".  These labels were
  // an explicit request, so they are asserted rather than assumed to stick.
  const EXPECTED_LABELS = ['已生成', '生成速度', 'Prefill 速度', '上下文',
    '上下文占比', 'KV 缓存命中'];
  const labelsOf = function (row) {
    return SLOT_KEYS.map(function (k) {
      const card = slotCard(row, k);
      return card ? text(card.querySelector('.card-label')) : null;
    });
  };
  const labelsOk = busyRow && labelsOf(busyRow).join('|') === EXPECTED_LABELS.join('|');
  const slotIdOk = busyRow && text(busyRow.querySelector('.slot-id')) === 'slot 0';
  // 2026-10-19 layout: no standalone title row — the slot's id + engine state
  // ride INSIDE the leading 已生成 card (first row), and that card is the
  // row's first card.  A leftover .slot-title or a tag-less leading card
  // means the height-saving re-layout regressed.
  const firstCard = busyRow && busyRow.querySelector('.slot-cards .card');
  const tagInside = !!(firstCard &&
    firstCard.getAttribute('data-card') === 'decoded' &&
    firstCard.querySelector('.card-tag') &&
    text(firstCard.querySelector('.card-tag')).indexOf('slot 0') === 0 &&
    text(firstCard.querySelector('.card-tag')).indexOf('decoding') > 0);
  const noTitleRow = !!doc.querySelector('.slot-row') &&
    !doc.querySelector('.slot-title');
  // Every slot card must carry the post-2026-10-19 anatomy: a horizontal
  // health bar, a label, a value -- and NO trend canvas (the user asked for
  // the curves gone).  A missing rail means paintCards never ran for this row.
  const anatomyOk = busyRow && SLOT_KEYS.every(function (key) {
    const card = slotCard(busyRow, key);
    return card && card.querySelector('.bar') && card.querySelector('.card-label') &&
      card.querySelector('.card-value') &&
      card.className.indexOf('bar-h') >= 0 &&
      !card.querySelector('canvas.spark');
  });
  // Rail-FIRST anatomy (user rework 2026-10-19 evening): row 1 is the health
  // bar (identity chip ahead of it on the leading card); row 2 packs name and
  // number together -- label left, value pinned right.  If .card-value ever
  // moves back onto the rail row this fails even though a glance still fits.
  const twoLineOk = busyRow && SLOT_KEYS.every(function (key) {
    const card = slotCard(busyRow, key);
    if (!card) return false;
    const rail = card.querySelector('.card-rail-row');
    const meta = card.querySelector('.card-meta-row');
    return !!rail && !!meta &&
      !!rail.querySelector('.bar > i') &&
      !rail.querySelector('.card-value') &&
      !!meta.querySelector('.card-label') && !!meta.querySelector('.card-value') &&
      // DOCUMENT_POSITION_FOLLOWING: the rail must come first in the DOM too.
      !!(rail.compareDocumentPosition(meta) & 4);
  });
  const busyOk = busyRow &&
    slotValue(busyRow, 'ctx') === '37,869tok' &&
    slotValue(busyRow, 'decoded') === '1,900tok' &&
    slotValue(busyRow, 'tok_s') === '1510.5t/s' &&
    slotValue(busyRow, 'kv') === '93.1%' &&
    text(busyRow.querySelector('.slot-state')) === 'decoding' &&
    busyRow.querySelector('.slot-state').className.indexOf('on') >= 0;
  // The reading slot owns the engine's one-at-a-time prefill rate.
  const readOk = readRow && slotValue(readRow, 'prefill') === '1192t/s';
  // An idle slot has held_tokens and nothing else: it must say so with "—"
  // rather than zeros, and its rail must not claim a reading.
  const idleOk = idleRow &&
    slotValue(idleRow, 'ctx') === '833tok' &&
    slotValue(idleRow, 'decoded') === '—' &&
    slotValue(idleRow, 'tok_s') === '—' &&
    slotValue(idleRow, 'prefill') === '—' &&
    slotValue(idleRow, 'kv') === '—' &&
    text(idleRow.querySelector('.slot-state')) === 'idle';
  const idleRailEmpty = idleRow && railOf(idleRow, 'tok_s') === '0%';
  // The visibility floor: this slot holds 833 of 524288 tokens -- 0.16%, which
  // is a tenth of a pixel of rail and used to read as an empty card.  The rail
  // must show, and the headline number must stay exact.
  const tinyRailVisible = idleRow &&
    parseFloat(railOf(idleRow, 'ratio')) >= 2 &&
    slotValue(idleRow, 'ratio') === '0.2%';
  // A busy slot well under the limit must not paint a full bar.
  const ratioRail = busyRow && railOf(busyRow, 'ratio');
  const ratioRailSane = !!ratioRail && parseFloat(ratioRail) > 2 && parseFloat(ratioRail) < 100;
  // No slot card may carry a trend canvas: the curves were removed on
  // 2026-10-19 at the user's request, and buildCards only omits the canvas
  // when the spec says spark: false -- a leftover means that regressed.
  const curvelessOk = SLOT_KEYS.every(function (key) { return !hasCanvas(busyRow, key); });
  const canvasLeftovers = SLOT_KEYS.filter(function (k) {
    return hasCanvas(busyRow, k);
  }).join('/') || '无';
  // The count sentence on the title line is gone (2026-10-19); the live strip
  // (累计均值 / prefill 均值 / 处理中 + state note) replaced it and has to
  // follow every frame, not the frame that built these rows -- a baked-in
  // string kept old numbers forever, which read as the panel inventing work.
  // So set requests_processing, re-render changing ONLY that field, and check
  // the chip moved both times.
  const liveStrip = function () {
    return text(doc.querySelector('.slot-fold [data-role="live"]'));
  };
  const stripInSummary = !!doc.querySelector('.slot-fold summary [data-role="live"]');
  const noCountLine = !doc.querySelector('[data-role="count"]');
  slotFixture.endpoints[0].models[0].metrics.requests_processing = 2;
  win.renderEndpointsForTest(slotFixture);
  const stripAtTwo = liveStrip();
  slotFixture.endpoints[0].models[0].metrics.requests_processing = 1;
  win.renderEndpointsForTest(slotFixture);
  const liveFollowsFrame = stripInSummary && noCountLine &&
    stripAtTwo.indexOf('处理中2请求') >= 0 &&
    liveStrip().indexOf('处理中1请求') >= 0;

  const slotOk = foldOpen && labelsOk && slotIdOk && tagInside && noTitleRow &&
    anatomyOk && twoLineOk && busyOk && readOk &&
    idleOk && idleRailEmpty && tinyRailVisible && ratioRailSane && curvelessOk &&
    liveFollowsFrame && errors.length === slotErrorsBefore;
  say('slot 明细: ' + (slotOk ? '通过' : '失败') +
    ' | 行 ' + slotRows.length +
    ' | 默认展开 ' + (foldOpen ? '✓' : '✗') +
    ' | 标签 ' + (labelsOk ? '✓' : '✗ ' + labelsOf(busyRow).join('/')) +
    ' | slot id ' + (slotIdOk ? '✓' : '✗') +
    ' | 身份卡首 ' + (tagInside ? '✓' : '✗') +
    ' | 无小标题行 ' + (noTitleRow ? '✓' : '✗') +
    ' | 结构 ' + (anatomyOk ? '✓' : '✗') +
    ' | 血条在上名数同行 ' + (twoLineOk ? '✓' : '✗') +
    ' | 忙碌槽 ' + (busyOk ? '✓' : '✗') +
    ' | 读入槽 prefill ' + (readOk ? '✓' : '✗') +
    ' | 空闲槽 "—" ' + (idleOk ? '✓' : '✗') +
    ' | 空闲血条空 ' + (idleRailEmpty ? '✓' : '✗') +
    ' | 0.2% 血条可见 ' + (tinyRailVisible ? '✓' : '✗') +
    ' | 曲线已移除 ' + (curvelessOk ? '✓' : '✗ 残留 ' + canvasLeftovers) +
    ' | 标题行活区跟帧 ' + (liveFollowsFrame ? '✓' : '✗ 停在「' + stripAtTwo + '」'));
  if (busyRow) {
    say('   忙碌槽 0: ' + SLOT_KEYS
      .map(function (k) { return text(slotCard(busyRow, k).querySelector('.card-label')) +
        '=' + slotValue(busyRow, k); }).join(' | ') +
      ' | 上下文占比血条 ' + ratioRail);
  }
  if (idleRow) {
    say('   空闲槽 2: ' + SLOT_KEYS
      .map(function (k) { return text(slotCard(idleRow, k).querySelector('.card-label')) +
        '=' + slotValue(idleRow, k) + '(' + railOf(idleRow, k) + ')'; }).join(' | '));
  }
  win.renderEndpointsForTest(payload.snapshot);

  // A lone request is not booked against a numbered slot by Strata's batch path,
  // so every row legitimately says "idle" while the headline cards show the
  // engine generating.  That looked like a broken scrape, so the section now has
  // to say what it means -- check the sentence appears only in that state.
  const soloFixture = {
    current_endpoint_id: 'strata',
    endpoints: [{
      id: 'strata', label: 'Strata (单请求通道)', up: true, base_url: 'http://127.0.0.1:8200',
      models: [{
        id: 'solo-fixture', loaded: true, n_ctx: 307200, total_slots: 2,
        metrics: { counters: {}, requests_processing: 1 },
        live_state: { state: 'generating', phase: 'thinking', running: 1 },
        slots: [
          { id: 0, n_ctx: 307200, is_processing: false, state: 'idle', ctx_used: 371,
            ctx_ratio: 0.0012, tok_s: null, prefill_tok_s: null, kv_hit: null },
          { id: 1, n_ctx: 307200, is_processing: false, state: 'idle', ctx_used: 108020,
            ctx_ratio: 0.3516, tok_s: null, prefill_tok_s: null, kv_hit: null },
        ],
      }],
    }],
  };
  win.renderEndpointsForTest(soloFixture);
  // Since 2026-10-19 the explanation lives only on the idle state chip --
  // the count sentence that used to carry it in the title line was removed.
  const soloStateEl = doc.querySelector('.slot-row .slot-state');
  const soloTitle = (soloStateEl && soloStateEl.title) || '';
  const soloOk = soloTitle.length > 40 &&
    !doc.querySelector('[data-role="count"]') &&
    text(doc.querySelector('.slot-fold [data-role="live"]')).indexOf('处理中1请求') >= 0;
  say('单请求通道时解释 idle: ' + (soloOk ? '通过' : '失败') +
    ' | 状态位tooltip ' + (soloTitle ? soloTitle.slice(0, 20) + '…' : '（无）'));
  // ...and it must stop explaining once the engine is quiet: same rows, same
  // ids, one field changed. A leftover tooltip describes a state that ended.
  soloFixture.endpoints[0].models[0].live_state.running = 0;
  win.renderEndpointsForTest(soloFixture);
  const settledState = doc.querySelector('.slot-row .slot-state');
  const soloClearsOk = !!settledState && !settledState.title &&
    text(settledState) === 'idle';
  say('引擎安静后撤掉解释: ' + (soloClearsOk ? '通过' : '失败') +
    ' | ' + (settledState ? text(settledState) + (settledState.title ? ' [标题残留]' : '') : '（没有状态位）'));

  // The other half of the same trap: when the engine gives no rows at all -- no
  // /slots, or Strata with live.slots missing -- the section used to clear its
  // host and disappear without a trace.  Now it has to say why, and say it with
  // the count the config asked for whenever the model carries one.
  const quietFixture = JSON.parse(JSON.stringify(slotFixture));
  quietFixture.endpoints[0].models[0].slots = [];
  quietFixture.endpoints[0].models[0].total_slots = 3;
  delete quietFixture.endpoints[0].models[0].n_ctx;
  quietFixture.endpoints[0].label = 'Strata (无逐槽上报)';
  const quietErrorsBefore = errors.length;
  win.renderEndpointsForTest(quietFixture);
  const quietHosts = Array.prototype.map.call(
    doc.querySelectorAll('[data-role="slots"]'), function (host) {
      return text(host.querySelector('.empty'));
    });
  const quietNote = quietHosts.filter(Boolean)[0] || '';
  const quietOk = !!quietNote && quietNote.indexOf('3') >= 0 &&
    !doc.querySelector('.slot-row') && errors.length === quietErrorsBefore;
  say('无逐槽上报时: ' + (quietOk ? '通过' : '失败') + ' | ' + (quietNote || '（空白，什么都没写）'));
  // Back to what is really running: every report below reads this DOM.
  win.renderEndpointsForTest(payload.snapshot);

  say('当前模型来源切换: ' + (routingOk ? '通过' : '失败'));
  say('空卡片静默: 无原因行/无地址 ' + (silentOk ? '✓' : '✗ 「' + emptyText + '」') +
    (silentOk ? ' — 通过 ✓' : ' — 失败 ✗'));
  say('实时 slot 区块: ' + liveHosts.map(function (h) {
    return h.rows + ' 行' + (h.note ? ' / 说明「' + h.note + '」' : '');
  }).join(' , ') + ' （已加载模型 ' + liveLoaded + ' 个，宿主 ' + liveHosts.length + ' 个）');

  say('错误: ' + (errors.length ? errors.join(' | ') : '无'));
  say('SSE 已连接: ' + (streamUrl || '未连接'));
  say('每帧带配置: 开场 ' + (contract.hasConfig ? '✓' : '✗') +
    ' / 稳态 ' + (contract.steadyHasConfig ? '✓' : '✗（重启交接后功率条会丢掉档位菜单）') +
    ' | 档位菜单: ' + (contract.hasPowerMenu ? '有' : '空'));
  say('流帧契约: ' + contract.frames + ' 帧' +
    (contract.frames >= 2
      ? '，第 2 帧 ' + (contract.hasSnapshot ? '含 snapshot ✓' : '缺 snapshot ✗ 卡片会冻结') +
        ' / ' + (contract.hasPoint ? '含 point ✓' : '缺 point ✗ 曲线不会动')
      : '（帧数不足，无法判断）'));
  say('主题: ' + doc.documentElement.dataset.theme);
  // The header badge is the only place the running release is visible to a
  // user, and it is filled from the server rather than from the page.  Checking
  // it here means a version that never arrives -- or a badge wired to a stale
  // hard-coded string -- shows up as a failed smoke test instead of a shrug.
  const versionBadge = doc.getElementById('version');
  const badgeText = text(versionBadge);
  const serverVersion = ((payload.config || {}).version) || '';
  say('版本徽章: ' + (badgeText || '（空）') +
    (serverVersion && badgeText === 'v' + serverVersion
      ? ' ✓ 与服务端 config.version 一致'
      : ' ✗ 服务端下发 "' + serverVersion + '"，徽章却是 "' + badgeText + '"'));
  say('页面 meta: ' + text(doc.getElementById('meta')));

  // --------------------------------------------------------- live update check
  // A pushed frame has to move the *numbers*, not only the charts.  This
  // harness used to stub EventSource and never push anything, so a stream that
  // carried only the flattened point -- leaving every card frozen while the
  // curves kept moving -- went unnoticed for a whole round.  Push one frame
  // and diff the DOM.
  // The ledger is a read-only panel too, so it answers to the same frame
  // contract as the cards: a pushed frame has to move its numbers, not only
  // the charts.  Every container is in the diff, so a tier card or detail row
  // that freezes is caught the same way a frozen stat card is.
  const ledgerText = function () {
    return ['token-stats', 'token-tiers', 'token-combos', 'token-days']
      .map(function (id) {
        const el = doc.getElementById(id);
        return el ? text(el) : '';
      }).join(' | ');
  };

  const live = { pushed: false, cards: 'n/a', history: 'n/a' };

  // 能耗面板那条功率曲线必须是「各卡之和」，不能只画一张卡（2026-11-15：卡片
  // 383 W，曲线只有 92 W —— drawSpark 写死了 gpu0.power）。能耗卡上的「显卡
  // 功率」和曲线末值出自同一帧，所以两者必须相等；少画一张卡就差出一倍。
  // Sampled here, before the pushed frame, so neither side has been overwritten.
  const powerSum = (function () {
    const canvas = doc.getElementById('energy-power-line');
    const stat = doc.querySelector('#energy-cards .stat .stat-value');
    if (!canvas || !canvas._spark || !stat) return { ok: true, note: '面板未挂载，跳过' };
    const values = canvas._spark.values || [];
    let curve = null;
    for (let i = values.length - 1; i >= 0; i -= 1) {
      if (typeof values[i] === 'number' && isFinite(values[i])) { curve = values[i]; break; }
    }
    const shown = parseFloat(String(text(stat)).replace(/[^0-9.]/g, ''));
    if (curve === null || !isFinite(shown)) return { ok: true, note: '无功率数据，跳过' };
    return {
      ok: Math.abs(curve - shown) <= 1.5,
      note: '曲线末值 ' + curve.toFixed(1) + ' W / 能耗卡 ' + shown.toFixed(0) + ' W',
    };
  })();

  if (stream) {
    const cardText = function () {
      return Array.prototype.map.call(
        doc.querySelectorAll('#sys .card, .endpoint .grid .card'),
        function (card) {
          return text(card.querySelector('.card-label')) + '=' +
            text(card.querySelector('.card-value'));
        }).join(' | ');
    };
    const pointsOf = function () {
      // The footer line that used to print "曲线历史 N / 900 点" is gone, so
      // read the retained length straight off a system card's spark payload:
      // drawSpark parks the raw series on the canvas on every tick, and every
      // series stays aligned with the shared timestamps.
      const canvas = doc.querySelector('#sys canvas');
      if (!canvas || !canvas._spark) return null;
      return (canvas._spark.values || []).length || null;
    };

    const before = cardText();
    const pointsBefore = pointsOf();
    const ledgerBefore = ledgerText();

    const frame = JSON.parse(JSON.stringify(payload.snapshot));
    if (frame.gpu && frame.gpu.gpus && frame.gpu.gpus.length) {
      frame.gpu.gpus[0].util_pct = 42;
      frame.gpu.gpus[0].temp_c = 63;
      frame.gpu.gpus[0].power_w = 512;
    }
    if (frame.system && frame.system.cpu) frame.system.cpu.load_pct = 37.5;
    live.ledgerPatched = !!(frame.stats && frame.stats.totals);
    if (live.ledgerPatched) {
      frame.stats.totals.predicted_tokens =
        (Number(frame.stats.totals.predicted_tokens) || 0) + 1234567;
    }
    // Move one figure in each of the newer containers as well, so the diff
    // covers the tier card and the detail row rather than only the stat grid.
    ['tiers', 'combos'].forEach(function (name) {
      const list = frame.stats && frame.stats[name];
      if (Array.isArray(list) && list.length) {
        list[0].predicted_tokens =
          (Number(list[0].predicted_tokens) || 0) + 890123;
      }
    });
    const stamps = (payload.history && payload.history.timestamps) || [];
    const newest = Math.max.apply(null, stamps.concat([payload.snapshot.ts || 0]));
    frame.ts = newest + 2;
    // The page is left showing THIS frame, so the meter check below must read
    // its expectations from it rather than from the untouched payload.
    live.frame = frame;

    stream.onmessage({ data: JSON.stringify({
      snapshot: frame,
      point: { ts: frame.ts, values: {} },
    }) });
    live.pushed = true;

    const after = cardText();
    const pointsAfter = pointsOf();
    live.changed = before !== after;
    live.ledgerChanged = ledgerBefore !== ledgerText();
    live.ledger = !live.ledgerPatched ? '本次快照无 stats，跳过'
      : (live.ledgerChanged ? '已跟随更新' : '未变化（数字被冻结）');
    live.before = before;
    live.after = after;
    live.cards = live.changed ? '已跟随更新' : '未变化（数字被冻结）';
    live.history = (pointsBefore !== null && pointsAfter !== null)
      ? (pointsAfter === pointsBefore + 1
          ? '曲线点数 +1'
          : '未推进（' + pointsBefore + ' → ' + pointsAfter + '）')
      : '无法判断';
  }

  say('');
  say('—— 推帧更新（SSE 路径）——');
  say('  推帧: ' + (live.pushed ? '已推送一帧（GPU util=42 temp=63 power=512）' : '未创建 EventSource'));
  say('  卡片数字: ' + live.cards);
  if (live.after) {
    say('    前: ' + String(live.before).slice(0, 150));
    say('    后: ' + String(live.after).slice(0, 150));
  }
  say('  历史曲线: ' + live.history);
  say('  账本数字: ' + (live.ledger || 'n/a'));

  say('');
  say('—— 卡片 ——');
  const grids = [
    ['系统', '#sys'],
    // The per-slot breakdown reuses .grid.compact for its own six-card rows, so
    // scope this to the model's headline grid (direct child of .model), which
    // is the only one carrying a spark canvas.
    ['推理', '.endpoint .model > .grid'],
  ];
  grids.forEach(function (entry) {
    const cards = doc.querySelectorAll(entry[1] + ' .card');
    say(entry[0] + ' 组：' + cards.length + ' 张卡');
    cards.forEach(function (card) {
      const label = text(card.querySelector('.card-label'));
      const value = text(card.querySelector('.card-value'));
      const foot = text(card.querySelector('.card-foot'));
      const hidden = card.querySelector('.card-visual').className;
      const canvas = card.querySelector('canvas.spark');
      const geom = canvas && canvas._geom;
      say('   ' + label + ' = ' + value + ' | ' + foot +
        ' | 列数 ' + (geom ? geom.count : 0) + ' | ' + hidden);
    });
  });

  // 双卡仪表 (2026-11-15): the two GPU rows draw their four metrics as rings.
  // The check that matters is the anatomy, because a ring can look perfectly
  // healthy while ignoring the reading: each card must carry a gauge, must NOT
  // carry the curve or the left rail it replaced, and -- where the payload gives
  // us the same number -- the arc must match it.  A card that silently fell back
  // to a trend card fails here instead of showing up as "looks fine" on screen.
  const meters = { rows: 0, bad: [], lines: [] };
  const gpuRows = Array.prototype.slice.call(
    doc.querySelectorAll('#sys .sys-row[data-row^="gpu"]'));
  meters.rows = gpuRows.length;
  const gpuPayload = ((live.frame || payload.snapshot).gpu || {}).gpus || [];
  const round2 = function (v) { return Math.round(v * 100) / 100; };
  gpuRows.forEach(function (row, position) {
    const gpu = gpuPayload[position] || {};
    // The same denominators the collector hands the card: 0-100% for util and
    // memory, 30-90°C for temperature, 0-wall for power.
    const ceiling = typeof gpu.power_requested_w === 'number' ? gpu.power_requested_w
      : (typeof gpu.power_enforced_w === 'number' ? gpu.power_enforced_w : null);
    // Clamped the way the ring clamps: this harness pushes power_w = 512 at a
    // 300 W wall on purpose, and a saturated ring is the correct answer there.
    const clamp = function (v) { return Math.max(0, Math.min(100, v)); };
    const expect = {
      util: typeof gpu.util_pct === 'number' ? clamp(gpu.util_pct) : null,
      mem: typeof gpu.mem_ratio === 'number' ? clamp(gpu.mem_ratio * 100) : null,
      temp: typeof gpu.temp_c === 'number' ? clamp((gpu.temp_c - 30) / 60 * 100) : null,
      power: (typeof gpu.power_w === 'number' && ceiling) ? clamp(gpu.power_w / ceiling * 100) : null,
    };
    const bits = [];
    ['util', 'mem', 'temp', 'power'].forEach(function (key) {
      const card = row.querySelector('[data-card="' + key + '"]');
      const label = card ? text(card.querySelector('.card-label')) : key;
      const gauge = card && card.querySelector('[data-role="gauge"]');
      const pct = gauge ? parseFloat(gauge.style.getPropertyValue('--gauge-pct')) : NaN;
      const trend = !!(card && card.querySelector('canvas.spark'));
      const rail = !!(card && card.querySelector('.bar'));
      const want = expect[key];
      const drift = (want === null || isNaN(pct)) ? null : Math.abs(pct - want);
      const ok = !!gauge && !trend && !rail && (drift === null || drift <= 1.5);
      if (!ok) meters.bad.push(label);
      bits.push(label + '=' + (isNaN(pct) ? '无环' : round2(pct) + '%') +
        (trend ? ' 有曲线✗' : '') + (rail ? ' 有血条✗' : '') +
        (drift !== null && drift > 1.5 ? ' 读数不符✗(' + round2(want) + '%)' : ''));
    });
    meters.lines.push('GPU' + position + ': ' + bits.join(' · '));
  });

  say('');
  say('—— 双卡仪表 ——');
  if (meters.rows) {
    meters.lines.forEach(function (line) { say('  ' + line); });
    say('  结论: ' + (meters.bad.length
      ? '✗ 有卡没变成仪表盘（' + meters.bad.join(', ') + '）'
      : '✓ ' + meters.rows + ' 行 × 4 张全是仪表盘，无曲线无血条，弧长与读数一致'));
  } else {
    say('  没有显卡行（采集不可用？）');
  }

  say('');
  say('—— 模型 ——');
  // The live model's name/port/tags now lead the section as a single hero line,
  // so report that first; any additional models keep their own title row.
  const hero = doc.querySelector('.hero');
  if (hero) {
    say('  running 模型: ' + text(hero.querySelector('.hero-name')) +
      ' :' + text(hero.querySelector('.hero-port')) +
      ' | 标签: ' + Array.prototype.map.call(hero.querySelectorAll('.tag'), text).join(' / '));
  }
  // Engine build annotations (2026-10-19 request): the live hero carries a
  // quiet line under the name ("Strata 0.1.45"), and every ledger row whose
  // source reports a build repeats it under the model name.  What is asserted
  // is agreement between payload and page in BOTH directions: no banner may
  // be invented for a source that does not report one, and a source that does
  // report one must not render silent.
  const verLine = doc.querySelector('.endpoint .engine-ver');
  const epsVer = (payload.snapshot.endpoints || []).filter(function (e) {
    return e.up && e.engine_version;
  });
  const verOk = (!!epsVer.length === !!verLine) &&
    (!epsVer.length || text(verLine).length > 3);
  say('引擎版本标注: ' + (verOk ? '通过' : '失败') +
    ' | hero「' + (text(verLine) || '（无）') + '」' +
    ' | 带版本的源 ' + (epsVer.map(function (e) {
      return e.id + '@' + e.engine_version;
    }).join(', ') || '（无）'));
  // Per-source pairing, not a strata-shaped universal: a ledger row can only
  // be annotated while its source is online reporting that build (rowVerHtml
  // keys the live version map by endpoint id).  The old check demanded every
  // historical strata row carry a version as soon as ANY source reported one,
  // which the engine swap made unsatisfiable -- basalt online, strata offline.
  // The still-asserted direction: a source that is online and reports a build
  // must not render its own ledger rows silent.
  const comboRows = Array.prototype.slice.call(
    doc.querySelectorAll('#token-combos tbody tr'));
  // The page names a row's source by the build booked with its tokens (see
  // sourceEngine in app.js), not by the endpoint id: one card handle can serve
  // several engines (`mc` was MegaCapybara on 11-05, basalt on 11-06), and
  // keying a row to the wrong one would book an engine's tokens under another.
  // The harness has to derive the name the same way or it asserts the bug.
  const sourceOf = function (row) {
    const weights = row.engine_versions;
    if (weights && typeof weights === 'object') {
      const byBrand = {};
      Object.keys(weights).forEach(function (build) {
        const brand = String(build || '').split(/[0-9\s]/)[0].trim();
        if (brand.length >= 3) {
          byBrand[brand] = (byBrand[brand] || 0) + Number(weights[build] || 0);
        }
      });
      const brands = Object.keys(byBrand).sort(function (a, b) {
        return byBrand[b] - byBrand[a] || (a < b ? -1 : 1);
      });
      if (brands.length) return brands.join('+');
    }
    const brand = String(row.engine_version || '').split(/[0-9\s]/)[0].trim();
    return brand.length >= 3 ? brand : (row.endpoint || '');
  };
  const rowVerMissing = [];
  epsVer.forEach(function (e) {
    const src = sourceOf({engine_version: e.engine_version, endpoint: e.id})
      .toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    comboRows.forEach(function (tr) {
      if (tr.querySelector('.src-' + src) && !tr.querySelector('.row-ver')) {
        rowVerMissing.push(src);
      }
    });
  });
  const rowVerOk = !rowVerMissing.length;
  // Second direction since the ledger stores the build with the row: every
  // payload combo that carries a booked engine_version must render it.
  // Matched per source by count -- the table is re-rendered from live frames
  // between the payload fetch and this assert, so index pairing is unsafe.
  const savedCombos = ((payload.snapshot.stats || {}).combos) || [];
  const wantBySrc = {};
  savedCombos.forEach(function (row) {
    if (row.engine_version) {
      const src = sourceOf(row).toLowerCase();
      wantBySrc[src] = (wantBySrc[src] || 0) + 1;
    }
  });
  const haveBySrc = {};
  comboRows.forEach(function (tr) {
    if (!tr.querySelector('.row-ver')) return;
    const chip = tr.querySelector('.src-tag');
    const src = chip
      ? String(chip.textContent).replace(/\/+$/, '').toLowerCase() : '';
    haveBySrc[src] = (haveBySrc[src] || 0) + 1;
  });
  const savedMissing = Object.keys(wantBySrc)
    .filter(function (src) { return (haveBySrc[src] || 0) < wantBySrc[src]; })
    .map(function (src) {
      return src + ' 缺 ' + (wantBySrc[src] - (haveBySrc[src] || 0)) + ' 行';
    });
  say('账本行版本小字: ' + ((rowVerOk && !savedMissing.length) ? '通过' : '失败') +
    ' | 在线缺标源 ' + (rowVerMissing.join(', ') || '无') +
    ' | 存档缺标 ' + (savedMissing.join(', ') || '无') +
    ' | 带小字 ' + doc.querySelectorAll('#token-combos tbody .row-ver').length);
  // The TOP-3 rankings name a row by the builds BOOKED into its bucket.
  // v1.18 fixed the detail table but the model rows carried no build at all,
  // so the ranking printed the endpoint id `mc/` while the resident engine
  // behind that handle was basalt (user report 11-06: 「榜单清空后还是显示
  // mc」).  Pinned here: every rendered rank row whose saved ledger bucket
  // carries booked builds wears a chip equal to sourceOf -- never the bare
  // id.  Rows outside the TOP-3 cut simply do not render and are not held
  // to anything.
  const shortOf = function (id) {
    return String(id || 'model').split(/[\\/]/).pop().replace(/\.gguf$/i, '');
  };
  const rankSaved = ((((payload.snapshot.stats || {}).model_rows) || [])
    .filter(function (row) {
      return row.engine_versions && Object.keys(row.engine_versions).length;
    }));
  const rankBad = [];
  if (rankSaved.length) {
    const rankCells = [];
    ['#token-rank-output', '#token-rank-speed'].forEach(function (sel) {
      const box = doc.querySelector(sel);
      if (!box) return;
      box.querySelectorAll('tbody tr').forEach(function (tr) {
        const td = tr.querySelector('td:nth-child(2)');
        const chip = tr.querySelector('.src-tag');
        if (!td || !chip) return;
        const ver = td.querySelector('.row-ver');
        const name = text(td)
          .replace(text(chip), '')
          .replace(ver ? text(ver) : '', '').trim();
        rankCells.push({chip: text(chip).replace(/\/+$/, ''), name: name});
      });
    });
    rankSaved.forEach(function (row) {
      rankCells.filter(function (c) {
        return c.name === shortOf(row.model);
      }).forEach(function (c) {
        if (c.chip.toLowerCase() !== sourceOf(row).toLowerCase()) {
          rankBad.push(shortOf(row.model) + ' 署名「' + c.chip +
            '」应为「' + sourceOf(row) + '」');
        }
      });
    });
  }
  const rankOk = !rankBad.length;
  say('排行来源署名: ' + (rankOk ? '通过' : '失败') +
    ' | 带构建存档模型行 ' + rankSaved.length +
    (rankBad.length ? ' | ' + rankBad.join('; ') : ''));
  doc.querySelectorAll('.model').forEach(function (model) {
    const id = model.querySelector('.id');
    if (!id) return; // the hero model renders without a repeated title row
    say('  ' + text(id) + ' 标签: ' +
      Array.prototype.map.call(model.querySelectorAll('.tag'), text).join(' / '));
    const chips = model.querySelectorAll('.kv-item');
    say('  明细 ' + chips.length + ' 项: ' +
      Array.prototype.slice.call(chips, 0, 6).map(text).join(' · '));
    const alerts = model.querySelectorAll('.kv-item.alert');
    if (alerts.length) say('  告警: ' + Array.prototype.map.call(alerts, text).join(' | '));
  });
  const errBox = doc.querySelector('.err');
  if (errBox) say('  端点提示: [' + (errBox.className) + '] ' + text(errBox));

  say('');
  say('—— 档位开关位置（硬件遥测）——');
  // The control belongs next to the GPU readings it changes. Keep its location
  // and the wattage card explicit so a visual rearrangement cannot hide either.
  const tierBox = doc.getElementById('power-control');
  const tierInHardware = !!(tierBox && tierBox.closest('#resource-info .block-head'));
  const tierBtns = tierBox ? tierBox.querySelectorAll('button[data-watts]').length : 0;
  const wattsCard = doc.querySelector('#sys .card[data-card="power"] .card-value');
  const wattsText = wattsCard ? text(wattsCard) : '';
  const hdrOk = tierInHardware && tierBtns > 0 && /\d+W$/.test(wattsText);
  say('  ' + (hdrOk ? '通过' : '失败') + ' | 开关' +
    (tierInHardware ? '在硬件区标题旁 · ' + tierBtns + ' 个档位' : '不在硬件区') +
    ' | 功耗卡' + (/\d+W$/.test(wattsText) ? '在系统区 · ' + wattsText : '缺失或无数值[' + wattsText + ']'));

  say('');
  say('—— 功耗控制 ——');
  const powerBox = doc.getElementById('power-control');
  // The GPU selector is the one control whose failure is invisible in a
  // screenshot: wrong wiring looks exactly like right wiring until the wrong
  // card's limit changes.  So it is clicked, and the buttons are asked which
  // card they now address.
  let gpuPick = { chips: 0, switched: 'n/a', restored: 'n/a', multi: false };
  if (powerBox && powerBox.innerHTML) {
    const buttons = powerBox.querySelectorAll('button[data-watts]');
    const active = powerBox.querySelector('.pw-btn.on');
    if (buttons.length) {
      say('  档位按钮: ' + buttons.length + ' 个' +
        (active ? '，当前生效 ' + text(active) : '，无高亮'));
    } else {
      say('  档位按钮: 未提供（驱动不接受软件功耗墙）');
    }
    say('  状态区: ' + text(powerBox.querySelector('.pw-status')));
    say('  范围: ' + text(powerBox.querySelector('.pw-range')));
    say('  权限: ' + (powerBox.querySelector('.pw-hint') ? '只读' : '可写'));
    const hint = powerBox.querySelector('.pw-hint');
    if (hint) say('  只读提示: ' + text(hint));

    const chips = Array.prototype.slice.call(
      powerBox.querySelectorAll('button[data-power-gpu]'));
    gpuPick.chips = chips.length;
    if (chips.length) {
      say('  显卡选择: ' + chips.length + ' 张 · 当前 ' +
        text(powerBox.querySelector('.pw-gpu.on')));
      gpuPick.multi = chips.length > 1;
      if (gpuPick.multi) {
        const firstIndex = Number(chips[0].dataset.powerGpu);
        const target = chips[chips.length - 1];
        const targetIndex = Number(target.dataset.powerGpu);
        target.click();
        const after = Array.prototype.slice.call(
          powerBox.querySelectorAll('button[data-watts]'));
        const addressed = after.map(function (b) { return Number(b.dataset.index); });
        const lit = powerBox.querySelector('.pw-gpu.on');
        const allOne = addressed.length > 0 && addressed.every(function (i) {
          return i === targetIndex;
        });
        const chipMoved = !!lit && Number(lit.dataset.powerGpu) === targetIndex;
        gpuPick.switched = (allOne && chipMoved) ? '切到 GPU' + targetIndex
          : '未切换（按钮仍指向 ' + Array.from(new Set(addressed)).join(',')
            + '）';
        // Put it back: every check below reads the row this run started with.
        const back = powerBox.querySelector(
          'button[data-power-gpu="' + firstIndex + '"]');
        if (back) back.click();
        const restored = Array.prototype.slice.call(
          powerBox.querySelectorAll('button[data-watts]'));
        gpuPick.restored = restored.length && restored.every(function (b) {
          return Number(b.dataset.index) === firstIndex;
        }) ? '已复原 GPU' + firstIndex : '复原失败';
        gpuPick.ok = gpuPick.switched.indexOf('切到') === 0 &&
          gpuPick.restored.indexOf('已复原') === 0;
        say('  换卡: ' + gpuPick.switched + ' / ' + gpuPick.restored +
          (gpuPick.ok ? ' ✓ — 通过' : ' ✗ — 失败'));
      }
    }
  } else {
    say('  控制条未渲染（未提权或显卡不可用）');
  }

  // Degraded render: read-only, same row.  A disabled button that must not
  // exist is a bug the happy path cannot show, and neither can a selector that
  // greys out with it and takes the other card's numbers away.
  let readOnly = { ok: true, note: 'n/a' };
  if (win.powerReadOnlyProbe && powerBox && powerBox.innerHTML) {
    const probe = win.powerReadOnlyProbe();
    readOnly.ok = probe.disabled && probe.chipsEnabled && probe.hint;
    readOnly.note = probe.buttons + ' 个档位全禁用=' + probe.disabled +
      ' · 换卡可用=' + probe.chipsEnabled + ' · 提示=' + probe.hint;
    say('  只读降级: ' + readOnly.note + (readOnly.ok ? ' ✓' : ' ✗ — 失败'));
  }

  say('');
  say('—— 历史信息 ——');
  const statsGrid = doc.getElementById('token-stats');
  if (statsGrid && statsGrid.innerHTML) {
    statsGrid.querySelectorAll('.stat').forEach(function (cell) {
      say('  ' + text(cell.querySelector('.stat-label')) + ' = ' +
        text(cell.querySelector('.stat-value')) + ' | ' +
        text(cell.querySelector('.stat-foot')));
    });
    const noteBox = doc.getElementById('token-note');
    say('  说明: [' + (noteBox ? noteBox.className : '') + '] ' + text(noteBox));
    const tierCards = doc.querySelectorAll('#token-tiers .tier');
    const tierLine = function (card) {
      return text(card.querySelector('.tier-head')) + ' — ' +
        Array.prototype.map.call(card.querySelectorAll('.tier-item'), text)
          .join(' · ');
    };
    say('  档位归集: ' + (tierCards.length ? tierCards.length + ' 档' : '无'));
    Array.prototype.forEach.call(tierCards, function (card) {
      say('    ' + tierLine(card) + (card.className.indexOf('now') >= 0 ? ' [当前]' : ''));
    });
    const tierNote = doc.getElementById('token-tier-note');
    say('  档位说明: [' + (tierNote ? tierNote.className : '') + '] ' + text(tierNote));
    const comboRows = doc.querySelectorAll('#token-combos tbody tr');
    const comboHead = doc.querySelectorAll('#token-combos thead th');
    say('  明细表: ' + comboRows.length + ' 行 / ' +
      Array.prototype.map.call(comboHead, text).join(' | '));
    Array.prototype.slice.call(comboRows, 0, 3).forEach(function (row) {
      say('    ' + text(row));
    });
    const rows = doc.querySelectorAll('#token-days tbody tr');
    say('  近 7 天表: ' + rows.length + ' 行' +
      (rows.length ? '（最新 ' + text(rows[0]) + '）' : ''));
  } else {
    say('  未渲染（服务端没有上报 stats）');
  }

  // Degradation path: a frame reporting the ledger as unavailable has to say
  // so, not leave the section blank or keep stale numbers on screen.
  const degrade = { ran: false, ok: true, text: '' };
  if (stream && statsGrid && statsGrid.innerHTML) {
    const offFrame = JSON.parse(JSON.stringify(payload.snapshot));
    offFrame.stats = { available: false, error: 'disabled' };
    offFrame.ts = Number(offFrame.ts || 0) + 4;
    stream.onmessage({ data: JSON.stringify({
      snapshot: offFrame,
      point: { ts: offFrame.ts, values: {} },
    }) });
    degrade.ran = true;
    // The 未启用 reason lives in #token-note: the counter tiles themselves
    // are hidden (.ledger-off) rather than showing a dead tile, so a check
    // that reads only the four data containers would miss an honest empty
    // state and report it as a missing placeholder.
    degrade.text = ledgerText() + ' | ' + text(doc.getElementById('token-note'));
    degrade.placeholder = degrade.text.indexOf('未启用') >= 0;
    // Stale tier cards or detail rows left on screen after the ledger reports
    // itself unavailable would be a lie, not just a cosmetic leftover: the
    // numbers would still look like live totals.
    degrade.leaked =
      doc.querySelectorAll('#token-tiers .tier').length +
      doc.querySelectorAll('#token-combos tbody tr').length;
    degrade.ok = degrade.placeholder && !degrade.leaked;
    say('  降级渲染（stats.available=false）: ' +
      (degrade.placeholder ? '显示「未启用」✓' : '未显示占位 ✗') +
      (degrade.leaked ? ' / 残留 ' + degrade.leaked + ' 行 ✗'
                      : ' / 无残留 ✓'));
    // Restore the live figures so nothing after this reads a degraded panel.
    stream.onmessage({ data: JSON.stringify({
      snapshot: payload.snapshot,
      point: { ts: Number(payload.snapshot.ts || 0) + 6, values: {} },
    }) });
  }

  // The 清空数据 button in the 历史信息 head is the one destructive action on
  // the page, and its whole safety story is the two confirmations.  Assert the
  // button exists AND that the gate bites: cancelling at either stage must
  // send nothing, and only a double yes may POST.  An un-gated or single-yes
  // button -- wiping months of ledger history on one misclick -- fails here.
  say('');
  say('—— 清空数据按钮 ——');
  const resetGate = { exists: false, label: '', title: false, cancels: 0, posted: false, armed: false };
  const resetBtn = doc.getElementById('stats-reset-btn');
  if (resetBtn) {
    resetGate.exists = true;
    resetGate.label = text(resetBtn);
    resetGate.title = (resetBtn.title || '').length > 40;
    const posts = [];
    const bootFetch = win.fetch;
    win.fetch = function (url, options) {
      if (options && options.method === 'POST') {
        posts.push(String(url));
        return Promise.resolve({ json: function () { return Promise.resolve({ ok: true, persisted: true }); } });
      }
      return bootFetch(url, options);
    };
    let queue = [];
    win.confirm = function () { return queue.length ? queue.shift() : false; };
    resetBtn.click();                    // first confirm says no
    if (posts.length) resetGate.cancels += 1;
    queue = [true, false];
    resetBtn.click();                    // second confirm says no
    if (posts.length) resetGate.cancels += 1;
    queue = [true, true];
    resetBtn.click();                    // both yes: now it may go
    resetGate.posted = posts.indexOf('/api/stats-reset') >= 0;
    resetGate.armed = resetBtn.disabled && text(resetBtn) === '已清空';
    resetBtn.disabled = false;
    resetBtn.textContent = '清空数据';
  }
  const resetGateOk = resetGate.exists && resetGate.label === '清空数据' &&
    resetGate.title && resetGate.cancels === 0 && resetGate.posted && resetGate.armed;
  say('  ' + (resetGate.exists ? resetGate.label : '（标题栏没有按钮）✗') +
    ' | 取消任一步都不发请求: ' + (resetGate.cancels === 0 ? '通过 ✓' : '失败 ✗ 取消后仍发了 ' + resetGate.cancels + ' 次') +
    ' | 双重确认后才 POST: ' + (resetGate.posted ? '✓' : '✗') +
    ' | 按下后按钮进入已清空态: ' + (resetGate.armed ? '✓' : '✗'));

  // Restart pressed *on the page* reloads it while the port is changing hands.
  // The boot-time /api/snapshot request then fails, and this used to be fatal
  // for one row only: samples keep arriving, so every card paints, but with no
  // config the power control had nothing to build buttons from and simply went
  // blank -- reported as "页面内重启后功率板丢失". Reproduce the failed boot in a
  // fresh window, then feed frames the way the server does now.
  const handover = { ran: false, ok: false, explains: false, healed: false };
  try {
    const hdom = new JSDOM(html, {
      url: BASE + '/', runScripts: 'outside-only', pretendToBeVisual: true,
    });
    const hwin = hdom.window;
    const hdoc = hwin.document;
    hwin.HTMLCanvasElement.prototype.getContext = function () {
      return {
        measureText: function (t) { return { width: String(t).length * 6 }; },
        fillText: function () {}, stroke: function () {}, fill: function () {},
        setTransform: function () {}, clearRect: function () {}, beginPath: function () {},
        closePath: function () {}, moveTo: function () {}, lineTo: function () {},
        strokeRect: function () {}, fillRect: function () {}, arc: function () {},
        quadraticCurveTo: function () {}, save: function () {}, restore: function () {},
        setLineDash: function () {},
        createLinearGradient: function () {
          return { addColorStop: function () {} };
        },
      };
    };
    const hComputed = hwin.getComputedStyle.bind(hwin);
    hwin.getComputedStyle = function (element) {
      if (element === hdoc.documentElement) {
        return { getPropertyValue: function (name) { return vars[name] || ''; } };
      }
      return hComputed(element);
    };
    if (!hwin.CSS) hwin.CSS = {};
    if (!hwin.CSS.escape) {
      hwin.CSS.escape = function (v) { return String(v).replace(/[^a-zA-Z0-9_-]/g, '\\' + v); };
    }
    let hstream = null;
    hwin.EventSource = function () {
      this.onmessage = null; this.onerror = null; this.onopen = null;
      hstream = this;
    };
    // The handover gap: nothing answers the boot request.
    hwin.fetch = function () { return Promise.reject(new Error('connection refused')); };
    // Same sabotage switch applies to the handover window: with it on, a config
    // frame arrives and is ignored, so 档位菜单 never returns.
    hwin.eval(appScript);
    await new Promise(function (r) { setTimeout(r, 60); });

    if (hstream) {
      // A sample-only frame is all the page has at first (polling failed too).
      const ts = Number(payload.snapshot.ts || 0) + 20;
      hstream.onmessage({ data: JSON.stringify({
        snapshot: payload.snapshot, point: { ts: ts, values: {} },
      }) });
      await new Promise(function (r) { setTimeout(r, 40); });
      const box = hdoc.getElementById('power-control');
      handover.explains = !!(box && box.innerHTML &&
        text(box.querySelector('.pw-status')).indexOf('档位菜单') >= 0);

      // Then the reconnected stream brings its hello frame with config.
      hstream.onmessage({ data: JSON.stringify({
        snapshot: payload.snapshot,
        point: { ts: ts + 2, values: {} },
        config: payload.config,
      }) });
      await new Promise(function (r) { setTimeout(r, 40); });
      handover.healed = !!(box && box.querySelectorAll('button[data-watts]').length);
      handover.ran = true;
      handover.ok = handover.explains && handover.healed;
    }
    hdom.window.close();
    say('重启交接后的功率条: ' + (handover.ran ? '' : '未建立 EventSource ✗') +
      (handover.explains ? '缺菜单时有说明 ✓' : '缺菜单时静默消失 ✗') + ' → ' +
      (handover.healed ? '带配置的开场帧恢复按钮 ✓' : '仍未恢复 ✗'));
  } catch (error) {
    handover.error = error.message;
    say('重启交接后的功率条: 检查本身失败 — ' + error.message);
  }

  say('');
  say('—— 表与提示 ——');
  say('  ⓘ 提示数量: ' + doc.querySelectorAll('.tip').length);
  say('  canvas 绘制: stroke ' + paint.strokes + ' 次 / fill ' + paint.fills +
    ' 次 / fillText ' + paint.texts.length + ' 次');
  // Every card with data must fill the area under its curve, not draw a bare
  // line: that was the reported failure (the old fill was only the per-column
  // high/low band, a few pixels on a flat series).  Cards with no data are
  // allowed to show the "暂无数据" placeholder instead.
  const areaCards = Array.prototype.filter.call(
    doc.querySelectorAll('.card canvas.spark'), function (c) {
      return c._spark && (c._spark.values || []).some(function (v) {
        return v !== null && v !== undefined;
      });
    });
  const areaFilled = areaCards.filter(function (c) { return c._areaFill; });
  const gradientStops = paint.fillStyles.filter(function (s) { return s && s._stops; });
  say('  曲线下方填充: ' + (areaFilled.length === areaCards.length && areaCards.length ? '通过' : '失败') +
    ' (' + areaFilled.length + '/' + areaCards.length + ' 张有数据的卡)' +
    ' | 渐变停靠点 ' + (gradientStops.length ? gradientStops[0]._stops.map(function (s) {
      return s[0] + ' ' + s[1]; }).join(' -> ') : '无'));
  say('  轴标签样例: ' + paint.texts.slice(0, 12).join(' '));

  // CN/EN switch (2026-10-19): #lang-btn must sit exactly between the theme
  // and restart buttons, and one click must carry a Chinese label to English
  // and back. Both directions matter: half a toggle that strands the page in
  // whichever language you left it is the bug this guards.
  const langBtn = doc.getElementById('lang-btn');
  const brandEl = doc.querySelector('.brand h1');
  let langOk = !!langBtn && !!brandEl;
  if (langOk) {
    const sibs = Array.prototype.map.call(langBtn.parentElement.children, function (e) { return e.id; });
    langOk = sibs.indexOf('lang-btn') === sibs.indexOf('theme-btn') + 1 &&
      sibs.indexOf('restart-btn') === sibs.indexOf('lang-btn') + 1;
  }
  const brandCn0 = text(brandEl);
  if (langOk) langBtn.click();
  const brandEn = text(brandEl);
  if (langOk) langBtn.click();
  const brandBack = text(brandEl);
  langOk = langOk && brandCn0 === 'LLM 监控工作台' && brandEn === 'LLM Monitor' &&
    brandBack === 'LLM 监控工作台';
  say('CN/EN 切换: 按钮位置 ✓ 点击变 LLM Monitor (实得 ' + brandEn +
    ') 再点复原 ' + (brandBack === 'LLM 监控工作台' ? '✓' : '✗ 得 ' + brandBack) +
    (langOk ? ' — 通过 ✓' : ' — 失败 ✗'));

  // TTFT card replaces the never-filling MTP per-step card (2026-10-22): the
  // engine reports no drafts-per-step at all, so the old card showed a
  // permanent dash. TTFT comes from the engine's own request history, so the
  // new card must exist, the old one must be gone, and a value -- when the
  // engine supplied samples -- must carry its unit instead of drifting bare.
  const ttftCard = doc.querySelector('#model-info [data-card="ttft"]');
  const stepGone = !doc.querySelector('#model-info [data-card="step"]');
  const ttftValue = text(doc.querySelector('#model-info [data-card="ttft"] .card-value'));
  // No model loaded => no slot card to carry it: the section shows its empty
  // note instead, which is the state the engine being down puts the page in
  // (and one of the two "有时候是空的" reports of 2026-11-15).  The card is only
  // required while something is serving; demanding it unconditionally turned
  // a healthy idle panel into a red gate.
  const modelServing = !!doc.querySelector('#model-info .hero');
  const ttftOk = !modelServing || (!!ttftCard && stepGone &&
    (!ttftValue || ttftValue === '—' || /^[0-9.,]+\s*s$/.test(ttftValue)));
  say('TTFT 卡: ' + (ttftCard ? '存在 ✓' : (modelServing ? '存在 ✗' : '无模型，跳过')) +
    ' 旧每步卡清除 ' + (stepGone ? '✓' : '✗') + ' 数值「' + (ttftValue || '—') + '」' +
    (ttftOk ? ' — 通过 ✓' : ' — 失败 ✗'));

  // Ledger view tabs (2026-10-23): the four views answer to four buttons in
  // the section head, exactly one pane visible at a time, and the click that
  // switches is the same one that paints the pill -- a tab bar whose buttons
  // only look pressed while the panes sit still is the failure this pins.
  const histBtns = doc.querySelectorAll('#hist-tabs button[data-pane]');
  const shownPanes = function () {
    return Array.prototype.filter.call(doc.querySelectorAll('.hist-pane'), function (p) { return !p.hidden; })
      .map(function (p) { return p.dataset.pane; }).join();
  };
  let tabOk = histBtns.length === 5 &&
    Array.prototype.map.call(histBtns, function (b) { return b.dataset.pane; }).join(',') === 'rank,tiers,combos,days,energy' &&
    shownPanes() === 'rank';
  if (tabOk) {
    histBtns[2].click();
    tabOk = shownPanes() === 'combos' && histBtns[2].classList.contains('on') &&
      !histBtns[0].classList.contains('on');
    histBtns[0].click();
    tabOk = tabOk && shownPanes() === 'rank' && histBtns[0].classList.contains('on');
  }
  say('历史信息选项卡: 五按钮 rank,tiers,combos,days,energy 点击切面板 复原 ' +
    (tabOk ? '✓ — 通过 ✓' : '✗ — 失败 ✗'));

  // 能耗面板 (2026-10-24): the tab must actually paint -- five cards (v1.33
  // adds the measured CPU power card), both canvases mounted, a coverage
  // note -- not just exist as a hidden div.  The GPU card is the one number
  // that always carries the W unit whenever the GPU collector reported.
  let energyOk = false;
  if (tabOk) {
    histBtns[4].click();
    const energyCards = doc.querySelectorAll('#energy-cards .stat');
    const gpuValue = energyCards.length ? text(energyCards[0].querySelector('.stat-value')) : '';
    const cpuLabel = energyCards.length > 1
      ? text(energyCards[1].querySelector('.stat-label')) : '';
    energyOk = shownPanes() === 'energy' && energyCards.length === 5 &&
      cpuLabel.indexOf('CPU 功率') === 0 &&
      !!doc.getElementById('energy-power-line') &&
      !!doc.getElementById('energy-daily-bars') &&
      !!text(doc.getElementById('energy-note')) &&
      (!live.pushed || /[0-9]/.test(gpuValue));
    histBtns[0].click();
    energyOk = energyOk && shownPanes() === 'rank';
  }
  say('能耗面板: 五卡+双画布+口径说明 渲染 ' +
    (energyOk ? '✓ — 通过 ✓' : '✗ — 失败 ✗'));

  say('能耗功率曲线=各卡之和: ' + powerSum.note +
    (powerSum.ok ? ' — 通过 ✓' : ' — 失败 ✗'));

  // A half-translated page is the failure mode of a dictionary layer: it reads
  // English until one label stays Chinese. Scan English mode for CJK left in
  // text or in a tooltip; the switch button's own «中文» is the one exception,
  // that is what you click to come back. Single-character keys are the usual
  // culprits (自->since turned 自动 into "since动"), and they only show up here.
  let langLeaksOk = true;
  if (langOk) {
    const CJK = /[\u4e00-\u9fff]/;
    langBtn.click();
    const leaks = [];
    const nodes = doc.createTreeWalker(doc.body, 4 /* NodeFilter.SHOW_TEXT */);
    for (let n; (n = nodes.nextNode());) {
      const parent = n.parentElement && n.parentElement.tagName;
      if (parent === 'SCRIPT' || parent === 'STYLE') continue;
      const value = (n.nodeValue || '').trim();
      if (value && CJK.test(value) && value !== '中文') leaks.push(value.slice(0, 40));
    }
    doc.querySelectorAll('[title],[data-tip],[placeholder]').forEach(function (el) {
      ['title', 'data-tip', 'placeholder'].forEach(function (attr) {
        const value = el.getAttribute(attr);
        if (value && CJK.test(value)) leaks.push('[' + attr + '] ' + value.slice(0, 40));
      });
    });
    langLeaksOk = leaks.length === 0;
    say('英文模式残留中文: ' + (langLeaksOk ? '无 ✓' : '✗ ' + leaks.slice(0, 6).join(' | ') +
      (leaks.length > 6 ? ' …共 ' + leaks.length + ' 处' : '')));
    langBtn.click(); // back to Chinese for the rest of the run
  }

  // None of these throw: the page loads fine and just stops being useful.
  //   * a frozen card means the pushed frame never reached the numbers;
  //   * a frozen ledger is the same failure on the newest panel, and the tier
  //     cards and detail rows are part of that diff;
  //   * a broken contract means the server is not sending what the page reads;
  //   * a failed degradation means an honest empty state turned into a lie --
  //     either no placeholder, or live-looking rows left behind.
  // All four are exactly what the user notices and what nothing else catches.
  const frozenCards = live.pushed && !live.changed;
  const frozenLedger = live.pushed && live.ledgerPatched && !live.ledgerChanged;
  const brokenContract = contract.frames >= 2 &&
    (!contract.hasSnapshot || !contract.hasPoint ||
     !contract.hasConfig || !contract.steadyHasConfig ||
     !contract.hasPowerMenu);
  // A card that draws a line but fills nothing under it is the failure the user
  // reported, so the fill assertion counts as much as the render exception.
  const noFill = areaCards.length && areaFilled.length !== areaCards.length;
  // The GPU selector only exists on a multi-card machine, and there it must
  // actually retarget the buttons -- a decorative chip that leaves them
  // writing to the primary card is the failure this run was asked to catch.
  const gpuPickOk = !gpuPick.multi || !!gpuPick.ok;
  // An unexplained blank where the per-slot breakdown should be is the report
  // this harness was asked to chase down, so it fails the run like anything else.
  // A GPU card that lost its gauge (or quietly kept its curve) is the failure
  // the 2026-11-15 change exists for, so it fails the run like the rest.
  const metersOk = meters.bad.length === 0;
  const code = (errors.length || !routingOk || !silentOk || frozenCards || frozenLedger ||
    brokenContract || !degrade.ok || noFill || !liveSlotsOk || !quietOk ||
    !soloOk || !soloClearsOk || !handover.ok || !resetGateOk || !hdrOk ||
    !verOk || !rowVerOk || !rankOk || !langOk || !langLeaksOk || !ttftOk || !tabOk ||
    !energyOk || !powerSum.ok || !gpuPickOk || !readOnly.ok || !metersOk) ? 1 : 0;

  // Exit explicitly.  The page arms a setInterval watchdog, which keeps the
  // jsdom event loop alive forever; leaving the process to die on its own
  // yields a SIGTERM instead of this exit code and hides the real result.
  // The callback form flushes stdout before quitting.
  process.stdout.write(lines.join('\n') + '\n', function () { process.exit(code); });
})().catch(function (error) {
  process.stderr.write('烟测本身失败: ' + error.stack + '\n', function () { process.exit(2); });
});
