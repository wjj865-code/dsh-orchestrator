#!/usr/bin/env node
// 手动几何探针（不纳入 pnpm test）：用 Vite 打包真实 OrchestratorSettings 设置组件（含 PresetModelsForm 与内联样式），
// 在无头 Chrome/Edge 中渲染，读取真实布局盒断言「提供商 / 模型 / 思考强度」三输入纵向独立、互不相交、不溢出卡片，长值仍成立。
// 宿主设置内容宽按 task-23 实测（explorer-settings-width.md，已扣 212px 栏、options 内边距与 5px 滚动条）：
// 桌面视口 1229/≥872 → 559；800 → 487；768 → 455；700 → 387；559 内容宽对应 453px 预设网格。
// 用法：node scripts/probe-settings-layout.mjs [--json]；设 CHROME_PATH 可指定浏览器。
// 退出码：0 通过；1 几何断言失败；2 未找到浏览器（skipped）；3 构建/启动失败。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const COMPONENT = join(ROOT, 'client', 'src', 'settings-panel', 'component.tsx')
const JSON_ONLY = process.argv.includes('--json')

// 每个可编辑预设都带真实长值；executor 用超长合成值验证框内滚动而非撑破外层。
const PRESET_MODELS = {
  'orch-explorer': { provider: 'deepseek-account', model: 'magpie-anthropic', reasoningEffort: 'magpie' },
  'orch-planner': { provider: 'magpie', model: 'magpie-anthropic', reasoningEffort: 'high' },
  'orch-executor': {
    provider: 'deepseek-account-enterprise-region-east-0123456789',
    model: 'magpie-anthropic-preview-2027-0123456789',
    reasoningEffort: 'magpie-ultra-long-effort-0123456789',
  },
  'orch-verifier': { provider: '', model: '', reasoningEffort: '' },
  'orch-sentinel': { provider: 'deepseek-account', model: 'magpie-anthropic', reasoningEffort: 'magpie' },
}
const CATALOG = {
  status: 'ready',
  groups: [
    {
      id: 'deepseek-account',
      name: 'DeepSeek',
      models: [
        { id: 'magpie', reasoning: { efforts: [{ id: 'high' }, { id: 'max' }] } },
        { id: 'magpie-anthropic', reasoning: { efforts: [{ id: 'magpie' }, { id: 'high' }] } },
      ],
    },
    { id: 'magpie', name: 'Magpie', models: [{ id: 'magpie-anthropic' }] },
  ],
  failures: [],
}
const FIELDS = [
  { key: 'provider', label: '提供商' },
  { key: 'model', label: '模型' },
  { key: 'reasoningEffort', label: '思考强度' },
]
const PRESET_IDS = ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-sentinel']
const FIT_VALUES = ['deepseek-account', 'magpie', 'magpie-anthropic']
// 每个宽度单独一页，避免同一文档里多份组件产生重复 id 干扰 label for/id 关联检查。
const RUNS = [
  { name: 'desktop-1229', viewport: { width: 1262, height: 1000 }, hostWidths: [559] },
  { name: 'desktop-800', viewport: { width: 1262, height: 1000 }, hostWidths: [487] },
  { name: 'desktop-768', viewport: { width: 1262, height: 1000 }, hostWidths: [455] },
  { name: 'desktop-700', viewport: { width: 1262, height: 1000 }, hostWidths: [387] },
]

function findBrowser() {
  const explicit = process.env.CHROME_PATH ?? process.env.CHROME_BIN
  if (explicit !== undefined && explicit !== '' && existsSync(explicit)) return explicit
  const candidates = []
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (typeof base !== 'string' || base === '') continue
      candidates.push(join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
      candidates.push(join(base, 'Chromium', 'Application', 'chrome.exe'))
      candidates.push(join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium')
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/microsoft-edge')
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      const found = spawnSync('which', [name], { encoding: 'utf8' })
      if (found.status === 0 && found.stdout.trim() !== '') candidates.push(found.stdout.trim())
    }
  }
  return candidates.find(candidate => existsSync(candidate))
}

// 实际渲染真实组件（含其内联 <style> 与 JSX 结构），不复制组件样式。
function entrySource(entryDir) {
  let rel = relative(entryDir, COMPONENT).split(sep).join('/')
  if (!rel.startsWith('.')) rel = `./${rel}`
  return [
    `import { createElement } from 'react'`,
    `import { flushSync } from 'react-dom'`,
    `import { createRoot } from 'react-dom/client'`,
    `import { OrchestratorSettings } from ${JSON.stringify(rel)}`,
    `const presetModels = ${JSON.stringify(PRESET_MODELS)}`,
    `const value = { presetModels }`,
    `const snapshot = { status: 'ready', value, base: value, user: value, revision: 1, writable: true }`,
    `const form = { getSnapshot: () => snapshot, subscribe: () => () => {}, mutate: async () => true }`,
    `const catalog = ${JSON.stringify(CATALOG)}`,
    `try {`,
    `  for (const host of document.querySelectorAll('.probe-host')) {`,
    `    const root = createRoot(host)`,
    `    flushSync(() => { root.render(createElement(OrchestratorSettings, { watchdogForm: form, sentinelForm: form, presetForm: form, loadCatalog: async () => catalog })) })`,
    `  }`,
    `} catch (error) {`,
    `  window.__orchPageErrors = window.__orchPageErrors || []`,
    `  window.__orchPageErrors.push('entry: ' + String(error && error.stack || error))`,
    `}`,
    `window.__orchLayoutProbe = { presetModels, catalog }`,
    '',
  ].join('\n')
}

