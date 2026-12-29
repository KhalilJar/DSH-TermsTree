#!/usr/bin/env node
/**
 * dsh-termstree CLI · 给 Agent / 终端用的术语树写入协议
 *
 * 数据真源仍是 <workspace>/.dsh/terms/terms.json；本程序与 Host HTTP 写入共用
 * <terms.json>.lock 文件锁，所有读-改-写都在锁内完成，rev 递增且不会互相覆盖。
 *
 * 退出码：0 成功；2 用法错误；3 找不到/名字不唯一；4 并发锁超时；5 业务校验拒绝；1 其它错误。
 * 加 --json 时 stdout 永远只有一个 JSON 对象：成功 {ok:true,...}，失败 {ok:false,error:{code,message}}。
 */

import { promises as fs, readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import { readDoc, termsFile, withWorkspaceLock, writeDoc } from '../index.js'

const require = createRequire(import.meta.url)
const { planCollection } = require('../src/client/domain/collection.cjs')
const { applyNoteSave, applyStatusChange } = require('../src/client/domain/notes.cjs')
const { insertParent, removeTerm, pathOf, childrenOf } = require('../src/client/domain/tree.cjs')
const { normalizeTermText, termKey } = require('../src/client/domain/terms.cjs')

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const MAX_NOTE_LENGTH = 4000
const MASTERY = new Set(['draft', 'learning', 'known'])
const STATUS_ZH = { draft: '草稿', learning: '学习中', known: '已掌握' }

const EXIT_CODES = new Map([
  ['TERMS_USAGE', 2],
  ['TERMS_BAD_WORKSPACE', 2],
  ['TERMS_BAD_STATUS', 2],
  ['TERMS_BAD_OPTION', 2],
  ['TERMS_NOT_FOUND', 3],
  ['TERMS_AMBIGUOUS', 3],
  ['TERMS_CHILD_NOT_FOUND', 3],
  ['TERMS_LOCK_TIMEOUT', 4],
  ['TERMS_PARENT_REQUIRED', 5],
  ['TERMS_PARENT_NOT_FOUND', 5],
  ['TERMS_DUPLICATE', 5],
  ['TERMS_EMPTY_TERM', 5],
  ['TERMS_ID_CONFLICT', 5],
  ['TERMS_NOTE_TOO_LONG', 5],
])

class CliError extends Error {
  constructor(code, message, exitCode) {
    super(message)
    this.name = 'CliError'
    this.code = code
    this.exitCode = exitCode ?? EXIT_CODES.get(code) ?? 1
  }
}

const VALUE_OPTIONS = new Set(['cwd', 'parent', 'note', 'file', 'status'])
const BOOLEAN_OPTIONS = new Set(['json', 'help', 'version', 'stdin', 'known', 'clear', 'yes'])

let jsonMode = process.argv.slice(2).some((arg) => arg === '--json' || arg === '-j')

function usage(message) {
  return new CliError('TERMS_USAGE', message, 2)
}

/** 手写解析：支持选项放在命令前后、--name=value、-- 结束选项、-C <dir>。 */
function parseCli(argv) {
  const options = {
    json: false,
    help: false,
    version: false,
    stdin: false,
    known: false,
    clear: false,
    yes: false,
  }
  const positionals = []
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      let value = eq === -1 ? undefined : arg.slice(eq + 1)
      if (BOOLEAN_OPTIONS.has(name)) {
        if (value !== undefined) throw usage(`选项 --${name} 不接受取值`)
        options[name] = true
        i += 1
        continue
      }
      if (VALUE_OPTIONS.has(name)) {
        if (value === undefined) {
          i += 1
          if (i >= argv.length) throw usage(`选项 --${name} 需要一个值`)
          value = argv[i]
        }
        options[name] = value
        i += 1
        continue
      }
      throw new CliError('TERMS_BAD_OPTION', `未知选项 --${name}（放在 -- 之后可当作普通文本）`, 2)
    }
    if (arg.startsWith('-') && arg !== '-') {
      if (arg === '-h') {
        options.help = true
        i += 1
        continue
      }
      if (arg === '-V') {
        options.version = true
        i += 1
        continue
      }
      if (arg === '-j') {
        options.json = true
        i += 1
        continue
      }
      if (arg === '-C') {
        i += 1
        if (i >= argv.length) throw usage('-C 需要一个工作区目录路径')
        options.cwd = argv[i]
        i += 1
        continue
      }
      throw new CliError('TERMS_BAD_OPTION', `未知选项 ${arg}（放在 -- 之后可当作普通文本）`, 2)
    }
    positionals.push(arg)
    i += 1
  }
  jsonMode = options.json
  return { options, positionals }
}

