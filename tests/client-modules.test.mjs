import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const utils = require('../src/client/utils.cjs')
const layout = require('../src/client/layout.cjs')
const { store } = require('../src/client/runtime/terms.cjs')

test('utils：fmt / parseTerms / pathOf / chainOf', () => {
  assert.equal(utils.fmt('共 {n} 个 {what}', { n: 3, what: '术语' }), '共 3 个 术语')
  assert.equal(utils.fmt('保留 {missing}', { n: 1 }), '保留 {missing}')
  assert.deepEqual(utils.parseTerms(' 索引, 隔离级别，回表、B+树; 覆盖索引；事务\n\n'), ['索引', '隔离级别', '回表', 'B+树', '覆盖索引', '事务'])
  assert.deepEqual(utils.parseTerms('a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,q,r,s,t,u,v,w,x,y,z,A,B,C,D,E,F,G,H,I,J,K,L,M,N,O,P,Q,R,S,T,U,V,W,X,Y').length, 50)

  const terms = [
    { id: 'db', term: '数据库', parentId: null },
    { id: 'idx', term: '索引', parentId: 'db' },
    { id: 'btree', term: 'B+树', parentId: 'idx' },
  ]
  assert.deepEqual(utils.pathOf(terms, 'btree'), ['数据库', '索引', 'B+树'])
  assert.deepEqual([...utils.chainOf(terms, 'btree')], ['btree', 'idx', 'db'])
  assert.deepEqual(utils.chainOf(terms, 'missing').size, 1)
  assert.equal(utils.nowIso().endsWith('Z'), true)
  assert.match(utils.uid(), /^t_/)
  assert.ok(utils.truncate('abcdefghijklmnopqrstuvwxyz', 100).endsWith('…'))
})

test('layout：真实根横向树向右分层，父节点纵向居中于子节点，圆形节点互不重叠', () => {
  const terms = [
    { id: 'a', term: '数据库', parentId: null, createdAt: '2026-01-01' },
    { id: 'b', term: '索引', parentId: 'a', createdAt: '2026-01-02' },
    { id: 'c', term: '事务', parentId: 'a', createdAt: '2026-01-03' },
    { id: 'd', term: 'B+树', parentId: 'b', createdAt: '2026-01-04' },
  ]
  const { nodes, edges, rootCount, width, height } = layout.buildLayout(terms)
  const byId = new Map(nodes.map((node) => [node.id, node]))
  assert.equal(rootCount, 1)
  assert.equal(nodes.length, 4, '不再产生「全部术语」虚拟根')
  assert.equal(layout.ROOT_ID, undefined)
  assert.equal(edges.length, 3)
  // 第一个术语（唯一真实根）深度为 0，其余按真实父子关系递增。
  assert.deepEqual(['a', 'b', 'd', 'c'].map((id) => [id, byId.get(id).depth]), [['a', 0], ['b', 1], ['d', 2], ['c', 1]])
  // x 只由层级决定：根在左，越深越靠右；y 由叶子槽位自下而上回流。
  assert.equal(byId.get('a').x, layout.PAD + layout.NODE_R)
  assert.equal(byId.get('b').x - byId.get('a').x, layout.NODE_D + layout.COL_GAP)
  assert.ok(byId.get('a').x < byId.get('b').x && byId.get('b').x < byId.get('d').x)
  assert.equal(byId.get('b').x, byId.get('c').x, '同一层的节点共享 x')
  assert.equal(byId.get('a').y, (byId.get('b').y + byId.get('c').y) / 2, '父节点在纵向上居中于第一个与最后一个子节点')
  assert.ok(byId.get('d').y < byId.get('c').y, '深度优先遍历：先访问的子树叶子占据更靠上的行')
  assert.equal(byId.get('b').y, byId.get('d').y, '只有一个子节点时父子同高')
  assert.equal(layout.NODE_D, 120)
  assert.equal(layout.NODE_R, 60)
  for (const node of nodes) {
    assert.equal(typeof node.progress.total, 'number')
    assert.ok(node.x - layout.NODE_R >= layout.PAD && node.y - layout.NODE_R >= layout.PAD, '圆形节点应落在画布内边距之内')
    assert.ok(node.x + layout.NODE_R <= width && node.y + layout.NODE_R <= height, '圆形节点不应超出画布边界')
  }
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const distance = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y)
      assert.ok(distance >= layout.NODE_D, `节点 ${nodes[i].id} 与 ${nodes[j].id} 的圆形轮廓发生重叠`)
    }
  }
  const edgeD = layout.edgePath(byId.get('a'), byId.get('b'))
  assert.match(edgeD, /^M 152 161 C /)
  assert.ok(edgeD.includes('C'), '横向层级边使用水平三次贝塞尔')
  assert.equal(edges.every((edge) => edge.from.depth < edge.to.depth), true)
  assert.equal(layout.buildLayout([]).nodes.length, 0)
})