const MEASURE_SOURCE = String.raw`(function () {
  'use strict'
  var EPS = 0.5
  var round = function (n) { return Math.round(n * 100) / 100 }
  var rectOf = function (el) {
    var r = el.getBoundingClientRect()
    return { left: round(r.left), top: round(r.top), right: round(r.right), bottom: round(r.bottom), width: round(r.width), height: round(r.height) }
  }
  var overlap = function (a, b) {
    var w = Math.min(a.right, b.right) - Math.max(a.left, b.left)
    var h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
    return w > EPS && h > EPS ? { width: round(w), height: round(h) } : null
  }
  var parseColor = function (value) {
    var m = /rgba?\(([^)]+)\)/.exec(String(value))
    if (!m) return null
    var parts = m[1].split(',').map(function (x) { return parseFloat(x) })
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
  }
  var lum = function (c) {
    var v = [c.r, c.g, c.b].map(function (x) { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4) })
    return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]
  }
  var contrast = function (a, b) { var la = lum(a), lb = lum(b); return round((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)) }
  var effectiveBg = function (el) {
    var node = el
    while (node) {
      var c = parseColor(getComputedStyle(node).backgroundColor)
      if (c && c.a >= 0.99) return c
      node = node.parentElement
    }
    return { r: 255, g: 255, b: 255, a: 1 }
  }
  var textColor = function (el, bg) {
    var c = parseColor(getComputedStyle(el).color)
    if (!c) return null
    if (c.a < 0.99) c = { r: c.r * c.a + bg.r * (1 - c.a), g: c.g * c.a + bg.g * (1 - c.a), b: c.b * c.a + bg.b * (1 - c.a), a: 1 }
    return c
  }
  var failures = []
  var fail = function (where, message) { failures.push(where + ': ' + message) }
  var result = { ok: false, viewport: { width: window.innerWidth, height: window.innerHeight }, pageErrors: (window.__orchPageErrors || []).slice(), failures: failures, stats: {}, hosts: [] }
  var stats = { boxSizings: {}, heights: {}, gridColumnCounts: {}, rowGaps: [], labelGaps: [], fieldGaps: [], fitValuesSeen: {}, fitChecks: [], contrast: [], focusChecks: [], footer: {} }
  var pendingFooters = []
  var checkControl = function (el, kind, where, cardEl) {
    var r = rectOf(el)
    var record = { where: where, kind: kind, width: r.width, height: r.height, focusable: false, focusVisible: false, outline: '', outlineOffset: 0, ringContrast: 0 }
    if (r.height < 44 - EPS) fail(where, '可点击高度 ' + r.height + ' < 44px（' + kind + '）')
    if (r.width < 44 - EPS) fail(where, '可点击宽度 ' + r.width + ' < 44px（' + kind + '）')
    if (el.disabled) { fail(where, kind + ' 处于禁用，无法验证键盘与焦点'); stats.focusChecks.push(record); return record }
    if (el.tabIndex !== 0) fail(where, kind + ' tabIndex=' + el.tabIndex + '，期望 0（原生键盘可达，无正 tabindex）')
    el.focus({ focusVisible: true, preventScroll: true })
    var focused = document.activeElement === el
    var visible = el.matches(':focus-visible')
    record.focusable = focused
    record.focusVisible = visible
    if (!focused) fail(where, kind + ' focus() 后未成为 activeElement')
    if (!visible) fail(where, kind + ' 未匹配 :focus-visible')
    var fs = getComputedStyle(el)
    var outlineStyle = fs.outlineStyle
    var outlineWidth = parseFloat(fs.outlineWidth)
    var outlineOffset = parseFloat(fs.outlineOffset)
    var outlineColor = parseColor(fs.outlineColor)
    record.outline = outlineStyle + ' ' + fs.outlineWidth + ' ' + fs.outlineColor
    record.outlineOffset = outlineOffset
    if (outlineStyle === 'none' || !(outlineWidth >= 2)) fail(where, kind + ' focus ring 不合格：' + record.outline)
    var cardBg = effectiveBg(cardEl)
    var ringContrast = outlineColor && outlineColor.a > 0 ? contrast(outlineColor, cardBg) : 0
    record.ringContrast = ringContrast
    if (!outlineColor || outlineColor.a === 0) fail(where, kind + ' focus ring 颜色透明')
    if (ringContrast < 3) fail(where, kind + ' focus ring 对比度 ' + ringContrast + ' < 3')
    var cr = rectOf(cardEl)
    var ext = outlineWidth + outlineOffset
    if (r.left - ext < cr.left - EPS || r.right + ext > cr.right + EPS || r.top - ext < cr.top - EPS || r.bottom + ext > cr.bottom + EPS) fail(where, kind + ' focus ring 超出所属卡片边界（可能被裁剪），卡片=' + JSON.stringify(cr) + '，控件=' + JSON.stringify(r) + '，外扩=' + ext)
    var node = el.parentElement
    while (node) {
      var os = getComputedStyle(node)
      if (/(hidden|clip)/.test(os.overflow + ' ' + os.overflowX + ' ' + os.overflowY)) {
        var nr = rectOf(node)
        if (r.left - ext < nr.left - EPS || r.right + ext > nr.right + EPS || r.top - ext < nr.top - EPS || r.bottom + ext > nr.bottom + EPS) fail(where, kind + ' focus ring 被祖先 overflow 裁剪：' + node.className)
      }
      node = node.parentElement
    }
    el.blur()
    stats.focusChecks.push(record)
    return record
  }
  try {
    var expect = window.__orchLayoutExpect
    var probe = window.__orchLayoutProbe
    if (!probe) throw new Error('真实组件未挂载（window.__orchLayoutProbe 缺失）')
    var canvas = document.createElement('canvas')
    var ctx = canvas.getContext('2d')
    var hostEls = Array.prototype.slice.call(document.querySelectorAll('.probe-host'))
    if (hostEls.length !== expect.hostWidths.length) fail('hosts', '宿主容器数 ' + hostEls.length + ' ≠ ' + expect.hostWidths.length)
    hostEls.forEach(function (host) {
      var hostWidth = Number(host.getAttribute('data-width'))
      var where = 'host[' + hostWidth + ']'
      var hostRect = rectOf(host)
      var hostInfo = { width: hostWidth, clientWidth: host.clientWidth, scrollWidth: host.scrollWidth, overflow: host.scrollWidth - host.clientWidth, rect: hostRect }
      if (hostInfo.overflow > 0) fail(where, '宿主容器横向溢出 ' + hostInfo.overflow + 'px')
      var component = host.querySelector('.orch-settings')
      if (!component) { fail(where, '缺少 .orch-settings'); return }
      if (rectOf(component).right > hostRect.right + EPS) fail(where, '.orch-settings 超出宿主容器宽度')
      var firstGrid = component.querySelector('.orch-settings-presetGrid')
      if (!firstGrid) { fail(where, '缺少 .orch-settings-presetGrid'); return }
      var card = firstGrid.closest('.orch-settings-card')
      if (!card) { fail(where, '缺少 .orch-settings-card'); return }
      var cardRect = rectOf(card)
      var cardStyle = getComputedStyle(card)
      var cardContent = {
        left: cardRect.left + card.clientLeft + parseFloat(cardStyle.paddingLeft),
        right: cardRect.right - card.clientLeft - parseFloat(cardStyle.paddingRight),
        top: cardRect.top + card.clientTop + parseFloat(cardStyle.paddingTop),
        bottom: cardRect.bottom - card.clientTop - parseFloat(cardStyle.paddingBottom)
      }
      var cardOverflow = card.scrollWidth - card.clientWidth
      if (cardOverflow > 0) fail(where, '预设卡片横向溢出 ' + cardOverflow + 'px')
      var wrap = card.querySelector('.orch-settings-fields')
      var wrapGap = wrap ? parseFloat(getComputedStyle(wrap).rowGap) : NaN
      var grids = Array.prototype.slice.call(card.querySelectorAll('.orch-settings-presetGrid'))
      if (grids.length !== expect.presetIds.length) fail(where, '预设网格数 ' + grids.length + ' ≠ ' + expect.presetIds.length)
      var hostInputs = []
      var hostControls = []
      var gridResults = []
      grids.forEach(function (grid, gridIndex) {
        var preset = grid.closest('.orch-settings-preset')
        var gridRect = rectOf(grid)
        var gridStyle = getComputedStyle(grid)
        var columns = gridStyle.gridTemplateColumns.split(/\s+/).filter(function (part) { return part !== '' })
        stats.gridColumnCounts[columns.length] = (stats.gridColumnCounts[columns.length] || 0) + 1
        var rowGap = parseFloat(gridStyle.rowGap)
        stats.rowGaps.push(rowGap)
        var gridOverflow = grid.scrollWidth - grid.clientWidth
        var fields = Array.prototype.slice.call(grid.querySelectorAll(':scope > .orch-settings-presetField'))
        var firstInput = grid.querySelector('.orch-settings-presetInput')
        var idMatch = firstInput ? /^orch-preset-(.+)-(provider|model|reasoningEffort)$/.exec(firstInput.id) : null
        var presetId = idMatch ? idMatch[1] : 'unknown'
        var expectedPresetId = expect.presetIds[gridIndex]
        var gridWhere = where + '.' + expectedPresetId
        if (presetId !== expectedPresetId) fail(gridWhere, '预设顺序/标识 ' + presetId + ' ≠ ' + expectedPresetId)
        if (columns.length !== 1) fail(gridWhere, '网格列数 ' + columns.length + '（' + gridStyle.gridTemplateColumns + '），期望单列')
        if (gridOverflow > 0) fail(gridWhere, '网格横向溢出 ' + gridOverflow + 'px')
        if (Math.abs(rowGap - wrapGap) > EPS) fail(gridWhere, '字段间距 ' + rowGap + ' ≠ 设置组 fields gap ' + wrapGap)
        if (fields.length !== expect.fields.length) { fail(gridWhere, '字段数 ' + fields.length + ' ≠ ' + expect.fields.length); return }
        var rows = []
        var gaps = []
        var labelGaps = []
        fields.forEach(function (field, fieldIndex) {
          var spec = expect.fields[fieldIndex]
          var fieldWhere = gridWhere + '.' + spec.key
          var input = field.querySelector('.orch-settings-presetInput')
          var label = field.querySelector('.orch-settings-presetLabel')
          if (!input || !label) { fail(fieldWhere, '缺少 label 或 input'); return }
          var fieldRect = rectOf(field)
          var inputRect = rectOf(input)
          var labelRect = rectOf(label)
          var cs = getComputedStyle(input)
          var boxSizing = cs.boxSizing
          stats.boxSizings[boxSizing] = (stats.boxSizings[boxSizing] || 0) + 1
          stats.heights[String(inputRect.height)] = true
          if (boxSizing !== 'border-box') fail(fieldWhere, 'box-sizing=' + boxSizing + '，期望 border-box')
          if (Math.abs(inputRect.height - 44) > EPS) fail(fieldWhere, '控件高 ' + inputRect.height + '，期望 44（border-box，tap≥44）')
          if (Math.abs(inputRect.width - fieldRect.width) > EPS) fail(fieldWhere, '输入宽 ' + inputRect.width + ' ≠ 字段宽 ' + fieldRect.width)
          if (Math.abs(inputRect.width - grid.clientWidth) > 1) fail(fieldWhere, '输入宽 ' + inputRect.width + ' ≠ 网格内容宽 ' + grid.clientWidth)
          if (Math.abs(inputRect.left - gridRect.left) > EPS || Math.abs(inputRect.right - gridRect.right) > EPS) fail(fieldWhere, '输入未与网格左右边对齐')
          if (Math.abs(labelRect.left - inputRect.left) > EPS) fail(fieldWhere, '标签未与控件左边对齐')
          if (inputRect.left < fieldRect.left - EPS || inputRect.right > fieldRect.right + EPS || inputRect.top < fieldRect.top - EPS || inputRect.bottom > fieldRect.bottom + EPS) fail(fieldWhere, '输入超出字段')
          if (fieldRect.left < gridRect.left - EPS || fieldRect.right > gridRect.right + EPS || fieldRect.top < gridRect.top - EPS || fieldRect.bottom > gridRect.bottom + EPS) fail(fieldWhere, '字段超出网格')
          if (inputRect.left < gridRect.left - EPS || inputRect.right > gridRect.right + EPS || inputRect.top < gridRect.top - EPS || inputRect.bottom > gridRect.bottom + EPS) fail(fieldWhere, '输入超出网格')
          if (fieldRect.left < cardContent.left - EPS || fieldRect.right > cardContent.right + EPS || fieldRect.top < cardContent.top - EPS || fieldRect.bottom > cardContent.bottom + EPS) fail(fieldWhere, '字段超出卡片内容区')
          if (inputRect.left < cardContent.left - EPS || inputRect.right > cardContent.right + EPS || inputRect.top < cardContent.top - EPS || inputRect.bottom > cardContent.bottom + EPS) fail(fieldWhere, '输入超出卡片内容区')
          if (preset) {
            var presetRect = rectOf(preset)
            if (fieldRect.top < presetRect.top - EPS || fieldRect.bottom > presetRect.bottom + EPS || fieldRect.left < presetRect.left - EPS || fieldRect.right > presetRect.right + EPS) fail(fieldWhere, '字段超出预设容器')
          } else fail(fieldWhere, '缺少 .orch-settings-preset 容器')
          if (field.htmlFor !== input.id || field.control !== input) fail(fieldWhere, 'label for/id 未关联')
          if (label.textContent !== spec.label) fail(fieldWhere, '标签文字 ' + JSON.stringify(label.textContent) + ' ≠ ' + JSON.stringify(spec.label))
          if (input.disabled) fail(fieldWhere, '可编辑预设的输入被禁用')
          var expectedValue = (probe.presetModels[presetId] || {})[spec.key] || ''
          if (input.value !== expectedValue) fail(fieldWhere, '输入值 ' + JSON.stringify(input.value) + ' ≠ 期望 ' + JSON.stringify(expectedValue))
          var labelBg = effectiveBg(label)
          var labelRatio = contrast(textColor(label, labelBg), labelBg)
          stats.contrast.push({ where: fieldWhere + '.label', role: 'label', ratio: labelRatio, required: 4.5 })
          if (labelRatio < 4.5) fail(fieldWhere, '可见标签对比度 ' + labelRatio + ' < 4.5')
          var inputBg = effectiveBg(input)
          var inputRatio = contrast(textColor(input, inputBg), inputBg)
          stats.contrast.push({ where: fieldWhere + '.inputText', role: 'inputText', ratio: inputRatio, required: 4.5 })
          if (inputRatio < 4.5) fail(fieldWhere, '输入文字对比度 ' + inputRatio + ' < 4.5')
          var labelGap = round(inputRect.top - labelRect.bottom)
          if (!(labelGap > 0)) fail(fieldWhere, '标签与控件间距 ' + labelGap + ' 不为正')
          labelGaps.push(labelGap)
          stats.labelGaps.push(labelGap)
          var font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily
          ctx.font = font
          var textWidth = round(ctx.measureText(input.value).width)
          var padding = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)
          var contentWidth = round(input.clientWidth - padding)
          var fits
          if (expect.fitValues.indexOf(input.value) !== -1) {
            stats.fitValuesSeen[input.value] = true
            fits = textWidth <= contentWidth + EPS
            stats.fitChecks.push({ host: hostWidth, preset: expectedPresetId, field: spec.key, value: input.value, textWidth: textWidth, contentWidth: contentWidth, fits: fits })
            if (!fits) fail(fieldWhere, '长值 ' + input.value + ' 文本宽 ' + textWidth + ' > 可读内容宽 ' + contentWidth)
          }
          rows.push({ field: spec.key, value: input.value, inputRect: inputRect, fieldRect: fieldRect, labelRect: labelRect, boxSizing: boxSizing, computed: { width: cs.width, minWidth: cs.minWidth, maxWidth: cs.maxWidth, height: cs.height }, labelGap: labelGap, textWidth: textWidth, contentWidth: contentWidth, scrollWidth: input.scrollWidth, clientWidth: input.clientWidth, fits: fits })
          hostInputs.push({ preset: expectedPresetId, field: spec.key, id: input.id, rect: inputRect })
          hostControls.push({ kind: 'input', el: input, where: fieldWhere, cardEl: card })
        })
        for (var i = 0; i < rows.length; i++) {
          if (i === 0) continue
          var row = rows[i]
          var prev = rows[i - 1]
          var fieldGap = round(row.fieldRect.top - prev.fieldRect.bottom)
          var inputGap = round(row.inputRect.top - prev.inputRect.bottom)
          gaps.push(fieldGap)
          if (!(fieldGap > 0)) fail(gridWhere, row.field + ' 字段未纵向独立（与上一字段间距 ' + fieldGap + '）')
          if (!(inputGap > 0)) fail(gridWhere, row.field + ' 输入未纵向独立（与上一输入间距 ' + inputGap + '）')
          if (Math.abs(fieldGap - rowGap) > EPS) fail(gridWhere, row.field + ' 字段间距 ' + fieldGap + ' ≠ 网格 row-gap ' + rowGap)
          if (Math.abs(row.fieldRect.left - prev.fieldRect.left) > EPS || Math.abs(row.fieldRect.right - prev.fieldRect.right) > EPS) fail(gridWhere, row.field + ' 字段未左对齐/等宽')
        }
        stats.fieldGaps.push(gaps.slice())
        for (var a = 0; a < rows.length; a++) for (var b = a + 1; b < rows.length; b++) {
          var hit = overlap(rows[a].inputRect, rows[b].inputRect)
          if (hit) fail(gridWhere, '输入 ' + rows[a].field + ' 与 ' + rows[b].field + ' 相交 ' + JSON.stringify(hit))
        }
        var maxLabelGap = Math.max.apply(null, labelGaps)
        var minLabelGap = Math.min.apply(null, labelGaps)
        if (labelGaps.length > 0 && maxLabelGap - minLabelGap > EPS) fail(gridWhere, '标签→控件间距不一致 ' + JSON.stringify(labelGaps))
        if (labelGaps.length > 0 && Math.abs(labelGaps[0] - parseFloat(getComputedStyle(fields[0]).rowGap)) > EPS) fail(gridWhere, '标签→控件间距 ' + labelGaps[0] + ' ≠ 字段 row-gap')
        var link = preset ? preset.querySelector('.orch-settings-link') : null
        if (!link) fail(gridWhere, '缺少「跟随默认」按钮')
        else if (!link.disabled) hostControls.push({ kind: 'presetLink', el: link, where: gridWhere + '.link', cardEl: card })
        gridResults.push({ preset: expectedPresetId, columns: columns, rowGap: rowGap, gridRect: gridRect, clientWidth: grid.clientWidth, scrollWidth: grid.scrollWidth, overflow: gridOverflow, fieldGaps: gaps, labelGaps: labelGaps, inputs: rows })
      })
      for (var p = 0; p < hostInputs.length; p++) for (var q = p + 1; q < hostInputs.length; q++) {
        var cross = overlap(hostInputs[p].rect, hostInputs[q].rect)
        if (cross) fail(where, '输入相交：' + hostInputs[p].preset + '.' + hostInputs[p].field + ' × ' + hostInputs[q].preset + '.' + hostInputs[q].field + ' ' + JSON.stringify(cross))
      }
      var firstEnabledLink = null
      hostControls.forEach(function (item) {
        checkControl(item.el, item.kind, item.where, item.cardEl)
        if (item.kind === 'presetLink' && firstEnabledLink === null && !item.el.disabled) firstEnabledLink = item.el
        if (item.kind === 'presetLink') {
          var linkBg = effectiveBg(item.el)
          var linkRatio = contrast(textColor(item.el, linkBg), linkBg)
          stats.contrast.push({ where: item.where, role: 'linkText', ratio: linkRatio, required: 4.5 })
          if (linkRatio < 4.5) fail(item.where, '「跟随默认」文字对比度 ' + linkRatio + ' < 4.5')
        }
      })
      var footer = component.querySelector('footer.orch-settings-presetFoot')
      if (!footer) fail(where, '缺少预设模型底部操作栏 .orch-settings-presetFoot')
      else {
        var footOverflow = footer.scrollWidth - footer.clientWidth
        if (footOverflow > 0) fail(where, '底部操作栏横向溢出 ' + footOverflow + 'px')
        if (rectOf(footer).right > hostRect.right + EPS) fail(where, '底部操作栏超出宿主容器宽度')
        if (firstEnabledLink === null) fail(where, '没有可用的「跟随默认」按钮来验证底部按钮启用态')
        else {
          firstEnabledLink.click()
          pendingFooters.push(function () {
            var reset = footer.querySelector('.orch-settings-reset')
            var save = footer.querySelector('.orch-settings-save')
            if (!reset || !save) fail(where, '底部操作栏缺少按钮')
            else {
              if (reset.disabled) fail(where, '点击「跟随默认」后「全部跟随默认」仍禁用')
              if (save.disabled) fail(where, '点击「跟随默认」后「保存」仍禁用')
              if (!reset.disabled) {
                checkControl(reset, 'footerReset', where + '.footer.reset', footer)
                var resetBg = effectiveBg(reset)
                var resetRatio = contrast(textColor(reset, resetBg), resetBg)
                stats.contrast.push({ where: where + '.footer.reset', role: 'footerResetText', ratio: resetRatio, required: 4.5 })
                if (resetRatio < 4.5) fail(where, '「全部跟随默认」文字对比度 ' + resetRatio + ' < 4.5')
              }
              if (!save.disabled) {
                checkControl(save, 'footerSave', where + '.footer.save', footer)
                var saveBg = effectiveBg(save)
                var saveRatio = contrast(textColor(save, saveBg), saveBg)
                stats.contrast.push({ where: where + '.footer.save', role: 'footerSaveText', ratio: saveRatio, required: 4.5 })
                if (saveRatio < 4.5) fail(where, '「保存」文字对比度 ' + saveRatio + ' < 4.5')
              }
              stats.footer[String(hostWidth)] = { resetEnabled: !reset.disabled, saveEnabled: !save.disabled, resetRect: rectOf(reset), saveRect: rectOf(save), footerOverflow: footOverflow }
            }
          })
        }
      }
      var widths = hostInputs.map(function (item) { return item.rect.width })
      result.hosts.push({
        width: hostWidth, host: hostInfo, componentRect: rectOf(component),
        card: { rect: cardRect, content: cardContent, clientWidth: card.clientWidth, scrollWidth: card.scrollWidth, overflow: cardOverflow },
        fieldsRowGap: wrapGap, inputCount: hostInputs.length,
        inputWidthRange: widths.length ? { min: Math.min.apply(null, widths), max: Math.max.apply(null, widths) } : null,
        grids: gridResults,
      })
    })
    var finalize = function () {
      if (Object.keys(stats.boxSizings).join(',') !== 'border-box') fail('stats', 'box-sizing 不唯一：' + JSON.stringify(stats.boxSizings))
      if (Object.keys(stats.gridColumnCounts).join(',') !== '1') fail('stats', '网格列数不唯一：' + JSON.stringify(stats.gridColumnCounts))
      expect.fitValues.forEach(function (value) { if (!stats.fitValuesSeen[value]) fail('stats', '未出现长值 ' + value) })
      stats.rowGapsUnique = Array.from(new Set(stats.rowGaps))
      stats.heightsUnique = Object.keys(stats.heights).map(Number)
      result.stats = stats
      result.ok = failures.length === 0
      document.getElementById('result').textContent = btoa(unescape(encodeURIComponent(JSON.stringify(result))))
    }
    if (pendingFooters.length === 0) {
      finalize()
    } else {
      setTimeout(function () {
        pendingFooters.forEach(function (task) {
          try { task() } catch (error) { fail('footer', error && error.stack ? String(error.stack) : String(error)) }
        })
        finalize()
      }, 50)
    }
  } catch (error) {
    result.stats = stats
    fail('measure', error && error.stack ? String(error.stack) : String(error))
    result.ok = false
    document.getElementById('result').textContent = btoa(unescape(encodeURIComponent(JSON.stringify(result))))
  }
})()`

