'use strict'

/* ─────────── 布局：真实根（无虚拟根）的横/竖树与子树掌握度统计 ─────────── */

const NODE_D = 120
const NODE_R = NODE_D / 2
const COL_GAP = 68
const ROW_GAP = 18
const PAD = 32
const COL_PITCH = NODE_D + COL_GAP
const ROW_PITCH = NODE_D + ROW_GAP

function normalizeOrientation(value) {
  return value === 'vertical' ? 'vertical' : 'horizontal'
}

function buildLayout(terms, orientation) {
  const dir = normalizeOrientation(orientation)
  const byId = new Map(terms.map((term) => [term.id, term]))
  const children = new Map()
  const roots = []
  for (const term of terms) {
    const pid = typeof term.parentId === 'string' && byId.has(term.parentId) && term.parentId !== term.id ? term.parentId : null
    if (pid === null) {
      roots.push(term)
      continue
    }
    if (!children.has(pid)) children.set(pid, [])
    children.get(pid).push(term)
  }
  const byTime = (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.term || '').localeCompare(String(b.term || ''))
  for (const list of children.values()) {
    list.sort(byTime)
  }
  roots.sort(byTime)
  if (terms.length === 0) return { nodes: [], edges: [], width: 0, height: 0, rootCount: 0, orientation: dir }

  const nodes = []
  const nodeMap = new Map()
  const visited = new Set()
  let cursor = PAD
  let maxDepth = 0
  let topRootCount = 0

  // 横向：x 由深度决定、兄弟沿 y 排；竖向：y 由深度决定、兄弟沿 x 排。
  // 父节点在兄弟轴居中于它的第一个与最后一个子节点之间。
  const layoutNode = (term, depth) => {
    visited.add(term.id)
    if (depth > maxDepth) maxDepth = depth
    const node = {
      id: term.id,
      term,
      depth,
      x: dir === 'vertical' ? 0 : PAD + NODE_R + depth * COL_PITCH,
      y: dir === 'vertical' ? PAD + NODE_R + depth * COL_PITCH : 0,
      childIds: [],
    }
    nodeMap.set(term.id, node)
    nodes.push(node)
    const kids = (children.get(term.id) || []).filter((kid) => !visited.has(kid.id))
    const childNodes = kids.map((kid) => {
      return layoutNode(kid, depth + 1)
    })
    node.childIds = childNodes.map((child) => child.id)
    const axis = dir === 'vertical' ? 'x' : 'y'
    if (childNodes.length === 0) {
      node[axis] = cursor + NODE_R
      cursor += ROW_PITCH
    } else {
      node[axis] = (childNodes[0][axis] + childNodes[childNodes.length - 1][axis]) / 2
    }
    return node
  }

  for (const root of roots) {
    if (visited.has(root.id)) continue
    topRootCount += 1
    layoutNode(root, 0)
  }
  // 全是环时没有 parentId=null 的入口：按记录顺序挑一个节点当显示根，绝不隐藏。
  for (const term of terms) {
    if (visited.has(term.id)) continue
    topRootCount += 1
    layoutNode(term, 0)
  }

  const edges = []
  for (const node of nodes) {
    for (const childId of node.childIds) {
      const child = nodeMap.get(childId)
      if (child) edges.push({ from: node, to: child, key: `${node.id}->${childId}` })
    }
  }

  // 每个节点的子树三态统计（含自身）：用于圆形节点外围的分段掌握环。
  const memo = new Map()
  const counting = new Set()
  const tally = (id) => {
    if (memo.has(id)) return memo.get(id)
    if (counting.has(id)) return { draft: 0, learning: 0, known: 0, total: 0 }
    counting.add(id)
    const node = nodeMap.get(id)
    const out = { draft: 0, learning: 0, known: 0, total: 0 }
    if (node && node.term) {
      const status = node.term.status === 'learning' || node.term.status === 'known' ? node.term.status : 'draft'
      out[status] += 1
      out.total += 1
    }
    for (const childId of (node && node.childIds) || []) {
      const sub = tally(childId)
      out.draft += sub.draft
      out.learning += sub.learning
      out.known += sub.known
      out.total += sub.total
    }
    counting.delete(id)
    memo.set(id, out)
    return out
  }
  for (const node of nodes) node.progress = Object.assign({}, tally(node.id))
  // 按「深度 → 兄弟顺序」排序，保证 DOM 顺序稳定且便于屏幕阅读器按层读。
  if (dir === 'vertical') nodes.sort((a, b) => a.y - b.y || a.x - b.x)
  else nodes.sort((a, b) => a.x - b.x || a.y - b.y)

  const depthSize = PAD * 2 + NODE_D + maxDepth * COL_PITCH
  const crossSize = Math.max(NODE_D + 2 * PAD, cursor - ROW_GAP + PAD)
  const width = dir === 'vertical' ? crossSize : depthSize
  const height = dir === 'vertical' ? depthSize : crossSize
  return { nodes, edges, width, height, rootCount: topRootCount, orientation: dir }
}