const HELP = `dsh-termstree ${pkg.version} — dsh-TermsTree 命令行（数据真源：<工作区>/.dsh/terms/terms.json）

用法: dsh-termstree [-C <工作区>] [--json] <命令> [参数...]

查询
  status                         工作区、文件位置、rev、术语数量与三态统计
  list                           以缩进树打印全部术语
  show <id|术语名>               查看单个术语的笔记、状态、来源与子节点

写入（都在跨进程锁内读-改-写，rev 自动 +1）
  add <术语...> [--parent <id|术语名>] [--note <理解>] [--status <draft|learning|known>]
                                 新增术语；空树时第一批的第一个自动成为真实根，非空树必须给 --parent
  note <id|术语名> [文本...] [--stdin | --file <路径> | --clear] [--known]
                                 显式保存「我的理解」；草稿写入非空内容自动转为 learning；--known 同时标已掌握
  mark <id|术语名> <draft|learning|known>
                                 显式切换掌握状态
  insert-parent <子节点id|术语名> <新术语> [--note <理解>] [--status <状态>]
                                 在子节点与原父节点之间插入新父节点（原父为空则新术语成为新根）
  remove <id|术语名> --yes        删除节点，直接子概念改挂到它的父节点（不级联）

全局选项
  -C, --cwd <目录>               指定工作区根目录（不向上查找）；默认从当前目录向上找 .dsh/terms 或 .git
  -j, --json                     机器可读输出：stdout 只有单个 JSON 对象（失败也如此）
  -h, --help                     查看帮助（可跟命令名：dsh-termstree help add）
  -V, --version                  打印版本

退出码: 0 成功 · 2 用法错误 · 3 找不到/名字不唯一 · 4 锁超时 · 5 业务校验拒绝 · 1 其它错误
示例:
  dsh-termstree -C D:\\workspace status --json
  dsh-termstree add 数据库                       # 空树：第一个术语成为根
  dsh-termstree add 索引 --parent 数据库 --note "帮数据库更快找数据的结构"
  dsh-termstree insert-parent 索引 "B+树"        # 把「B+树」插到 索引 与它的原父节点之间
  dsh-termstree note 索引 --stdin < note.txt
  dsh-termstree mark 索引 known
`

