/**
 * dsh-termstree CLI 协议测试：真根/父节点规则、笔记、状态、插入父节点、删除、JSON 输出与跨进程锁。
 */

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../bin/dsh-termstree.mjs', import.meta.url))

async function workspace() {
  return mkdtemp(join(tmpdir(), 'dsh-terms-cli-test-'))
}

function run(cwd, args, options = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.withCwd ?? cwd,
    encoding: 'utf8',
    input: options.input,
    env: { ...process.env, ...(options.env ?? {}) },
    windowsHide: true,
  })
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function runJson(cwd, args, options = {}) {
  const result = run(cwd, [...args, '--json'], options)
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    assert.fail(`stdout 不是单个 JSON：${result.stdout}\nstderr=${result.stderr}`)
  }
  return { ...result, json }
}

function runAsync(cwd, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }))
  })
}

test('cli：帮助、版本、未知命令与用法错误退出码', async () => {
  const cwd = await workspace()
  const help = run(cwd, ['--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /dsh-termstree .* — dsh-TermsTree 命令行/)
  assert.match(help.stdout, /insert-parent/)
  const version = run(cwd, ['--version'])
  assert.equal(version.code, 0)
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/)
  const bad = runJson(cwd, ['frobnicate'])
  assert.equal(bad.code, 2)
  assert.equal(bad.json.ok, false)
  assert.equal(bad.json.error.code, 'TERMS_USAGE')
  assert.equal(run(cwd, ['add', '--bad-option']).code, 2)
  assert.equal(runJson(cwd, ['mark', '任意', 'mastered']).code, 2)
  assert.equal(run(cwd, ['--json', 'status']).code, 0)
})

test('cli：空树第一个术语是真实根，非空树必须给现存父节点，同名不重复创建', async () => {
  const cwd = await workspace()
  const empty = runJson(cwd, ['status'])
  assert.equal(empty.json.count, 0)
  assert.equal(empty.json.rev, 0)

  const first = runJson(cwd, ['add', '数据库'])
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.json.added.length, 1)
  assert.equal(first.json.added[0].term, '数据库')
  assert.equal(first.json.added[0].parentId, null)
  assert.equal(first.json.added[0].status, 'draft')
  assert.equal(first.json.rev, 1)
  const rootId = first.json.added[0].id

  const missing = runJson(cwd, ['add', '索引'])
  assert.equal(missing.code, 5)
  assert.equal(missing.json.error.code, 'TERMS_PARENT_REQUIRED')

  const ghost = runJson(cwd, ['add', '索引', '--parent', '不存在的节点'])
  assert.equal(ghost.code, 3)
  assert.equal(ghost.json.error.code, 'TERMS_NOT_FOUND')

  const child = runJson(cwd, ['add', '索引', '--parent', '数据库', '--note', '帮数据库更快找数据的结构', '--status', 'learning'])
  assert.equal(child.code, 0, child.stderr)
  assert.equal(child.json.added[0].parentId, rootId)
  assert.equal(child.json.added[0].status, 'learning')
  assert.match(child.json.added[0].note, /更快找数据/)

  const dup = runJson(cwd, ['add', '索引', '--parent', '数据库', '--note', '不该覆盖'])
  assert.equal(dup.code, 0)
  assert.equal(dup.json.rev, child.json.rev)
  assert.equal(dup.json.added.length, 0)
  assert.equal(dup.json.existing[0].id, child.json.added[0].id)
  assert.equal(dup.json.existing[0].note, child.json.added[0].note)

  // 空树一次给多个：第一个成为根，其余同批挂到它下面。
  const other = await workspace()
  const batch = runJson(other, ['add', '甲', '乙', '丙'])
  assert.equal(batch.code, 0)
  assert.equal(batch.json.added.length, 3)
  assert.equal(batch.json.added[0].parentId, null)
  assert.equal(batch.json.added[1].parentId, batch.json.added[0].id)
  assert.equal(batch.json.added[2].parentId, batch.json.added[0].id)
})