async function bundle(entryPath, tmpDir) {
  const result = await build({
    configFile: false,
    root: ROOT,
    logLevel: 'error',
    esbuild: { jsx: 'automatic', jsxImportSource: 'react' },
    build: {
      write: false,
      minify: false,
      target: 'es2022',
      outDir: join(tmpDir, 'out'),
      rollupOptions: {
        input: entryPath,
        output: { format: 'iife', inlineDynamicImports: true, entryFileNames: 'bundle.js' },
      },
    },
  })
  for (const output of Array.isArray(result) ? result : [result]) {
    if (output !== null && typeof output === 'object' && 'output' in output) {
      const chunk = output.output.find(item => item.type === 'chunk' && item.isEntry)
      if (chunk !== undefined && typeof chunk.code === 'string') return chunk.code
    }
  }
  throw new Error('Vite 未产出入口 chunk')
}

function runBrowser(browser, run, htmlPath, tmpDir) {
  const profile = join(tmpDir, `profile-${run.name}`)
  mkdirSync(profile, { recursive: true })
  const args = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-sync', '--mute-audio',
    '--hide-scrollbars', '--virtual-time-budget=2000', `--window-size=${run.viewport.width},${run.viewport.height}`,
    `--user-data-dir=${profile}`, '--dump-dom', pathToFileURL(htmlPath).href,
  ]
  const res = spawnSync(browser, args, { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024, windowsHide: true })
  if (res.error) throw new Error(`启动浏览器失败：${res.error.message}`)
  if (res.status !== 0) throw new Error(`浏览器退出码 ${res.status}：${(res.stderr ?? '').slice(-800)}`)
  const match = /<pre id="result">([\s\S]*?)<\/pre>/.exec(res.stdout)
  const encoded = match ? match[1].trim() : ''
  if (encoded === '') throw new Error(`页面未输出几何结果：${(res.stderr ?? '').slice(-800)}`)
  return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
}

