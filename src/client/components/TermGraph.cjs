'use strict'

const { h, memo, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } = require('../runtime.cjs')
const { NODE_R, buildLayout, edgePath, fitLabel, wrapLabel } = require('../layout.cjs')
const { chainOf } = require('../domain/tree.cjs')
const { Icon } = require('./Icon.cjs')
const { Tip } = require('./Tip.cjs')

const STATUS_FILL = { draft: 'var(--dt-amber)', learning: 'var(--dt-accent)', known: 'var(--dt-green)' }
const RING_R = NODE_R - 5.6
const TITLE_FONT = 12.3
const TITLE_MAX_W = 82
const TITLE_LINE_H = 15.4
const META_FONT = 9.4
const META_MAX_W = 70
const ORIENTATION_KEY = 'dsh-terms.orientation'

function readOrientation() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(ORIENTATION_KEY) === 'vertical' ? 'vertical' : 'horizontal'
  } catch {
    return 'horizontal'
  }
}

function trace(kind) {
  if (typeof window !== 'undefined' && Array.isArray(window.__DSH_TERMS_RENDER_LOG__)) window.__DSH_TERMS_RENDER_LOG__.push(kind)
}

/**
 * 圆形节点外围的分段掌握环：从 12 点方向顺时针，已掌握 → 学习中 → 草稿按比例排布。
 * 它替代了旧卡片底部的 2px 直条，统计口径不变（整棵子树含自身），空间占用却收进节点轮廓里。
 */
function ProgressRing(props) {
  const { progress } = props
  if (!progress || !progress.total) return null
  const parts = [
    { key: 'known', count: progress.known, fill: STATUS_FILL.known },
    { key: 'learning', count: progress.learning, fill: STATUS_FILL.learning },
    { key: 'draft', count: progress.draft, fill: STATUS_FILL.draft },
  ].filter((part) => part.count > 0)
  let offset = 0
  const arcs = parts.map((part) => {
    const share = (part.count / progress.total) * 100
    const gap = parts.length > 1 ? Math.min(1.8, share / 3) : 0
    const dash = Math.max(0.8, share - gap)
    const arc = h('circle', {
      key: part.key, cx: 0, cy: 0, r: RING_R, fill: 'none', stroke: part.fill, strokeWidth: 2.7,
      strokeLinecap: 'round', pathLength: 100, transform: 'rotate(-90)',
      strokeDasharray: share >= 99.99 ? undefined : `${dash} ${100 - dash}`,
      strokeDashoffset: share >= 99.99 ? undefined : `${-offset}`,
    })
    offset += share
    return arc
  })
  return h(
    'g',
    { 'data-node-progress': `${progress.draft}/${progress.learning}/${progress.known}`, 'aria-hidden': 'true' },
    h('circle', { cx: 0, cy: 0, r: RING_R, fill: 'none', stroke: 'color-mix(in srgb, var(--dt-ink3) 17%, transparent)', strokeWidth: 2.7 }),
    arcs,
  )
}

/**
 * 单个圆形术语节点（纯展示 + React.memo）。圆心即布局坐标 (node.x, node.y)；
 * 标题折成最多两行居中，状态写在下方，子树三态统计沿圆周一圈显示。
 * 缩放/平移只改外层滚动视口，不让节点重渲染；选中/焦点/链路变化只影响 props 改变的那些圆。
 */