test('cli：note 支持位置文本/--stdin/--file/--clear/--known，mark 切换三态', async () => {
  const cwd = await workspace()
  const root = runJson(cwd, ['add', '事务']).json.added[0]
  const draft = runJson(cwd, ['show', '事务'])
  assert.equal(draft.json.term.note, '')
  assert.equal(draft.json.term.status, 'draft')

  const note = runJson(cwd, ['note', '事务', '要么全成功，', '要么全失败'])
  assert.equal(note.code, 0, note.stderr)
  assert.equal(note.json.term.status, 'learning', '草稿写了非空理解应自动转学习中')
  assert.equal(note.json.term.note, '要么全成功， 要么全失败')
  assert.equal(note.json.promoted, true)

  const fromStdin = runJson(cwd, ['note', root.id, '--stdin'], { input: 'ACID 四特性\r\n\r\n' })
  assert.equal(fromStdin.code, 0, fromStdin.stderr)
  assert.equal(fromStdin.json.term.note, 'ACID 四特性')

  const file = join(cwd, 'note.txt')
  await fs.writeFile(file, '从文件读入的理解\n', 'utf8')
  const fromFile = runJson(cwd, ['note', '事务', '--file', file, '--known'])
  assert.equal(fromFile.code, 0, fromFile.stderr)
  assert.equal(fromFile.json.term.note, '从文件读入的理解')
  assert.equal(fromFile.json.term.status, 'known')

  const marked = runJson(cwd, ['mark', root.id, 'learning'])
  assert.equal(marked.code, 0)
  assert.equal(marked.json.term.status, 'learning')
  const badStatus = runJson(cwd, ['mark', root.id, 'memorized'])
  assert.equal(badStatus.code, 2)
  assert.equal(badStatus.json.error.code, 'TERMS_BAD_STATUS')

  const cleared = runJson(cwd, ['note', '事务', '--clear'])
  assert.equal(cleared.code, 0)
  assert.equal(cleared.json.term.note, '')
  const tooLong = runJson(cwd, ['note', '事务', 'x'.repeat(4001)])
  assert.equal(tooLong.code, 5)
  assert.equal(tooLong.json.error.code, 'TERMS_NOTE_TOO_LONG')
  const mixed = runJson(cwd, ['note', '事务', '文本', '--stdin'], { input: '别的' })
  assert.equal(mixed.code, 2)
})

test('cli：insert-parent 在父子之间插入新节点，remove 子概念改挂父节点', async () => {
  const cwd = await workspace()
  const db = runJson(cwd, ['add', '数据库']).json.added[0]
  const index = runJson(cwd, ['add', '索引', '--parent', '数据库']).json.added[0]
  const back = runJson(cwd, ['add', '回表', '--parent', '索引']).json.added[0]

  const inserted = runJson(cwd, ['insert-parent', '索引', 'B+树'])
  assert.equal(inserted.code, 0, inserted.stderr)
  assert.equal(inserted.json.inserted.term, 'B+树')
  assert.equal(inserted.json.inserted.parentId, db.id)
  assert.equal(inserted.json.child.id, index.id)
  assert.equal(inserted.json.child.parentId, inserted.json.inserted.id)

  const doc = runJson(cwd, ['list']).json
  const byTerm = new Map(doc.terms.map((term) => [term.term, term]))
  assert.equal(byTerm.get('索引').parentId, inserted.json.inserted.id)
  assert.equal(byTerm.get('回表').parentId, index.id)
  assert.equal(byTerm.get('B+树').parentId, db.id)
  assert.equal(byTerm.get('数据库').parentId, null)

  const duplicate = runJson(cwd, ['insert-parent', '索引', '数据库'])
  assert.equal(duplicate.code, 5)
  assert.equal(duplicate.json.error.code, 'TERMS_DUPLICATE')
  const absent = runJson(cwd, ['insert-parent', '不存在', '新词'])
  assert.equal(absent.code, 3)
  assert.equal(absent.json.error.code, 'TERMS_NOT_FOUND')

  // 根节点上方也能插入：新节点成为新的真实根。
  const aboveRoot = runJson(cwd, ['insert-parent', '数据库', '数据管理'])
  assert.equal(aboveRoot.code, 0, aboveRoot.stderr)
  assert.equal(aboveRoot.json.inserted.parentId, null)
  assert.equal(aboveRoot.json.child.parentId, aboveRoot.json.inserted.id)

  const noConfirm = runJson(cwd, ['remove', '索引'])
  assert.equal(noConfirm.code, 2)
  assert.equal(noConfirm.json.error.code, 'TERMS_CONFIRM_REQUIRED')
  const removed = runJson(cwd, ['remove', '索引', '--yes'])
  assert.equal(removed.code, 0, removed.stderr)
  assert.equal(removed.json.removed.id, index.id)
  assert.deepEqual(removed.json.reparented, ['回表'])
  const after = runJson(cwd, ['list']).json
  const afterMap = new Map(after.terms.map((term) => [term.term, term]))
  assert.equal(afterMap.has('索引'), false)
  assert.equal(afterMap.get('回表').parentId, inserted.json.inserted.id, '删除节点的子概念改挂到它的父节点')
  assert.equal(after.terms.some((term) => term.id === back.id), true)
})