const COMMAND_HELP = {
  add: `用法: dsh-termstree add <术语...> [--parent <id|术语名>] [--note <理解>] [--status <draft|learning|known>]

· <术语...> 可一次给多个（每个参数一个术语，或在一个参数里用逗号/顿号分隔）。
· 空树：第一批新增的第一个术语成为真实根（parentId=null），其余同批术语挂在它下面。
· 非空树：必须用 --parent 明确指定现存术语（id 或名称/别名），遗漏报 TERMS_PARENT_REQUIRED。
· 同名（忽略大小写）已存在时不新建、不改动原术语，结果放在 existing 里；本命令只创建不更新笔记。
· --note / --status 只应用到本次新建的术语。`,
  note: `用法: dsh-termstree note <id|术语名> [文本...] [--stdin | --file <路径> | --clear] [--known]

· 文本来源四选一：位置参数（用空格连接）、--stdin、--file、--clear（清空）。
· --stdin / --file 会去掉末尾换行，CRLF 归一为 LF；正文最长 4000 字符。
· 普通保存时，草稿且笔记非空 -> learning；--known 把状态同时设为 known。`,
  mark: `用法: dsh-termstree mark <id|术语名> <draft|learning|known>`,
  'insert-parent': `用法: dsh-termstree insert-parent <子节点id|术语名> <新术语> [--note <理解>] [--status <状态>]

新术语接管子节点原来的位置：子节点改挂到新术语下，原父节点（或空）成为新术语的父节点。`,
  remove: `用法: dsh-termstree remove <id|术语名> --yes

只删除目标节点；它的直接子概念改挂到它的父节点（目标原本是根时，子概念成为新的根级节点）。必须显式给 --yes。`,
  list: `用法: dsh-termstree list [--json]
--json 返回整棵文档（version/rev/updatedAt/terms）。`,
  show: `用法: dsh-termstree show <id|术语名> [--json]`,
  status: `用法: dsh-termstree status [--json]`,
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function printHelp(command) {
  const canonical = command ? canonicalCommand(command) : ''
  if (command) {
    const text = COMMAND_HELP[canonical]
    if (!text) throw new CliError('TERMS_NOT_FOUND', `没有命令帮助：${command}`, 3)
    process.stdout.write(`${text}\n`)
  } else {
    process.stdout.write(HELP)
  }
}

function canonicalCommand(raw) {
  const map = {
    ls: 'list',
    get: 'show',
    info: 'status',
    new: 'add',
    'set-note': 'note',
    'set-status': 'mark',
    insert: 'insert-parent',
    rm: 'remove',
    delete: 'remove',
  }
  return map[raw] ?? raw
}

async function isDirectory(target) {
  const stat = await fs.stat(target).catch(() => null)
  return Boolean(stat && stat.isDirectory())
}

async function exists(target) {
  try {
    await fs.stat(target)
    return true
  } catch {
    return false
  }
}

async function canonicalDir(dir) {
  const absolute = resolve(dir)
  if (!(await isDirectory(absolute))) throw new CliError('TERMS_BAD_WORKSPACE', `工作区目录不存在：${absolute}`, 2)
  try {
    return await fs.realpath(absolute)
  } catch {
    return absolute
  }
}

/**
 * 工作区解析顺序：
 *   1. -C/--cwd 指定的目录（精确使用，不向上找）
 *   2. 环境变量 DSH_TERMS_CWD
 *   3. 从当前目录向上：先找已有 .dsh/terms/terms.json，再找 .dsh/terms 目录，再找 .git（文件或目录）
 *   4. 都没有时使用当前目录
 *
 * 注意：不能把任意 `.dsh` 目录当作工作区标记——用户主目录的 `~/.dsh` 是 DSH 的 home，
 * 从 %TEMP% 等主目录下级目录运行 CLI 时会误把主目录当工作区。只有术语树自己的
 * `.dsh/terms`（插件创建）才算标记。
 */
async function resolveWorkspace(options) {
  if (options.cwd !== undefined) return canonicalDir(options.cwd)
  if (process.env.DSH_TERMS_CWD) return canonicalDir(process.env.DSH_TERMS_CWD)
  const start = await canonicalDir(process.cwd())
  let cursor = start
  for (;;) {
    if (await exists(join(cursor, '.dsh', 'terms', 'terms.json'))) return cursor
    if (await isDirectory(join(cursor, '.dsh', 'terms'))) return cursor
    if (await exists(join(cursor, '.git'))) return cursor
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return start
}

function newIdFactory(terms) {
  const taken = new Set(terms.map((term) => term.id))
  return () => {
    let id
    do {
      id = `t_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
    } while (taken.has(id))
    taken.add(id)
    return id
  }
}

function validateNote(note) {
  if (typeof note !== 'string') throw usage('笔记必须是文本')
  if (note.length > MAX_NOTE_LENGTH) {
    throw new CliError('TERMS_NOTE_TOO_LONG', `笔记太长：${note.length} 字符，上限 ${MAX_NOTE_LENGTH}`, 5)
  }
  return note
}

function validateStatus(status) {
  if (!MASTERY.has(status)) {
    throw new CliError('TERMS_BAD_STATUS', `状态必须是 draft、learning 或 known，收到：${status}`, 2)
  }
  return status
}

function domainError(code, message) {
  return new CliError(code, message)
}

function mapPlanError(code) {
  if (code === 'TERMS_PARENT_REQUIRED') {
    return domainError('TERMS_PARENT_REQUIRED', '术语树已有节点：新增术语必须用 --parent 指定父节点（id 或术语名）。')
  }
  return domainError(code, `领域规则拒绝：${code}`)
}

/** 解析术语：先精确 id，再名称/别名（大小写不敏感）。歧义时要求用 id。 */
function resolveTerm(terms, rawQuery) {
  const query = String(rawQuery ?? '').trim()
  if (query === '') throw usage('需要一个术语 id 或名称')
  const byId = terms.filter((term) => term.id === query)
  if (byId.length === 1) return byId[0]
  const key = termKey(query)
  const hits = terms.filter(
    (term) =>
      termKey(term.term) === key ||
      (Array.isArray(term.aliases) && term.aliases.some((alias) => termKey(alias) === key)),
  )
  if (hits.length === 0) throw new CliError('TERMS_NOT_FOUND', `找不到术语：${query}`, 3)
  if (hits.length > 1) {
    const ids = hits.map((term) => `${term.id}(${term.term})`).join('、')
    throw new CliError('TERMS_AMBIGUOUS', `「${query}」不唯一：${ids}；请改用术语 id`, 3)
  }
  return hits[0]
}

function countByStatus(terms) {
  const counts = { draft: 0, learning: 0, known: 0 }
  for (const term of terms) {
    const status = MASTERY.has(term.status) ? term.status : 'draft'
    counts[status] += 1
  }
  return counts
}

function rootTerms(terms) {
  const ids = new Set(terms.map((term) => term.id))
  return terms.filter((term) => term.parentId === null || term.parentId === undefined || term.parentId === '' || !ids.has(term.parentId) || term.parentId === term.id)
}

function formatTree(terms) {
  if (terms.length === 0) return '(空术语树：还没有任何术语)'
  const byId = new Map(terms.map((term) => [term.id, term]))
  const children = new Map()
  const roots = []
  for (const term of terms) {
    const pid = typeof term.parentId === 'string' && term.parentId !== '' && term.parentId !== term.id && byId.has(term.parentId) ? term.parentId : null
    if (pid === null) {
      roots.push(term)
      continue
    }
    if (!children.has(pid)) children.set(pid, [])
    children.get(pid).push(term)
  }
  const lines = []
  const seen = new Set()
  const walk = (term, depth) => {
    if (seen.has(term.id)) return
    seen.add(term.id)
    const status = MASTERY.has(term.status) ? term.status : 'draft'
    lines.push(`${'  '.repeat(depth)}- ${term.term}  [${status}]  ${term.id}`)
    for (const kid of children.get(term.id) || []) walk(kid, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  for (const term of terms) walk(term, 0) // 全是环时也不隐藏节点
  return lines.join('\n')
}

function readStdin() {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolvePromise(chunks.join('')))
    process.stdin.on('error', reject)
  })
}

function normalizeExternalNote(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\n+$/, '')
}

async function readNoteSource(args, options) {
  const sources = []
  if (args.length > 0) sources.push('text')
  if (options.stdin) sources.push('--stdin')
  if (options.file !== undefined) sources.push('--file')
  if (options.clear) sources.push('--clear')
  if (sources.length === 0) throw usage('note 需要笔记文本，或 --stdin / --file / --clear 之一')
  if (sources.length > 1) throw usage(`笔记来源只能选一个，收到了：${sources.join('、')}`)
  if (options.stdin) return normalizeExternalNote(await readStdin())
  if (options.file !== undefined) {
    try {
      return normalizeExternalNote(await fs.readFile(resolve(options.file), 'utf8'))
    } catch (error) {
      throw new CliError('TERMS_IO', `读取笔记文件失败：${options.file}（${error?.code ?? error?.message ?? error}）`, 1)
    }
  }
  if (options.clear) return ''
  return args.join(' ')
}

async function cmdStatus(cwd, options) {
  const { file, doc } = await readDoc(cwd)
  const roots = rootTerms(doc.terms).map((term) => ({ id: term.id, term: term.term }))
  const byStatus = countByStatus(doc.terms)
  const result = {
    ok: true,
    command: 'status',
    workspace: cwd,
    file: termsFile(cwd),
    rev: doc.rev,
    updatedAt: doc.updatedAt,
    count: doc.terms.length,
    byStatus,
    roots,
  }
  if (options.json) {
    printJson(result)
    return
  }
  const lines = [
    `术语树  ${result.file}`,
    `工作区  ${cwd}`,
    `版本    rev ${doc.rev}${doc.updatedAt ? ` · ${doc.updatedAt}` : ''}`,
    `术语    ${doc.terms.length} 个（草稿 ${byStatus.draft} · 学习中 ${byStatus.learning} · 已掌握 ${byStatus.known}）`,
  ]
  if (roots.length > 0) lines.push(`根节点  ${roots.map((root) => `${root.term}（${root.id}）`).join('、')}`)
  process.stdout.write(`${lines.join('\n')}\n`)
}

async function cmdList(cwd, args, options) {
  if (args.length > 0) throw usage('list 不接受位置参数')
  const { file, doc } = await readDoc(cwd)
  if (options.json) {
    printJson({
      ok: true,
      command: 'list',
      workspace: cwd,
      file,
      version: doc.version,
      rev: doc.rev,
      updatedAt: doc.updatedAt,
      terms: doc.terms,
    })
    return
  }
  process.stdout.write(`${formatTree(doc.terms)}\n`)
}

function termSummary(term) {
  return {
    id: term.id,
    term: term.term,
    parentId: term.parentId ?? null,
    status: MASTERY.has(term.status) ? term.status : 'draft',
    note: term.note || '',
  }
}

async function cmdShow(cwd, args, options) {
  if (args.length !== 1) throw usage('用法: dsh-termstree show <id|术语名>')
  const { file, doc } = await readDoc(cwd)
  const term = resolveTerm(doc.terms, args[0])
  const children = childrenOf(doc.terms, term.id).map((child) => ({ id: child.id, term: child.term, status: child.status }))
  const path = pathOf(doc.terms, term.id)
  if (options.json) {
    printJson({ ok: true, command: 'show', workspace: cwd, file, rev: doc.rev, term, path, children })
    return
  }
  const lines = [
    `${term.term}  ${term.id}`,
    `状态  ${STATUS_ZH[term.status] ?? '草稿'}`,
    `路径  ${path.join(' › ')}`,
  ]
  if (Array.isArray(term.aliases) && term.aliases.length > 0) lines.push(`别名  ${term.aliases.join('、')}`)
  lines.push('我的理解:')
  lines.push(term.note ? term.note : '(空)')
  lines.push(`来源  ${Array.isArray(term.sources) ? term.sources.length : 0} 条`)
  lines.push(`子节点  ${children.length > 0 ? children.map((child) => `${child.term}（${child.id}）`).join('、') : '(无)'}`)
  process.stdout.write(`${lines.join('\n')}\n`)
}

function emitWriteResult(command, cwd, options, payload) {
  if (options.json) {
    printJson({ ok: true, command, workspace: cwd, file: termsFile(cwd), ...payload })
    return
  }
  const lines = []
  if (command === 'add') {
    if (payload.added.length === 0) lines.push('没有新建术语（同名的已存在，未改动）。')
    for (const term of payload.added) lines.push(`已添加 ${term.term}  ${term.id}  → 挂到 ${term.parentId ?? '(根)'}`)
    for (const term of payload.existing) lines.push(`已存在 ${term.term}  ${term.id}（未改动）`)
  } else if (command === 'note') {
    lines.push(`已保存「${payload.term.term}」的理解（状态：${STATUS_ZH[payload.term.status] ?? payload.term.status}）`)
    if (payload.term.note) lines.push(payload.term.note)
  } else if (command === 'mark') {
    lines.push(`「${payload.term.term}」状态 → ${STATUS_ZH[payload.term.status] ?? payload.term.status}`)
  } else if (command === 'insert-parent') {
    lines.push(`已在 ${payload.child.term} 上方插入新父节点 ${payload.inserted.term}  ${payload.inserted.id}`)
    lines.push(`父节点：${payload.inserted.parentId ?? '(根)'}；${payload.child.term} 现在挂到 ${payload.inserted.term} 下`)
  } else if (command === 'remove') {
    lines.push(`已删除 ${payload.removed.term}  ${payload.removed.id}`)
    if (payload.reparented.length > 0) lines.push(`子概念已改挂：${payload.reparented.join('、')}`)
  }
  lines.push(`rev ${payload.rev}`)
  process.stdout.write(`${lines.join('\n')}\n`)
}

async function cmdAdd(cwd, args, options) {
  if (args.length === 0) throw usage('用法: dsh-termstree add <术语...> [--parent <id|术语名>]')
  const note = options.note === undefined ? undefined : validateNote(options.note)
  const status = options.status === undefined ? undefined : validateStatus(options.status)
  const manualText = args.join('\n')
  const result = await withWorkspaceLock(cwd, async () => {
    const { doc } = await readDoc(cwd)
    let parentId = null
    if (options.parent !== undefined) parentId = resolveTerm(doc.terms, options.parent).id
    const stamp = new Date().toISOString()
    const nextId = newIdFactory(doc.terms)
    const plan = planCollection({
      terms: doc.terms,
      staged: [],
      manualText,
      pending: null,
      parentId,
      stamp,
      nextId,
    })
    if (plan.error) throw mapPlanError(plan.error)
    const before = new Set(doc.terms.map((term) => term.id))
    let terms = plan.nextTerms
    const createdIds = terms.filter((term) => !before.has(term.id)).map((term) => term.id)
    if (createdIds.length === 0) {
      const existingIds = [...new Set(plan.newIds.filter((id) => before.has(id)))]
      return {
        rev: doc.rev,
        added: [],
        existing: existingIds.map((id) => termSummary(doc.terms.find((term) => term.id === id))),
      }
    }
    for (const id of createdIds) {
      if (note !== undefined) {
        const saved = applyNoteSave(terms, id, note, { mode: 'save', stamp })
        terms = saved.terms
      }
      if (status !== undefined) {
        const marked = applyStatusChange(terms, id, status, stamp)
        terms = marked.terms
      }
    }
    const next = { version: 1, rev: doc.rev + 1, updatedAt: stamp, terms }
    await writeDoc(cwd, next)
    const created = terms.filter((term) => createdIds.includes(term.id))
    const existingIds = [...new Set(plan.newIds.filter((id) => before.has(id) && !createdIds.includes(id)))]
    return {
      rev: next.rev,
      added: created.map(termSummary),
      existing: existingIds.map((id) => termSummary(doc.terms.find((term) => term.id === id))),
    }
  })
  emitWriteResult('add', cwd, options, result)
}

async function cmdNote(cwd, args, options) {
  if (args.length === 0) throw usage('用法: dsh-termstree note <id|术语名> [文本...] [--stdin | --file <路径> | --clear] [--known]')
  const [query, ...rest] = args
  const note = validateNote(await readNoteSource(rest, options))
  const result = await withWorkspaceLock(cwd, async () => {
    const { doc } = await readDoc(cwd)
    const target = resolveTerm(doc.terms, query)
    const stamp = new Date().toISOString()
    const saved = applyNoteSave(doc.terms, target.id, note, { mode: options.known ? 'known' : 'save', stamp })
    if (!saved.found) throw new CliError('TERMS_NOT_FOUND', `找不到术语：${query}`, 3)
    const next = { version: 1, rev: doc.rev + 1, updatedAt: stamp, terms: saved.terms }
    await writeDoc(cwd, next)
    return { rev: next.rev, term: termSummary(saved.terms.find((term) => term.id === target.id)), savedStatus: saved.savedStatus, promoted: saved.promoted }
  })
  emitWriteResult('note', cwd, options, result)
}

async function cmdMark(cwd, args, options) {
  if (args.length !== 2) throw usage('用法: dsh-termstree mark <id|术语名> <draft|learning|known>')
  const [query, rawStatus] = args
  const status = validateStatus(rawStatus)
  const result = await withWorkspaceLock(cwd, async () => {
    const { doc } = await readDoc(cwd)
    const target = resolveTerm(doc.terms, query)
    const stamp = new Date().toISOString()
    const changed = applyStatusChange(doc.terms, target.id, status, stamp)
    if (!changed.found) throw new CliError('TERMS_NOT_FOUND', `找不到术语：${query}`, 3)
    const next = { version: 1, rev: doc.rev + 1, updatedAt: stamp, terms: changed.terms }
    await writeDoc(cwd, next)
    return { rev: next.rev, term: termSummary(changed.terms.find((term) => term.id === target.id)) }
  })
  emitWriteResult('mark', cwd, options, result)
}

async function cmdInsertParent(cwd, args, options) {
  if (args.length < 2) throw usage('用法: dsh-termstree insert-parent <子节点id|术语名> <新术语> [--note <理解>] [--status <状态>]')
  const [query, ...rest] = args
  const newTermName = normalizeTermText(rest.join(' '))
  if (newTermName === '') throw usage('新术语不能为空')
  const note = options.note === undefined ? undefined : validateNote(options.note)
  const status = options.status === undefined ? undefined : validateStatus(options.status)
  const result = await withWorkspaceLock(cwd, async () => {
    const { doc } = await readDoc(cwd)
    const childBefore = resolveTerm(doc.terms, query)
    const stamp = new Date().toISOString()
    const id = newIdFactory(doc.terms)()
    const insertedResult = insertParent(doc.terms, childBefore.id, { id, term: newTermName, stamp })
    if (!insertedResult.ok) {
      const messages = {
        TERMS_CHILD_NOT_FOUND: `找不到子节点：${query}`,
        TERMS_EMPTY_TERM: '新术语不能为空',
        TERMS_DUPLICATE: `已存在同名术语：${newTermName}`,
        TERMS_ID_CONFLICT: '生成的新术语 id 冲突，请重试',
      }
      throw domainError(insertedResult.error, messages[insertedResult.error] ?? insertedResult.error)
    }
    let terms = insertedResult.terms
    if (note !== undefined) terms = applyNoteSave(terms, id, note, { mode: 'save', stamp }).terms
    if (status !== undefined) terms = applyStatusChange(terms, id, status, stamp).terms
    const next = { version: 1, rev: doc.rev + 1, updatedAt: stamp, terms }
    await writeDoc(cwd, next)
    const inserted = termSummary(terms.find((term) => term.id === id))
    const childAfter = terms.find((term) => term.id === childBefore.id)
    return {
      rev: next.rev,
      inserted,
      child: { id: childAfter.id, term: childAfter.term, parentId: childAfter.parentId },
    }
  })
  emitWriteResult('insert-parent', cwd, options, result)
}

async function cmdRemove(cwd, args, options) {
  if (args.length !== 1) throw usage('用法: dsh-termstree remove <id|术语名> --yes')
  if (!options.yes) {
    throw new CliError('TERMS_CONFIRM_REQUIRED', '删除节点不可撤销（直接子概念会改挂到它的父节点）；请显式加 --yes。', 2)
  }
  const result = await withWorkspaceLock(cwd, async () => {
    const { doc } = await readDoc(cwd)
    const target = resolveTerm(doc.terms, args[0])
    const stamp = new Date().toISOString()
    const removedResult = removeTerm(doc.terms, target.id)
    if (!removedResult.removed) throw new CliError('TERMS_NOT_FOUND', `找不到术语：${args[0]}`, 3)
    const reparented = doc.terms
      .filter((term) => term.parentId === target.id)
      .map((term) => term.term)
    // 与 UI 删除一致：记录更新时间。
    const terms = removedResult.terms.map((term) =>
      term.parentId === (target.parentId ?? null) && doc.terms.some((old) => old.id === term.id && old.parentId === target.id)
        ? Object.assign({}, term, { updatedAt: stamp })
        : term,
    )
    const next = { version: 1, rev: doc.rev + 1, updatedAt: stamp, terms }
    await writeDoc(cwd, next)
    return { rev: next.rev, removed: termSummary(removedResult.removed), reparented }
  })
  emitWriteResult('remove', cwd, options, result)
}

async function main() {
  const { options, positionals } = parseCli(process.argv.slice(2))
  if (options.version && positionals.length === 0) {
    if (options.json) printJson({ ok: true, command: 'version', version: pkg.version })
    else process.stdout.write(`${pkg.version}\n`)
    return
  }
  if (positionals[0] === 'help') {
    printHelp(positionals[1])
    return
  }
  if (options.help) {
    printHelp(positionals[0])
    return
  }
  if (positionals.length === 0) {
    process.stdout.write(HELP)
    return
  }
  const command = canonicalCommand(positionals[0])
  const args = positionals.slice(1)
  if (command === 'version') {
    if (options.json) printJson({ ok: true, command: 'version', version: pkg.version })
    else process.stdout.write(`${pkg.version}\n`)
    return
  }
  const known = new Set(['status', 'list', 'show', 'add', 'note', 'mark', 'insert-parent', 'remove'])
  if (!known.has(command)) throw new CliError('TERMS_USAGE', `未知命令：${positionals[0]}。运行 dsh-termstree --help 查看命令。`, 2)
  if (command === 'status') {
    if (args.length > 0) throw usage('status 不接受位置参数')
    return cmdStatus(await resolveWorkspace(options), options)
  }
  const cwd = await resolveWorkspace(options)
  switch (command) {
    case 'list':
      return cmdList(cwd, args, options)
    case 'show':
      return cmdShow(cwd, args, options)
    case 'add':
      return cmdAdd(cwd, args, options)
    case 'note':
      return cmdNote(cwd, args, options)
    case 'mark':
      return cmdMark(cwd, args, options)
    case 'insert-parent':
      return cmdInsertParent(cwd, args, options)
    case 'remove':
      return cmdRemove(cwd, args, options)
    default:
      throw usage(`未知命令：${positionals[0]}`)
  }
}

main().catch((error) => {
  const code = typeof error?.code === 'string' ? error.code : 'TERMS_ERROR'
  const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : EXIT_CODES.get(code) ?? 1
  const payload = { ok: false, error: { code, message: String(error?.message ?? error) } }
  if (jsonMode) printJson(payload)
  else process.stderr.write(`dsh-termstree: [${code}] ${payload.error.message}\n`)
  process.exitCode = exitCode
})