const GraphNode = memo(function GraphNode(props) {
  const { node, t, selected, focused, onChain, onSelect, onToggleFocus, onQuickAdd } = props
  trace(`node:${node.id}`)
  const term = node.term || {}
  const status = term.status === 'learning' || term.status === 'known' ? term.status : 'draft'
  const statusLabel = t(`status.${status}`)
  const statusColor = STATUS_FILL[status]
  const rawTitle = String(term.term || '')
  const titleLines = wrapLabel(rawTitle, TITLE_MAX_W, TITLE_FONT, 2)
  const childCount = node.childIds ? node.childIds.length : 0
  const hasNote = !!(term.note && String(term.note).trim())
  const secondary = childCount > 0 ? t('node.children', { n: childCount }) : hasNote ? t('node.hasNote') : ''
  const fill = selected
    ? 'color-mix(in srgb, var(--dt-accent) 12%, var(--dt-elevated))'
    : onChain
      ? 'color-mix(in srgb, var(--dt-accent) 7%, var(--dt-elevated))'
      : 'color-mix(in srgb, var(--dt-elevated) 64%, var(--dt-surface))'
  const stroke = selected
    ? 'color-mix(in srgb, var(--dt-accent) 82%, var(--dt-line))'
    : onChain || focused
      ? 'color-mix(in srgb, var(--dt-accent) 44%, var(--dt-line))'
      : `color-mix(in srgb, ${statusColor} 40%, var(--dt-line))`
  const activate = () => onSelect(node.id)
  const aria = `${rawTitle}，${statusLabel}${childCount ? `，${t('node.children', { n: childCount })}` : ''}${hasNote ? `，${t('node.hasNote')}` : ''}${focused ? `，${t('focus.label')}` : ''}`
  const tooltip = [rawTitle, statusLabel, secondary].filter(Boolean).join(' · ')
  const firstBaseline = titleLines.length > 1 ? -11.5 : 1.5
  const quickAt = Math.round(NODE_R * 0.72)
  return h(
    'g',
    {
      className: 'dt-node', transform: `translate(${node.x} ${node.y})`, 'data-term-node': node.id, 'data-node-shape': 'circle',
      role: 'button', tabIndex: 0, 'aria-label': aria, 'aria-pressed': selected ? 'true' : 'false',
      onClick: (event) => { event.stopPropagation(); activate() },
      onKeyDown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); activate() }
        if (event.key === 'f' || event.key === 'F') { event.preventDefault(); event.stopPropagation(); onToggleFocus(node.id) }
      },
    },
    h('title', null, tooltip),
    selected ? h('circle', { cx: 0, cy: 0, r: NODE_R + 6.5, fill: 'color-mix(in srgb, var(--dt-accent) 9%, transparent)', stroke: 'color-mix(in srgb, var(--dt-accent) 30%, transparent)', strokeWidth: 4.2, 'aria-hidden': 'true' }) : null,
    focused ? h('circle', { cx: 0, cy: 0, r: NODE_R + 3.2, fill: 'none', stroke: 'color-mix(in srgb, var(--dt-accent) 44%, transparent)', strokeWidth: 1.3, 'aria-hidden': 'true' }) : null,
    h('circle', { className: 'dt-node-disc', cx: 0, cy: 0, r: NODE_R, fill, stroke, strokeWidth: selected ? 1.7 : 1.25 }),
    h(ProgressRing, { progress: node.progress }),
    titleLines.map((line, index) =>
      h('text', {
        key: `title-${index}`, x: 0, y: firstBaseline + index * TITLE_LINE_H, fontSize: TITLE_FONT, fontWeight: 665,
        fill: 'var(--dt-ink)', textAnchor: 'middle', letterSpacing: '.005em',
      }, line),
    ),
    h('text', { x: 0, y: 22, fontSize: 10.3, fontWeight: 650, fill: statusColor, textAnchor: 'middle', letterSpacing: '.02em' }, statusLabel),
    secondary ? h('text', { x: 0, y: 34.2, fontSize: META_FONT, fontWeight: 480, fill: 'var(--dt-ink3)', textAnchor: 'middle' }, fitLabel(secondary, META_MAX_W, META_FONT)) : null,
    hasNote
      ? h(
          'g',
          { className: 'dt-node-note', 'data-node-note': 'true', transform: 'translate(34 -33)', fill: 'none', stroke: 'var(--dt-accent)', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round', opacity: 0.9, 'aria-hidden': 'true' },
          h('path', { d: 'M -3.1 -4 H 3.1 V 4.2 L 0 1.8 L -3.1 4.2 Z' }),
        )
      : null,
    focused
      ? h(
          'g',
          { className: 'dt-focus-badge', 'aria-hidden': 'true' },
          h('rect', { x: 23, y: -NODE_R - 10.5, width: 38, height: 17, rx: 8.5, fill: 'color-mix(in srgb, var(--dt-accent) 24%, var(--dt-elevated))', stroke: 'color-mix(in srgb, var(--dt-accent) 48%, transparent)', strokeWidth: 1 }),
          h('text', { x: 42, y: -NODE_R + 1.8, fontSize: 9, fontWeight: 680, fill: 'var(--dt-accent)', textAnchor: 'middle', letterSpacing: '.04em' }, t('graph.focusBadge')),
        )
      : null,
    onQuickAdd
      ? h(
          'g',
          {
            className: 'dt-node-add', 'data-node-quick-add': node.id, role: 'button', 'aria-label': `${t('collect.title')} · ${rawTitle}`,
            transform: `translate(${quickAt} ${quickAt})`,
            onPointerDown: (event) => event.stopPropagation(),
            onClick: (event) => { event.stopPropagation(); onQuickAdd(node.id) },
          },
          h('circle', { cx: 0, cy: 0, r: 10.5, fill: 'var(--dt-accent)', stroke: 'var(--dt-canvas-ring, var(--dt-base))', strokeWidth: 2 }),
          h('path', { d: 'M -3.6 0 H 3.6 M 0 -3.6 V 3.6', stroke: 'var(--dt-oncolor)', strokeWidth: 1.6, strokeLinecap: 'round', fill: 'none' }),
        )
      : null,
  )
})