test('cli：list/show/status 的 JSON 与人类输出，自动向上发现工作区，不留锁文件', async () => {
  const cwd = await workspace()
  const root = runJson(cwd, ['add', '数据库', '--note', '持久化的数据仓库']).json.added[0]
  runJson(cwd, ['add', '索引', '--parent', '数据库'])
  const real = await fs.realpath(cwd)
  const nested = join(cwd, 'nested', 'deep')
  await fs.mkdir(nested, { recursive: true })

  const auto = runJson(nested, ['status'])
  assert.equal(auto.code, 0)
  assert.equal(auto.json.workspace, real, '向上找到 .dsh 所在工作区')
  const listed = runJson(cwd, ['list'])
  assert.equal(listed.json.rev, 2)
  assert.equal(listed.json.terms.length, 2)
  const humanList = run(cwd, ['list'])
  assert.match(humanList.stdout, /^- 数据库 {2}\[learning\] {2}t_/m)
  assert.match(humanList.stdout, /^ {2}- 索引 {2}\[draft\] {2}t_/m)

  const shown = runJson(cwd, ['show', '数据库'])
  assert.equal(shown.json.term.id, root.id)
  assert.equal(shown.json.term.note, '持久化的数据仓库')
  assert.deepEqual(shown.json.path, ['数据库'])
  assert.equal(shown.json.children[0].term, '索引')
  const humanShow = run(cwd, ['show', '数据库'])
  assert.match(humanShow.stdout, /我的理解:/)
  assert.match(humanShow.stdout, /持久化的数据仓库/)
  const missing = runJson(cwd, ['show', '找不到的词'])
  assert.equal(missing.code, 3)
  assert.equal(missing.json.error.code, 'TERMS_NOT_FOUND')

  const files = await fs.readdir(join(cwd, '.dsh', 'terms'))
  assert.deepEqual(files, ['terms.json'], '命令结束后锁文件必须已删除')
  // 人类输出模式失败时错误走 stderr，不污染 stdout。
  const humanFailure = run(cwd, ['show', '找不到的词'])
  assert.equal(humanFailure.code, 3)
  assert.equal(humanFailure.stdout, '')
  assert.match(humanFailure.stderr, /TERMS_NOT_FOUND/)
})

test('cli：并发写被跨进程文件锁串行化，不丢更新；持锁超时退出 4；过期锁可接管', async () => {
  const cwd = await workspace()
  runJson(cwd, ['add', '根'])
  const jobs = ['甲', '乙', '丙', '丁'].map((word) => runAsync(cwd, ['add', word, '--parent', '根', '--json']))
  const results = await Promise.all(jobs)
  for (const result of results) {
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).ok, true)
  }
  const doc = runJson(cwd, ['list']).json
  assert.equal(doc.rev, 5)
  assert.deepEqual(doc.terms.map((term) => term.term).sort(), ['丁', '丙', '乙', '甲', '根'].sort())
  assert.equal(new Set(doc.terms.map((term) => term.id)).size, 5)

  const lockPath = join(cwd, '.dsh', 'terms', 'terms.json.lock')
  await fs.writeFile(lockPath, JSON.stringify({ pid: 999999, at: new Date().toISOString(), token: 'held' }), 'utf8')
  const busy = runJson(cwd, ['mark', '根', 'known'], { env: { DSH_TERMS_LOCK_TIMEOUT_MS: '80', DSH_TERMS_LOCK_STALE_MS: '60000' } })
  assert.equal(busy.code, 4)
  assert.equal(busy.json.error.code, 'TERMS_LOCK_TIMEOUT')
  // 过期锁（mtime 很老）允许接管，命令仍需成功。
  const past = new Date(Date.now() - 120000)
  await fs.utimes(lockPath, past, past)
  const recovered = runJson(cwd, ['mark', '根', 'known'], { env: { DSH_TERMS_LOCK_TIMEOUT_MS: '1000', DSH_TERMS_LOCK_STALE_MS: '1000' } })
  assert.equal(recovered.code, 0, recovered.stderr)
  await assert.rejects(fs.stat(lockPath), (error) => error.code === 'ENOENT')
  assert.equal(runJson(cwd, ['show', '根']).json.term.status, 'known')
})