function summarize(runs) {
  for (const { run, result } of runs) {
    console.log(`[${run.name}] viewport=${result.viewport.width}x${result.viewport.height} ok=${result.ok} hosts=${result.hosts.length} grids=${result.hosts.reduce((sum, host) => sum + host.grids.length, 0)} inputs=${result.hosts.reduce((sum, host) => sum + host.inputCount, 0)}`)
    for (const host of result.hosts) {
      console.log(`  host=${host.width} hostOverflow=${host.host.overflow} cardOverflow=${host.card.overflow} footerOverflow=${result.stats.footer[String(host.width)]?.footerOverflow ?? 'n/a'} cardContent=[${host.card.content.left},${host.card.content.right}] inputWidth=[${host.inputWidthRange?.min},${host.inputWidthRange?.max}] boxSizing=${Object.keys(result.stats.boxSizings).join('/')} heights=${result.stats.heightsUnique.join('/')} rowGaps=${result.stats.rowGapsUnique.join('/')} labelGaps=${Array.from(new Set(result.stats.labelGaps)).join('/')}`)
      for (const grid of host.grids) {
        const parts = grid.inputs.map(row => `${row.field}:x=[${row.inputRect.left},${row.inputRect.right}] y=[${row.inputRect.top},${row.inputRect.bottom}] w=${row.inputRect.width} h=${row.inputRect.height} labelGap=${row.labelGap} textW=${row.textWidth}/contentW=${row.contentWidth}`)
        console.log(`    ${grid.preset} columns=[${grid.columns.join(' ')}] grid.x=[${grid.gridRect.left},${grid.gridRect.right}] w=${grid.gridRect.width} scrollOverflow=${grid.overflow} fieldGaps=${grid.fieldGaps.join(',')}`)
        console.log(`      ${parts.join('\n      ')}`)
      }
    }
    const focus = result.stats.focusChecks ?? []
    const contrastChecks = result.stats.contrast ?? []
    const roles = [...new Set(contrastChecks.map(item => item.role))]
    const contrastMin = Object.fromEntries(roles.map(role => [role, Math.min(...contrastChecks.filter(item => item.role === role).map(item => item.ratio))]))
    console.log(`  a11y: focusChecked=${focus.length} minTap=${Math.min(...focus.map(item => Math.min(item.width, item.height)))} allFocusableVisible=${focus.every(item => item.focusable && item.focusVisible)} ring=[${[...new Set(focus.map(item => `${item.outline}@${item.outlineOffset}px`))].join(' | ')}] minRingContrast=${Math.min(...focus.map(item => item.ringContrast))} contrastMin=${JSON.stringify(contrastMin)}`)
  }
}