test('layout：竖向树向下分层，父节点在横向上居中，横竖切换保持同一批节点', () => {
  const terms = [
    { id: 'a', term: '数据库', parentId: null, createdAt: '2026-01-01' },
    { id: 'b', term: '索引', parentId: 'a', createdAt: '2026-01-02' },
    { id: 'c', term: '事务', parentId: 'a', createdAt: '2026-01-03' },
    { id: 'd', term: 'B+树', parentId: 'b', createdAt: '2026-01-04' },
  ]
  const v = layout.buildLayout(terms, 'vertical')
  assert.equal(v.orientation, 'vertical')
  const byId = new Map(v.nodes.map((node) => [node.id, node]))
  assert.equal(v.rootCount, 1)
  assert.equal(v.nodes.length, 4)
  assert.equal(v.edges.length, 3)
  assert.equal(byId.get('a').y, layout.PAD + layout.NODE_R)
  assert.equal(byId.get('b').y - byId.get('a').y, layout.NODE_D + layout.COL_GAP)
  assert.equal(byId.get('d').y - byId.get('b').y, layout.NODE_D + layout.COL_GAP)
  assert.equal(byId.get('b').y, byId.get('c').y, '同一层共享 y')
  assert.equal(byId.get('d').x, byId.get('b').x, '只有一个子节点时父子同列')
  assert.equal(byId.get('a').x, (byId.get('b').x + byId.get('c').x) / 2, '父节点横向居中')
  assert.ok(byId.get('b').x < byId.get('c').x, '先访问的子树在左侧')
  for (const node of v.nodes) {
    assert.ok(node.x - layout.NODE_R >= layout.PAD && node.y - layout.NODE_R >= layout.PAD)
    assert.ok(node.x + layout.NODE_R <= v.width && node.y + layout.NODE_R <= v.height)
  }
  for (let i = 0; i < v.nodes.length; i += 1) {
    for (let j = i + 1; j < v.nodes.length; j += 1) {
      assert.ok(Math.hypot(v.nodes[i].x - v.nodes[j].x, v.nodes[i].y - v.nodes[j].y) >= layout.NODE_D)
    }
  }
  const edgeD = layout.edgePath(byId.get('a'), byId.get('b'), 'vertical')
  assert.equal(edgeD, 'M 161 152 C 161 186, 92 186, 92 220')
  assert.deepEqual(v.nodes.map((node) => node.id).sort(), terms.map((term) => term.id).sort())
  // 历史多根数据仍可显示；不合法指向的孤儿也会被显示为根，而不是隐藏。
  const multi = layout.buildLayout([...terms, { id: 'x', term: '遗孤', parentId: 'missing', createdAt: '2026-01-05' }])
  assert.equal(multi.rootCount, 2)
  assert.equal(multi.nodes.length, 5)
})

test('layout：圆形节点标题折行（中文按字、拉丁长词按字符、超行省略）与 fitLabel', () => {
  assert.deepEqual(layout.wrapLabel('数据库索引体系', 82, 12.3, 2), ['数据库索引体', '系'])
  assert.deepEqual(layout.wrapLabel('   ', 82, 12.3, 2), [''])
  assert.deepEqual(layout.wrapLabel('adaptive load', 82, 12.3, 2), ['adaptive', 'load'])
  const long = layout.wrapLabel('authentication authorization', 82, 12.3, 2)
  assert.equal(long.length, 2)
  assert.equal(long[0], 'authenticat')
  assert.ok(long[1].endsWith('…'), '超过两行的余文在第二行以省略号收尾')
  assert.ok(long[1].startsWith('ion'), '第二行接着上一词的剩余字符')
  assert.equal(layout.fitLabel('abcdefgh', 30, 10), 'abc…')
  assert.equal(layout.fitLabel('短词', 80, 10), '短词')
})