/** 三次贝塞尔：横向从父圆右侧到子圆左侧；竖向从父圆底部到子圆顶部。 */
function edgePath(from, to, orientation) {
  if (normalizeOrientation(orientation) === 'vertical') {
    const x1 = from.x
    const y1 = from.y + NODE_R
    const x2 = to.x
    const y2 = to.y - NODE_R
    const mid = Math.max(20, (y2 - y1) / 2)
    return `M ${x1} ${y1} C ${x1} ${y1 + mid}, ${x2} ${y2 - mid}, ${x2} ${y2}`
  }
  const x1 = from.x + NODE_R
  const y1 = from.y
  const x2 = to.x - NODE_R
  const y2 = to.y
  const mid = Math.max(20, (x2 - x1) / 2)
  return `M ${x1} ${y1} C ${x1 + mid} ${y1}, ${x2 - mid} ${y2}, ${x2} ${y2}`
}

function charWidth(code, fontSize) {
  if (code === 0x2026) return fontSize
  if (code > 0x2e7f) return fontSize
  if (code === 0x20) return fontSize * 0.34
  return fontSize * 0.58
}

/** 按视觉宽度截断文本（CJK 记 1em，拉丁/数字约 0.58em）；省略号本身也计入宽度预算，不越界。 */
function fitLabel(value, maxWidth, fontSize) {
  const text = String(value == null ? '' : value)
  const chars = Array.from(text)
  let total = 0
  for (const ch of chars) total += charWidth(ch.codePointAt(0), fontSize)
  if (total <= maxWidth) return text
  const reserve = charWidth(0x2026, fontSize)
  let used = 0
  let out = ''
  for (const ch of chars) {
    const width = charWidth(ch.codePointAt(0), fontSize)
    if (used + width + reserve > maxWidth) break
    used += width
    out += ch
  }
  return out + '…'
}

/**
 * 圆形节点标题折行：优先在空格处断行；单个拉丁长词（函数名、标识符）放不下时按字符折行。
 * 超过 maxLines 的部分合并进最后一行并带省略号。
 */
function wrapLabel(value, maxWidth, fontSize, maxLines) {
  const limit = Math.max(1, maxLines || 2)
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  if (!text) return ['']
  const tokens = text.match(/[A-Za-z0-9_$./@#:%+*&'"-]+|[^\x00-\x7f]|\s+|./g) || [text]
  const spaceWidth = charWidth(0x20, fontSize)
  const lines = []
  let current = ''
  let used = 0
  const flush = () => {
    if (!current) return
    lines.push(current.replace(/\s+$/g, ''))
    current = ''
    used = 0
  }
  for (const token of tokens) {
    if (/^\s+$/.test(token)) {
      if (current && used + spaceWidth <= maxWidth) {
        current += ' '
        used += spaceWidth
      }
      continue
    }
    let tokenWidth = 0
    for (const ch of Array.from(token)) tokenWidth += charWidth(ch.codePointAt(0), fontSize)
    if (used + tokenWidth <= maxWidth) {
      current += token
      used += tokenWidth
      continue
    }
    if (current) flush()
    if (tokenWidth <= maxWidth) {
      current = token
      used = tokenWidth
      continue
    }
    for (const ch of Array.from(token)) {
      const width = charWidth(ch.codePointAt(0), fontSize)
      if (used + width > maxWidth && current) flush()
      current += ch
      used += width
    }
  }
  flush()
  if (lines.length > limit) {
    const head = lines.slice(0, limit - 1)
    const rest = lines.slice(limit - 1).join('')
    head.push(fitLabel(rest, maxWidth, fontSize))
    return head
  }
  return lines.length ? lines : ['']
}

module.exports = {
  NODE_D,
  NODE_R,
  COL_GAP,
  ROW_GAP,
  PAD,
  CARD_W: NODE_D,
  CARD_H: NODE_D,
  normalizeOrientation,
  buildLayout,
  edgePath,
  fitLabel,
  wrapLabel,
}