async function main() {
  if (!existsSync(COMPONENT)) {
    console.error(`probe-settings-layout: ERROR 缺少组件 ${relative(ROOT, COMPONENT)}`)
    process.exitCode = 3
    return
  }
  const browser = findBrowser()
  if (browser === undefined) {
    console.error('probe-settings-layout: skipped：未找到本机 Chrome/Chromium/Edge；可设置 CHROME_PATH 后重跑（手动探针，不纳入 pnpm test）。')
    process.exitCode = 2
    return
  }
  const tmpDir = join(ROOT, '.dsh-orch', 'reports', `.probe-settings-layout-${process.pid}`)
  mkdirSync(dirname(tmpDir), { recursive: true })
  rmSync(tmpDir, { recursive: true, force: true })
  mkdirSync(tmpDir, { recursive: true })
  try {
    const entryPath = join(tmpDir, 'entry.tsx')
    writeFileSync(entryPath, entrySource(tmpDir), 'utf8')
    writeFileSync(join(tmpDir, 'bundle.js'), await bundle(entryPath, tmpDir), 'utf8')
    writeFileSync(join(tmpDir, 'measure.js'), MEASURE_SOURCE, 'utf8')
    const runs = []
    for (const run of RUNS) {
      const expect = { hostWidths: run.hostWidths, presetIds: PRESET_IDS, fields: FIELDS, fitValues: FIT_VALUES }
      const html = [
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>orch settings layout probe</title>',
        '<script>window.__orchPageErrors=[];window.addEventListener("error",function(e){window.__orchPageErrors.push(String(e.message||e.error))});</script>',
        '</head><body>',
        ...run.hostWidths.map(width => `<div class="probe-host" data-width="${width}" style="width:${width}px"></div>`),
        '<pre id="result"></pre>',
        `<script>window.__orchLayoutExpect = ${JSON.stringify(expect)};</script>`,
        '<script src="./bundle.js"></script>',
        '<script src="./measure.js"></script>',
        '</body></html>',
      ].join('\n')
      const htmlPath = join(tmpDir, `fixture-${run.name}.html`)
      writeFileSync(htmlPath, html, 'utf8')
      runs.push({ run, result: runBrowser(browser, run, htmlPath, tmpDir) })
    }
    if (JSON_ONLY) {
      console.log(JSON.stringify({ browser, runs }, null, 2))
    } else {
      console.log(`probe-settings-layout: browser=${browser}`)
      summarize(runs)
    }
    const failures = runs.flatMap(({ run, result }) => result.failures.map(failure => `[${run.name}] ${failure}`))
    const pageErrors = runs.flatMap(({ run, result }) => result.pageErrors.map(error => `[${run.name}] page error: ${error}`))
    const all = [...pageErrors, ...failures]
    if (all.length > 0) {
      if (!JSON_ONLY) for (const item of all) console.error(`FAIL ${item}`)
      console.error(`probe-settings-layout: FAIL（${all.length} 项）`)
      process.exitCode = 1
      return
    }
    const totals = runs.reduce((acc, { result }) => ({
      grids: acc.grids + result.hosts.reduce((sum, host) => sum + host.grids.length, 0),
      inputs: acc.inputs + result.hosts.reduce((sum, host) => sum + host.inputCount, 0),
    }), { grids: 0, inputs: 0 })
    if (!JSON_ONLY) console.log(`probe-settings-layout: PASS（${runs.length} 个实测宿主机内容宽，${totals.grids} 个预设网格，${totals.inputs} 个输入，0 项失败）`)
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // 浏览器 profile 偶尔延迟释放；临时目录位于 gitignored 的 .dsh-orch/reports/ 下，不影响结果。
    }
  }
}

main().catch((error) => {
  console.error(`probe-settings-layout: ERROR ${error && error.stack ? error.stack : String(error)}`)
  process.exitCode = 3
})