test('store.stage：已有术语只提示并选中，不再抛 ReferenceError；新词只进待收框', async () => {
  const originalFetch = globalThis.fetch
  const cwd = path.join(os.tmpdir(), `dsh-terms-client-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const serverDoc = {
    version: 1,
    rev: 2,
    updatedAt: '2026-01-01T00:00:00.000Z',
    terms: [
      {
        id: 't_existing',
        term: '索引',
        aliases: [],
        parentId: null,
        note: '',
        status: 'draft',
        sources: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  }
  let fetchCount = 0
  globalThis.fetch = async (url) => {
    fetchCount += 1
    assert.match(String(url), /\/api\/dsh-terms\/tree\?cwd=/)
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, file: path.join(cwd, '.dsh', 'terms', 'terms.json'), doc: serverDoc }),
    }
  }
  try {
    assert.equal(await store.load(cwd), true)
    const notices = []
    const t = (key) => {
      notices.push(key)
      return key === 'selection.exists' ? '「{term}」已在树里，已选中该节点' : key
    }
    const source = { sessionId: 's1', messageId: 'm1', turn: 'turn-1', quote: '索引' }

    const exists = store.stage(cwd, '索引', source, t)
    assert.equal(exists, 'exists')
    assert.equal(store.get(cwd).selectedId, 't_existing')
    assert.equal(store.get(cwd).staged.length, 0)
    assert.equal(notices.length, 1)
    assert.equal(notices[0], 'selection.exists')
    assert.equal(store.get(cwd).notice, '「索引」已在树里，已选中该节点')

    // 没有翻译函数时走兜底 key，不抛错也不误写盘
    assert.equal(store.stage(cwd, '索引', source), 'exists')
    assert.equal(store.get(cwd).notice, 'selection.exists')

    const added = store.stage(cwd, '  隔离   级别 ', source, t)
    assert.equal(added, 'ok')
    assert.equal(store.get(cwd).staged.length, 1)
    assert.equal(store.get(cwd).staged[0].term, '隔离 级别')
    assert.equal(store.stage(cwd, '隔离 级别', source, t), 'staged')
    assert.equal(store.get(cwd).staged.length, 1)
    assert.equal(store.stage(cwd, '   ', source, t), 'invalid')
    assert.equal(store.get(cwd).terms.length, 1)

    store.unstage(cwd, store.get(cwd).staged[0].id)
    assert.equal(store.get(cwd).staged.length, 0)
    assert.equal(fetchCount, 1) // 暂存/取消暂存都不触网，只有首次 load 拉过一次
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('client.js 是与 src/client 同步的构建产物（含拆分模块）', () => {
  const result = spawnSync(process.execPath, ['tools/build-client.mjs', '--check'], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const bundle = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  assert.match(bundle, /自动生成产物，请勿直接修改本文件/)
  assert.match(bundle, /window\.__ModuleLoader__\.load\(\{\s*id: 'dsh-termstree'/)
  for (const id of [
    'index.cjs',
    'runtime/terms.cjs',
    'state/store.cjs',
    'data/termsRepository.cjs',
    'domain/tree.cjs',
    'session.cjs',
    'layout.cjs',
    'components/TermsPanel.cjs',
    'components/TermGraph.cjs',
    'components/CollectSection.cjs',
    'components/TermDetailSection.cjs',
    'components/ToastFeedback.cjs',
  ]) {
    assert.ok(bundle.includes(`${JSON.stringify(id)}: function (module, exports, require)`), `missing module ${id}`)
  }
  // 源码源码目录不应残留旧式 factory 包装；每个模块只允许 require('react') 作为外部依赖
  const sourceFiles = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.cjs')) sourceFiles.push(full)
    }
  }
  walk(path.join(root, 'src', 'client'))
  assert.ok(sourceFiles.length >= 20)
  for (const file of sourceFiles) {
    const body = fs.readFileSync(file, 'utf8')
    for (const match of body.matchAll(/\brequire\(\s*(['"])([^'"]+)\1\s*\)/g)) {
      assert.ok(match[2] === 'react' || match[2].startsWith('.'), `${path.basename(file)} has unexpected external require(${match[2]})`)
    }
  }
})
