import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
const zh = require('../src/client/locales/zh.cjs')
const en = require('../src/client/locales/en.cjs')
const { DESIGN_CSS } = require('../src/client/design.cjs')

test('工作台文案：中英文键集合完全一致，且值非空', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const [name, dict] of [['zh', zh], ['en', en]]) {
    for (const [key, value] of Object.entries(dict)) assert.equal(typeof value, 'string', `${name}.${key} 必须是字符串`)
    for (const [key, value] of Object.entries(dict)) assert.ok(value.trim().length > 0, `${name}.${key} 不应为空`)
  }
})

test('工作台文案：每个语言文件内没有重复定义的字面量键', () => {
  for (const rel of ['src/client/locales/zh.cjs', 'src/client/locales/en.cjs']) {
    const source = read(rel)
    const seen = new Map()
    for (const match of source.matchAll(/^\s*'([^']+)'\s*:/gm)) {
      const key = match[1]
      seen.set(key, (seen.get(key) || 0) + 1)
    }
    const dup = [...seen.entries()].filter(([, count]) => count > 1).map(([key]) => key)
    assert.deepEqual(dup, [], `${rel} 重复键：${dup.join(', ')}`)
    assert.ok(seen.size >= 100, `${rel} 键数量异常：${seen.size}`)
  }
})

test('工作台文案：展示组件里每个静态 t(\'key\') 在中英文都真实存在', () => {
  const dir = path.join(root, 'src/client/components')
  const missing = []
  let referenced = 0
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.cjs'))) {
    const source = fs.readFileSync(path.join(dir, name), 'utf8')
    for (const match of source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) {
      referenced += 1
      if (!(match[1] in zh)) missing.push(`zh ${name}: ${match[1]}`)
      if (!(match[1] in en)) missing.push(`en ${name}: ${match[1]}`)
    }
  }
  assert.ok(referenced > 100, `扫描到的静态文案引用太少：${referenced}`)
  assert.deepEqual(missing, [])
})

test('工作台样式：画布优先布局、焦点写作、浮层/提示与响应式规则都在产物 CSS 中', () => {
  for (const selector of [
    '.dt-shell', '.dt-top', '.dt-stats', '.dt-index', '.dt-canvas', '.dt-stage',
    '.dt-side', '.dt-resizer', '.dt-pop-layer', '.dt-toast', '.dt-main-focus',
    '.dt-note-input', '.dt-detail.is-focus .dt-textarea.dt-note-input',
  ]) assert.ok(DESIGN_CSS.includes(selector), `DESIGN_CSS 缺少 ${selector}`)
  assert.ok(DESIGN_CSS.includes('@container'), '应有容器查询以适配窄右栏')
  assert.ok(DESIGN_CSS.includes('prefers-reduced-motion'), '应有减少动态效果的无障碍降级')
  assert.ok(/\.dt-note-input\{[^}]*min-height:1[89]0px/.test(DESIGN_CSS), '普通笔记输入区应有明显更大的最小高度')
  assert.ok(/\.dt-detail\.is-focus .*!important/.test(DESIGN_CSS), '专注写作应覆盖内联高度以填满面板')
})

test('工作台样式：新增 design.cjs 不写死主题色，只用主题变量/派生色', () => {
  // 允许 color-mix(in srgb,var(--dt-*) …) 做通透派生。
  // v8 遗留的设计层允许在 var(--dsw-alias-*, fallback) 内写兜底色；除此之外不应出现有色硬编码。
  const lines = DESIGN_CSS.split(/\r?\n/)
  const strayHex = lines.filter((line) => /#[0-9a-fA-F]{3,8}\b/.test(line) && !line.includes('var(--dsw-alias-'))
  assert.deepEqual(strayHex, [], 'hex 只允许作为真实主题变量的兜底值')
  const rgbChannels = [...DESIGN_CSS.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)]
    .map((match) => match.slice(1, 4).map(Number))
  for (const [r, g, b] of rgbChannels) {
    assert.ok((r === g && g === b) || (r === 255 && g === 255 && b === 255), `有色硬编码 rgba(${r},${g},${b}) 应改用主题变量`)
  }
  assert.ok(DESIGN_CSS.includes('color-mix(in srgb'), '应由真实主题变量派生层次色')
  const workbench = DESIGN_CSS.slice(DESIGN_CSS.indexOf('/* ── 工作台胶水（WS4）'))
  assert.ok(workbench.length > 1000, '应存在 v9 工作台胶水样式段')
  assert.ok((workbench.match(/!important/g) || []).length <= 8, '新工作台样式里 !important 应克制使用')
})

test('工作台结构：旧 v8 三块堆叠文案/旧模式不再作为 TermsPanel 主结构', () => {
  const panel = read('src/client/components/TermsPanel.cjs')
  // 新版主结构：顶栏 + 画布（索引/图谱）+ 可收起侧栏；详情专注模式用独立布局而不是把旧三块简单加高。
  for (const marker of ['OverviewBar', 'TermIndex', 'TermGraph', 'TermDetailSection', 'CollectPopover', 'dt-main-focus', 'ResizeObserver']) {
    assert.ok(panel.includes(marker), `TermsPanel 缺少 ${marker}`)
  }
  assert.ok(!panel.includes('graph.toolbar.reset'), '旧缩放工具条的复位按钮引用应已移除')
})

test('v10 Orbit：索引可收起并记忆偏好，树横向生长且圆形节点随缩放生效', () => {
  const index = read('src/client/components/TermIndex.cjs')
  const graph = read('src/client/components/TermGraph.cjs')
  const zhSource = read('src/client/locales/zh.cjs')
  const enSource = read('src/client/locales/en.cjs')
  // 索引收起：可访问状态、本地偏好、折叠时隐藏筛选正文
  assert.ok(index.includes('dsh-terms.index.collapsed.v1'))
  assert.ok(index.includes('data-dsh-terms-index-toggle'))
  assert.ok(index.includes("'aria-expanded'"))
  assert.ok(index.includes('is-collapsed'))
  assert.ok(zhSource.includes("'index.collapse'") && enSource.includes("'index.expand'"))
  // 工作台从纵向堆叠改为索引侧轨 + 画布网格，收起时画布占满整行
  assert.match(DESIGN_CSS, /\.dt-canvas\{display:grid;/)
  assert.match(DESIGN_CSS, /\.dt-canvas>\.dt-index\.is-collapsed\{/)
  assert.match(DESIGN_CSS, /\.dt-index-toggle\{[^}]*white-space:nowrap/)
  // 圆形节点：每个术语节点渲染 circle 与圆形轮廓声明，不再使用方形节点外形
  assert.ok(graph.includes("'data-node-shape': 'circle'"))
  assert.ok(graph.includes("className: 'dt-node-disc', cx: 0, cy: 0, r: NODE_R"))
  assert.ok(!graph.includes("'data-node-shape': 'rect'"))
  // 缩放必须真正作用到 SVG 尺寸，并在容器尺寸变化（收起/展开索引）后自动重新适应
  assert.ok(graph.includes('Math.round(layout.width * zoom)'), 'SVG 宽度应乘以 zoom')
  assert.ok(graph.includes('Math.round(layout.height * zoom)'), 'SVG 高度应乘以 zoom')
  assert.ok(graph.includes('new ResizeObserver'), '画布应在可用宽度变化后自动 fit')
})