/** 场景层（React.memo）：仅布局 / 选中 / 焦点 / 文案变化才重算边和节点。 */
const GraphScene = memo(function GraphScene(props) {
  const { layout, zoom, t, selectedId, focusId, activeChain, onSelect, onToggleFocus, onQuickAdd } = props
  trace('scene')
  return h(
    'svg',
    {
      className: 'dt-graph-svg', width: Math.max(1, Math.round(layout.width * zoom)), height: Math.max(1, Math.round(layout.height * zoom)), viewBox: `0 0 ${layout.width} ${layout.height}`,
      role: 'group', 'aria-label': t('graph.label'), style: { display: 'block', userSelect: 'none' }, 'data-dsh-terms-graph': 'true', 'data-graph-orientation': layout.orientation,
    },
    h(
      'g',
      { fill: 'none', strokeLinecap: 'round' },
      layout.edges.map((edge) => {
        const active = activeChain.has(edge.from.id) && activeChain.has(edge.to.id)
        const childStatus = edge.to.term && edge.to.term.status
        const base = STATUS_FILL[childStatus] || 'var(--dt-ink3)'
        return h('path', {
          key: edge.key, d: edgePath(edge.from, edge.to, layout.orientation), 'data-edge': edge.key,
          stroke: active ? 'color-mix(in srgb, var(--dt-accent) 82%, var(--dt-elevated))' : `color-mix(in srgb, ${base} 36%, var(--dt-line2))`,
          strokeWidth: active ? 2.1 : 1.45, opacity: active ? 1 : 0.8, 'data-active-edge': active ? 'true' : 'false',
        })
      }),
    ),
    layout.nodes.map((node) => {
      const selected = node.id === selectedId
      const focused = node.id === focusId
      return h(GraphNode, {
        key: node.id, node, t, selected, focused, onChain: activeChain.has(node.id),
        onSelect, onToggleFocus, onQuickAdd,
      })
    }),
  )
})

/**
 * 画布外壳：负责视口手势（滚轮上下 / Shift+滚轮左右 / Ctrl+滚轮锚点缩放 / 左键拖动 / 双击空白复位）。
 * 自身缩放重渲染不会把脏更新传播进场景与节点；删除全部 ±/⤢ 按钮，仅保留角落状态胶囊（比例 + 适应 + 手势帮助）。
 */
function TermGraph(props) {
  const { doc, t, onSelect, onToggleFocus, onQuickAdd } = props
  const [orientation, setOrientation] = useState(readOrientation)
  const layout = useMemo(() => buildLayout(doc.terms || [], orientation), [doc.terms, orientation])
  const [zoom, setZoom] = useState(1)
  const [, setDragging] = useState(false)
  const scrollerRef = useRef(null)
  const dragRef = useRef(null)
  const zoomRef = useRef(1)
  const anchorRef = useRef(null)
  zoomRef.current = zoom

  const chain = useMemo(() => {
    const start = doc.selectedId || doc.focusId
    const out = start ? chainOf(doc.terms || [], start) : new Set()
    return out
  }, [doc.terms, doc.selectedId, doc.focusId])

  const fit = useCallback(() => {
    const el = scrollerRef.current
    if (!el || !layout.nodes.length) return
    anchorRef.current = null
    const usableW = Math.max(160, (el.clientWidth || 640) - 28)
    // 横向树可能又宽又高：适应视图时同时约束两个方向，避免同层兄弟多时底部被裁掉。
    const height = el.clientHeight || 0
    const usableH = height > 0 ? Math.max(140, height - 28) : Number.POSITIVE_INFINITY
    const next = Math.min(1.08, Math.max(0.34, Math.min(usableW / layout.width, usableH / layout.height)))
    zoomRef.current = next
    setZoom(Number(next.toFixed(2)))
  }, [layout.width, layout.height, layout.nodes.length])

  useEffect(() => { fit() }, [fit])

  // 收起/展开术语索引、拖拽详情栏宽度或窗口缩放后，画布可用空间会变化：自动重新适配视图。
  useEffect(() => {
    const el = scrollerRef.current
    if (!el || typeof ResizeObserver !== 'function') return
    let lastW = el.clientWidth
    let lastH = el.clientHeight
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (frame) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = 0
        const w = el.clientWidth
        const h = el.clientHeight
        if (Math.abs(w - lastW) < 2 && Math.abs(h - lastH) < 2) return
        lastW = w
        lastH = h
        fit()
      })
    })
    observer.observe(el)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [fit])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el || typeof el.addEventListener !== 'function') return
    const onWheel = (event) => {
      event.preventDefault()
      if (event.ctrlKey || event.metaKey) {
        const rect = el.getBoundingClientRect()
        const px = event.clientX - rect.left
        const py = event.clientY - rect.top
        const current = zoomRef.current
        anchorRef.current = { px, py, wx: (el.scrollLeft + px) / current, wy: (el.scrollTop + py) / current }
        const raw = event.deltaY !== 0 ? event.deltaY : event.deltaX
        const factor = raw < 0 ? 1.12 : 1 / 1.12
        const next = Math.min(2.6, Math.max(0.35, current * factor))
        zoomRef.current = next
        setZoom(Number(next.toFixed(3)))
        return
      }
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(1, el.clientHeight) : 1
      const dx = (event.deltaX || 0) * unit
      const dy = (event.deltaY || 0) * unit
      if (event.shiftKey) el.scrollLeft += dy !== 0 ? dy : dx
      else if (Math.abs(dx) > Math.abs(dy)) el.scrollLeft += dx
      else el.scrollTop += dy
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  useLayoutEffect(() => {
    const el = scrollerRef.current
    const anchor = anchorRef.current
    if (!el || !anchor) return
    el.scrollLeft = anchor.wx * zoom - anchor.px
    el.scrollTop = anchor.wy * zoom - anchor.py
  }, [zoom])

  const endDrag = useCallback(() => {
    dragRef.current = null
    setDragging(false)
  }, [])
  const onPointerDown = useCallback((event) => {
    if (event.button !== 0 || !event.currentTarget) return
    dragRef.current = {
      x: event.clientX, y: event.clientY, left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop,
      moved: false, id: event.pointerId, el: event.currentTarget,
    }
  }, [])
  const onPointerMove = useCallback((event) => {
    const drag = dragRef.current
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true
      setDragging(true)
      try { if (drag.el.setPointerCapture && drag.id !== undefined) drag.el.setPointerCapture(drag.id) } catch { /* 可选指针捕获 */ }
    }
    if (drag.moved) {
      drag.el.scrollLeft = drag.left - dx
      drag.el.scrollTop = drag.top - dy
    }
  }, [])
  const consumeDrag = useCallback(() => {
    const drag = dragRef.current
    const moved = !!(drag && drag.moved)
    if (drag) dragRef.current = null
    setDragging(false)
    return moved
  }, [])
  const handleClick = useCallback((event) => {
    const moved = consumeDrag()
    if (moved) return
    if (event.target && event.target.closest && event.target.closest('[data-term-node]')) return
    onSelect(null)
  }, [consumeDrag, onSelect])
  const handleDoubleClick = useCallback((event) => {
    if (event.target && event.target.closest && event.target.closest('[data-term-node]')) return
    fit()
  }, [fit])

  const toggleOrientation = useCallback(() => {
    setOrientation((previous) => {
      const next = previous === 'horizontal' ? 'vertical' : 'horizontal'
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(ORIENTATION_KEY, next)
      } catch {
        // 隐私模式等场景下无法持久化，仅本次会话生效。
      }
      return next
    })
  }, [])

  const focusTerm = doc.focusId ? (doc.terms || []).find((term) => term.id === doc.focusId) : null
  const focusPath = useMemo(() => {
    if (!focusTerm) return ''
    const byId = new Map((doc.terms || []).map((term) => [term.id, term]))
    const names = []
    const seen = new Set()
    let current = focusTerm
    while (current && !seen.has(current.id)) {
      seen.add(current.id)
      names.unshift(current.term)
      current = current.parentId ? byId.get(current.parentId) : null
    }
    return names.join(' › ')
  }, [focusTerm, doc.terms])

  const scrollerProps = {
    ref: scrollerRef, className: 'dt-graph', style: { cursor: dragRef.current && dragRef.current.moved ? 'grabbing' : undefined },
    onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag, onPointerLeave: (event) => { if (dragRef.current) endDrag(event) },
    onClick: handleClick, onDoubleClick: handleDoubleClick, 'data-dsh-terms-scroller': 'true',
  }

  if (!layout.nodes.length) {
    return h(
      'div',
      { className: 'dt-graph-shell', 'data-dsh-terms-empty': 'true' },
      h(
        'div',
        { className: 'dt-empty' },
        h('div', { className: 'dt-empty-art' }, h(Icon, { name: 'tree', size: 38, strokeWidth: 1.4 })),
        h('div', { className: 'dt-empty-title' }, t('graph.empty.title')),
        h('div', { className: 'dt-empty-hint' }, t('graph.empty.hint')),
        h('button', { type: 'button', className: 'dt-btn is-accent', 'data-dsh-terms-empty-cta': 'true', onClick: (event) => { event.stopPropagation(); if (onQuickAdd) onQuickAdd('') } }, h(Icon, { name: 'plus', size: 14, strokeWidth: 2 }), t('graph.empty.cta')),
      ),
    )
  }

  return h(
    'div',
    { className: 'dt-graph-shell' },
    h('div', Object.assign({}, scrollerProps, { 'data-zoom': String(zoom) }), h(GraphScene, { layout, zoom, t, selectedId: doc.selectedId, focusId: doc.focusId, activeChain: chain, onSelect, onToggleFocus, onQuickAdd })),
    focusTerm
      ? h('div', { className: 'dt-float-tag', 'data-dsh-terms-float-focus': 'true' }, h(Icon, { name: 'target', size: 12, strokeWidth: 1.8, style: { color: 'var(--dt-accent)', flex: '0 0 auto' } }), h('span', null, t('focus.label')), h('b', null, focusPath || focusTerm.term))
      : null,
    h(
      'div',
      { className: 'dt-zoom', 'data-dsh-terms-zoom': 'true', role: 'group', 'aria-label': t('graph.zoomIn') },
      h('span', { className: 'dt-zoom-pct', 'data-zoom-pct': 'true', 'aria-live': 'polite' }, `${Math.round(zoom * 100)}%`),
      h(
        Tip,
        { label: t(orientation === 'horizontal' ? 'graph.toVerticalHint' : 'graph.toHorizontalHint'), align: 'end' },
        h(
          'button',
          {
            type: 'button', className: 'dt-zoom-btn', 'data-dsh-terms-orientation-toggle': 'true',
            'aria-label': t(orientation === 'horizontal' ? 'graph.toVerticalHint' : 'graph.toHorizontalHint'),
            onClick: (event) => { event.stopPropagation(); toggleOrientation() },
          },
          orientation === 'horizontal' ? '↔ ' : '↕ ',
          t(orientation === 'horizontal' ? 'graph.orientationHorizontal' : 'graph.orientationVertical'),
        ),
      ),
      h('button', { type: 'button', className: 'dt-zoom-btn', 'data-dsh-terms-fit': 'true', onClick: (event) => { event.stopPropagation(); fit() } }, t('graph.fit')),
      h(Tip, { label: t('graph.hint'), align: 'end' }, h('button', { type: 'button', className: 'dt-zoom-btn', 'aria-label': t('graph.helpAria'), onClick: (event) => event.stopPropagation() }, h(Icon, { name: 'help', size: 13 }))),
    ),
  )
}

module.exports = { TermGraph }
