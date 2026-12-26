// 端到端测试：用模拟的 typora-community-plugin 运行环境加载 dist/main.js，
// 使用真实的 git 仓库（本地 bare 仓库充当远端）验证全部功能。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'typora-git-autosync-'))
const gitConfigPath = path.join(tmp, 'gitconfig')
fs.writeFileSync(gitConfigPath, '[user]\n\tname = Tester\n\temail = tester@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n', 'utf8')
process.env.GIT_CONFIG_GLOBAL = gitConfigPath
process.env.GIT_CONFIG_NOSYSTEM = '1'

// ---------------- 模拟核心环境 ----------------
globalThis.reqnode = name => require(name)
globalThis.window = globalThis

let noticeLog = []
let capturedDisposers = []

class MockPluginSettings {
  constructor(app, manifest, opts) {
    this.app = app
    this.manifest = manifest
    this.opts = opts
    this.values = {}
    this.defaults = {}
    this.listeners = []
  }
  setDefault(obj) { this.defaults = { ...this.defaults, ...obj } }
  get(key) {
    if (Object.prototype.hasOwnProperty.call(this.values, key)) return this.values[key]
    return this.defaults[key]
  }
  set(key, value) {
    this.values[key] = value
    for (const l of this.listeners) l(key, value)
  }
  onChange(key, cb) {
    this.listeners.push(cb)
    return () => { this.listeners = this.listeners.filter(x => x !== cb) }
  }
}

class MockPlugin {
  constructor(app, manifest) {
    this.app = app
    this.manifest = manifest
    this._settings = null
    this._tab = null
    this._commands = []
    this._disposers = []
    this._statusEl = null
  }
  get settings() {
    if (!this._settings) throw new Error('settings not registered')
    return this._settings
  }
  registerSettings(s) { this._settings = s }
  registerSettingTab(tab) { this._tab = tab }
  registerCommand(cmd) { this._commands.push(cmd) }
  addStatusBarItem(opts) {
    this._statusEl = { textContent: '', title: '', style: {}, onclick: null, opts }
    return this._statusEl
  }
  register(fn) { if (typeof fn === 'function') this._disposers.push(fn); return fn }
  disposeAll() {
    for (const fn of this._disposers.reverse()) {
      try { fn() } catch { /* ignore */ }
    }
    this._disposers = []
  }
}

class MockSettingTab {
  constructor() { this.containerEl = { innerHTML: 'ignored' } }
}

class MockNotice {
  constructor(message, options) {
    noticeLog.push({ message, options })
  }
}

globalThis[Symbol.for('typora-plugin-core@v2')] = {
  Plugin: MockPlugin,
  PluginSettings: MockPluginSettings,
  SettingTab: MockSettingTab,
  Notice: MockNotice,
}

// ---------------- git 工具 ----------------
function git(args, cwd, opts = {}) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env: process.env, ...opts })
}
function mustGit(args, cwd) {
  const r = git(args, cwd)
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败（${r.status}）:\n${r.stderr}\n${r.stdout}`)
  }
  return (r.stdout || '').trim()
}
function makeBare(name) {
  const bare = path.join(tmp, name + '.git')
  mustGit(['init', '--bare', '-q', bare], tmp)
  return bare
}
function seedRepo(bare, files, message = 'seed') {
  const seed = fs.mkdtempSync(path.join(tmp, 'seed-'))
  mustGit(['init', '-q'], seed)
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(seed, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  mustGit(['add', '-A'], seed)
  mustGit(['commit', '-q', '-m', message], seed)
  mustGit(['branch', '-M', 'main'], seed)
  mustGit(['remote', 'add', 'origin', bare], seed)
  mustGit(['push', '-q', 'origin', 'main'], seed)
  return seed
}
function write(dir, rel, content) {
  const full = path.join(dir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content, 'utf8')
  return full
}
function remoteFile(bare, ref, rel) {
  const r = git(['--git-dir', bare, 'show', `${ref}:${rel}`], tmp)
  return r.status === 0 ? r.stdout : null
}
function remoteLog(bare, ref) {
  return mustGit(['--git-dir', bare, 'log', ref, '--format=%H|%s'], tmp).split('\n').filter(Boolean)
}
function remoteRefExists(bare, ref) {
  return git(['--git-dir', bare, 'show-ref', '--verify', '--quiet', ref], tmp).status === 0
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
async function waitFor(label, predicate, timeout = 15000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    let ok = false
    try { ok = await predicate() } catch { ok = false }
    if (ok) return
    await sleep(80)
  }
  throw new Error(`等待超时：${label}`)
}

function makeApp(vaultPath) {
  const workspaceHandlers = {}
  const appHandlers = {}
  return {
    vault: { path: vaultPath },
    workspace: {
      on(event, fn) {
        ;(workspaceHandlers[event] ||= []).push(fn)
        return () => {
          workspaceHandlers[event] = (workspaceHandlers[event] || []).filter(f => f !== fn)
        }
      },
    },
    on(event, fn) {
      ;(appHandlers[event] ||= []).push(fn)
      return () => {
        appHandlers[event] = (appHandlers[event] || []).filter(f => f !== fn)
      }
    },
    _emitApp(event, ...args) {
      for (const fn of [...(appHandlers[event] || [])]) fn(...args)
    },
    _emitWorkspace(event, ...args) {
      for (const fn of [...(workspaceHandlers[event] || [])]) fn(...args)
    },
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dist/manifest.json'), 'utf8'))
let PluginClass = null
async function loadPluginClass() {
  if (!PluginClass) {
    const mod = await import(pathToFileURL(path.join(root, 'dist/main.js')).href)
    PluginClass = mod.default
  }
  return PluginClass
}

let activePlugins = []

async function createPlugin(vaultPath, settings = {}) {
  const Cls = await loadPluginClass()
  const app = makeApp(vaultPath)
  const plugin = new Cls(app, manifest)
  noticeLog = []
  plugin.onload()
  for (const [k, v] of Object.entries(settings)) plugin.settings.set(k, v)
  activePlugins.push(plugin)
  return { app, plugin }
}

function noticesOf(type) {
  return noticeLog.filter(n => !type || (n.options && n.options.type === type) || n.options === type)
}
function noticeTexts() {
  return noticeLog.map(n => String(n.message))
}
function unload(plugin) {
  activePlugins = activePlugins.filter(p => p !== plugin)
  plugin.disposeAll()
  // 让可能在排队的操作结束
  return sleep(100)
}
function cleanupPlugins() {
  for (const p of activePlugins) {
    try { p.disposeAll() } catch { /* ignore */ }
  }
  activePlugins = []
}

// 给设置页用的假 DOM
function makeFakeInput(type = 'text') {
  return { type, value: '', checked: false, placeholder: '', min: '', max: '', step: '', style: {}, oninput: null, onchange: null, onclick: null }
}
function makeFakeSetting() {
  const s = {
    names: [], descriptions: [], inputs: [], checkboxes: [], buttons: [],
    addName(t) { s.names.push(String(t)); return s },
    addDescription(t) { s.descriptions.push(String(t)); return s },
    addText(build) { const el = makeFakeInput('text'); build(el); s.inputs.push(el); return s },
    addTextArea(build) { const el = makeFakeInput('textarea'); build(el); s.inputs.push(el); return s },
    addInput(type, build) { const el = makeFakeInput(type); build(el); s.inputs.push(el); return s },
    addCheckbox(x) {
      const el = makeFakeInput('checkbox')
      if (typeof x === 'function') x(el)
      else el.checked = Boolean(x.settings.get(x.bindingKey))
      el.onclick = () => {
        if (x && x.settings) x.settings.set(x.bindingKey, el.checked)
        if (el.onchange) el.onchange()
      }
      s.checkboxes.push({ el, x })
      return s
    },
    addButton(build) { const el = { textContent: '', onclick: null }; build(el); s.buttons.push(el); return s },
  }
  return s
}

const tests = []
function test(name, fn) { tests.push({ name, fn }) }

// ===========================================================================
// 测试用例
// ===========================================================================

test('设置页渲染、读写设置项', async () => {
  const vault = path.join(tmp, 'vault-ui')
  fs.mkdirSync(vault, { recursive: true })
  const { plugin } = await createPlugin(vault)
  assert.ok(plugin._tab, '应注册设置页')
  assert.equal(plugin._tab.name, 'Git Auto Sync')
  plugin._tab.addSettingTitle = () => {}
  plugin._tab.addSetting = build => build(makeFakeSetting())
  plugin._tab.onshow()

  const s = plugin.settings
  assert.equal(s.get('branch'), 'main')
  assert.equal(s.get('pullOnStart'), true)
  assert.equal(s.get('pushOnSave'), true)
  assert.equal(typeof s.get('commitMessage'), 'string')
  // 默认状态：未配置
  assert.equal(plugin._statusEl.textContent, 'Git: 未配置仓库')

  // 通过模拟输入修改设置项，验证会写入 settings
  const fakeRows = []
  plugin._tab.addSetting = build => { const row = makeFakeSetting(); build(row); fakeRows.push(row) }

  // 重新渲染并模拟用户输入
  plugin._tab.onshow()
  const all = fakeRows.slice(-19)
  // 找到远程仓库地址输入框（第一个文本输入）
  const urlInput = all[2] ? null : null
  // 直接按行查找：每个 addSetting 一行，用名称定位
  const rowByName = name => fakeRows.find(r => r.names.includes(name))
  const urlRow = rowByName('远程仓库地址')
  assert.ok(urlRow, '应有远程仓库地址设置')
  urlRow.inputs[0].value = plugin.settings.get('repoUrl')
  urlRow.inputs[0].value = 'https://example.com/notes.git'
  urlRow.inputs[0].oninput()
  assert.equal(s.get('repoUrl'), 'https://example.com/notes.git')

  const pathRow = rowByName('本地仓库目录')
  pathRow.inputs[0].value = 'D:\\Notes'
  pathRow.inputs[0].oninput()
  assert.equal(s.get('repoPath'), 'D:\\Notes')

  const branchRow = rowByName('推送分支')
  branchRow.inputs[0].value = 'dev'
  branchRow.inputs[0].oninput()
  assert.equal(s.get('branch'), 'dev')

  const delayRow = rowByName('保存后延迟（毫秒）')
  delayRow.inputs[0].value = '50'
  delayRow.inputs[0].oninput()
  assert.equal(s.get('pushDelay'), 200, '小于下限时钳制到 200')

  const syncPathsRow = rowByName('仅同步这些目录 / 文件')
  assert.ok(syncPathsRow, '应有仅同步目录设置')
  assert.equal(syncPathsRow.inputs[0].type, 'textarea')
  syncPathsRow.inputs[0].value = 'study-notes\nnotes2'
  syncPathsRow.inputs[0].oninput()
  assert.equal(s.get('syncPaths'), 'study-notes\nnotes2')
  syncPathsRow.inputs[0].value = ''
  syncPathsRow.inputs[0].oninput()

  const ignorePathsRow = rowByName('不同步这些目录 / 文件')
  assert.ok(ignorePathsRow, '应有不同步目录设置')
  ignorePathsRow.inputs[0].value = 'work'
  ignorePathsRow.inputs[0].oninput()
  assert.equal(s.get('ignorePaths'), 'work')

  const pullRow = rowByName('启动时自动拉取')
  pullRow.checkboxes[0].el.checked = false
  pullRow.checkboxes[0].el.onclick()
  assert.equal(s.get('pullOnStart'), false)
  assert.deepEqual(pullRow.checkboxes[0].el.checked, false)

  await unload(plugin)
})

test('初始化已有远程仓库 + 启动拉取 + 保存推送 + 无变更不重复提交', async () => {
  const bare = makeBare('remote1')
  seedRepo(bare, { 'docs/a.md': 'remote A' })
  const vault = path.join(tmp, 'notes1')
  write(vault, 'notes/home.md', 'local home v1')

  const { app, plugin } = await createPlugin(vault, {
    repoUrl: bare,
    branch: 'main',
    commitMessage: 'sync: {filename} {date} {time}',
    pullOnStart: true,
    pushOnSave: true,
    pushDelay: 250,
    startDelay: 50,
  })
  app._emitApp('load')

  // 启动拉取：远端文件被拉下来，本地已有文件保留
  await waitFor('startup pull 完成', () => fs.existsSync(path.join(vault, 'docs/a.md')))
  assert.equal(fs.readFileSync(path.join(vault, 'docs/a.md'), 'utf8'), 'remote A')
  assert.equal(fs.readFileSync(path.join(vault, 'notes/home.md'), 'utf8'), 'local home v1')
  await waitFor('启动拉取通知', () => noticeLog.some(n => /已是最新|已拉取/.test(n.message)))

  // 保存触发：修改 + 新增文件
  write(vault, 'notes/home.md', 'local home v2')
  write(vault, 'notes/new.md', 'brand new')
  const beforeCount = remoteLog(bare, 'main').length
  app._emitWorkspace('file:will-save', path.join(vault, 'notes/home.md'))

  await waitFor('保存后推送到远端', () => remoteFile(bare, 'main', 'notes/home.md') === 'local home v2')
  assert.equal(remoteFile(bare, 'main', 'notes/new.md'), 'brand new')
  assert.equal(remoteFile(bare, 'main', 'docs/a.md'), 'remote A', '远端原有文件不能被误删')
  const log = remoteLog(bare, 'main')
  assert.equal(log.length, beforeCount + 1)
  assert.match(log[0].split('|')[1], /^sync: home \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  await waitFor('成功通知', () => noticeLog.some(n => /已提交并推送到 origin\/main/.test(n.message) && n.options.type === 'success'))
  assert.match(plugin._statusEl.textContent, /^Git: 已同步 \d{2}:\d{2}$/)

  // 再次保存但没有内容变化：不应产生新提交
  noticeLog = []
  app._emitWorkspace('file:will-save', path.join(vault, 'notes/home.md'))
  await sleep(1000)
  assert.equal(remoteLog(bare, 'main').length, beforeCount + 1, '无变更时不应有新提交')
  assert.equal(noticesOf('error').length, 0)

  await unload(plugin)
})

test('启动时拉取远端的新提交（rebase 保留本地未提交修改）', async () => {
  const bare = path.join(tmp, 'remote1.git')
  const vault = path.join(tmp, 'notes1')

  // 另一个人向远端推送新文件
  const seed = fs.mkdtempSync(path.join(tmp, 'seed2-'))
  mustGit(['clone', '-q', bare, seed], tmp)
  write(seed, 'other/remote2.md', 'from remote 2')
  mustGit(['add', '-A'], seed)
  mustGit(['commit', '-q', '-m', 'remote second'], seed)
  mustGit(['push', '-q', 'origin', 'main'], seed)

  // 本地有一个未提交修改，拉取时应通过 autostash 保留
  write(vault, 'notes/local-wip.md', 'wip content')

  const { app, plugin } = await createPlugin(vault, {
    repoUrl: bare,
    branch: 'main',
    pullOnStart: true,
    startDelay: 30,
  })
  app._emitApp('load')

  await waitFor('拉取远端新文件', () => fs.existsSync(path.join(vault, 'other/remote2.md')))
  assert.equal(fs.readFileSync(path.join(vault, 'other/remote2.md'), 'utf8'), 'from remote 2')
  assert.equal(fs.readFileSync(path.join(vault, 'notes/local-wip.md'), 'utf8'), 'wip content', '本地未提交修改应保留')
  await waitFor('拉取通知', () => noticeLog.some(n => /已拉取 origin\/main 的最新内容/.test(n.message)))
  assert.equal(noticesOf('error').length, 0)

  await unload(plugin)
})

test('推送被拒绝时自动 pull --rebase 并重试推送', async () => {
  const bare = path.join(tmp, 'remote1.git')
  const vault = path.join(tmp, 'notes1')
  const before = remoteLog(bare, 'main').length

  // 远端又前进了一个提交
  const seed = fs.mkdtempSync(path.join(tmp, 'seed3-'))
  mustGit(['clone', '-q', bare, seed], tmp)
  write(seed, 'other/remote3.md', 'from remote 3')
  mustGit(['add', '-A'], seed)
  mustGit(['commit', '-q', '-m', 'remote third'], seed)
  mustGit(['push', '-q', 'origin', 'main'], seed)

  const { app, plugin } = await createPlugin(vault, {
    repoUrl: bare,
    branch: 'main',
    pushOnSave: true,
    pushDelay: 200,
    pullOnStart: false,
  })
  write(vault, 'notes/local3.md', 'local 3')
  app._emitWorkspace('file:will-save', path.join(vault, 'notes/local3.md'))

  await waitFor('重试推送成功', () => remoteFile(bare, 'main', 'notes/local3.md') === 'local 3')
  assert.equal(remoteFile(bare, 'main', 'other/remote3.md'), 'from remote 3', '远端新提交应保留')
  assert.equal(remoteLog(bare, 'main').length, before + 2)
  assert.equal(git(['status', '--porcelain'], vault).stdout.trim(), '', '工作区应干净')
  assert.equal(noticesOf('error').length, 0)

  await unload(plugin)
})

test('推送到指定分支 dev（不影响 main）', async () => {
  const bare = path.join(tmp, 'remote1.git')
  const vault = path.join(tmp, 'notes1')
  const mainBefore = remoteLog(bare, 'main').length

  const { app, plugin } = await createPlugin(vault, {
    repoUrl: bare,
    branch: 'dev',
    pushOnSave: true,
    pushDelay: 200,
    pullOnStart: false,
    commitMessage: 'dev: {branch} / {filename}',
  })
  write(vault, 'notes/dev.md', 'dev branch note')
  app._emitWorkspace('file:will-save', path.join(vault, 'notes/dev.md'))

  await waitFor('dev 分支出现', () => remoteRefExists(bare, 'refs/heads/dev'))
  await waitFor('dev 分支内容推送', () => remoteFile(bare, 'dev', 'notes/dev.md') === 'dev branch note')
  assert.match(remoteLog(bare, 'dev')[0].split('|')[1], /^dev: dev \/ dev$/)
  assert.equal(remoteLog(bare, 'main').length, mainBefore, 'main 分支不应变化')
  assert.equal(remoteFile(bare, 'main', 'notes/dev.md'), null)
  assert.equal(mustGit(['symbolic-ref', '--short', 'HEAD'], vault), 'dev', '本地应切换到目标分支')

  // 切回 main 后继续工作
  const { app: app2, plugin: plugin2 } = await createPlugin(vault, {
    repoUrl: bare,
    branch: 'main',
    pushOnSave: true,
    pushDelay: 200,
    pullOnStart: false,
  })
  write(vault, 'notes/back-main.md', 'back to main')
  app2._emitWorkspace('file:will-save', path.join(vault, 'notes/back-main.md'))
  await waitFor('切回 main 并推送', () => remoteFile(bare, 'main', 'notes/back-main.md') === 'back to main')
  assert.equal(mustGit(['symbolic-ref', '--short', 'HEAD'], vault), 'main')
  await unload(plugin)
  await unload(plugin2)
})

test('本地目录不存在时自动克隆远程仓库', async () => {
  const bare = makeBare('remote-clone')
  seedRepo(bare, { 'README.md': 'clone me', 'docs/guide.md': 'guide' })
  const target = path.join(tmp, 'cloned-notes', 'vault')

  const { app, plugin } = await createPlugin('', {
    repoUrl: bare,
    repoPath: target,
    branch: 'main',
    pullOnStart: true,
    startDelay: 30,
    pushDelay: 200,
  })
  app._emitApp('load')

  await waitFor('克隆完成', () => fs.existsSync(path.join(target, 'README.md')) && fs.existsSync(path.join(target, '.git')))
  assert.equal(fs.readFileSync(path.join(target, 'README.md'), 'utf8'), 'clone me')
  assert.equal(fs.readFileSync(path.join(target, 'docs/guide.md'), 'utf8'), 'guide')

  write(target, 'README.md', 'edited after clone')
  app._emitWorkspace('file:will-save', path.join(target, 'README.md'))
  await waitFor('克隆后的仓库可推送', () => remoteFile(bare, 'main', 'README.md') === 'edited after clone')
  assert.equal(noticesOf('error').length, 0)
  await unload(plugin)
})

test('远程为空仓库时初始化本地目录，首次保存创建远程分支', async () => {
  const bare = makeBare('remote-empty')
  const local = path.join(tmp, 'notes-empty-remote')
  write(local, 'note.md', 'first note')

  const { app, plugin } = await createPlugin('', {
    repoUrl: bare,
    repoPath: local,
    branch: 'main',
    pullOnStart: true,
    startDelay: 30,
    pushDelay: 200,
  })
  app._emitApp('load')

  await waitFor('初始化完成', () => fs.existsSync(path.join(local, '.git')))
  await sleep(700)
  assert.equal(noticesOf('error').length, 0)
  assert.equal(remoteRefExists(bare, 'refs/heads/main'), false, '未保存前没有远程分支')

  write(local, 'note.md', 'first note v2')
  app._emitWorkspace('file:will-save', path.join(local, 'note.md'))
  await waitFor('首次推送创建 main 分支', () => remoteFile(bare, 'main', 'note.md') === 'first note v2')
  assert.equal(remoteLog(bare, 'main').length, 1)
  assert.equal(noticesOf('error').length, 0)
  await unload(plugin)
})

test('初始化时本地与远端同名文件冲突：保留本地文件、不删除远端独有文件', async () => {
  const bare = makeBare('remote-conflict')
  seedRepo(bare, { 'conflict.md': 'remote version', 'remote-only.md': 'remote only' })
  const local = path.join(tmp, 'notes-conflict')
  write(local, 'conflict.md', 'local version')
  write(local, 'local-only.md', 'local only')

  const { app, plugin } = await createPlugin('', {
    repoUrl: bare,
    repoPath: local,
    branch: 'main',
    pullOnStart: true,
    startDelay: 30,
    pushDelay: 200,
  })
  app._emitApp('load')

  await waitFor('初始化完成并恢复远端独有文件', () => fs.existsSync(path.join(local, 'remote-only.md')))
  assert.equal(fs.readFileSync(path.join(local, 'conflict.md'), 'utf8'), 'local version', '同名文件应保留本地内容')
  assert.equal(fs.readFileSync(path.join(local, 'remote-only.md'), 'utf8'), 'remote only')
  assert.equal(fs.readFileSync(path.join(local, 'local-only.md'), 'utf8'), 'local only')
  await waitFor('同名文件冲突提示', () => noticeLog.some(n => /同名文件/.test(n.message)))

  // 保存后合并推送：远端独有文件必须保留，本地内容覆盖同名文件
  app._emitWorkspace('file:will-save', path.join(local, 'conflict.md'))
  await waitFor('冲突合并推送', () => remoteFile(bare, 'main', 'conflict.md') === 'local version')
  assert.equal(remoteFile(bare, 'main', 'remote-only.md'), 'remote only', '远端独有文件不能被误删')
  assert.equal(remoteFile(bare, 'main', 'local-only.md'), 'local only')
  assert.equal(noticesOf('error').length, 0)

  await unload(plugin)
})

test('未配置仓库时安静跳过启动与保存；手动命令给出清晰提示', async () => {
  const vault = path.join(tmp, 'notes-unconfigured')
  write(vault, 'a.md', 'hello')
  const { app, plugin } = await createPlugin(vault, { startDelay: 30 })
  assert.equal(plugin._statusEl.textContent, 'Git: 未配置仓库')
  app._emitApp('load')
  await sleep(300)
  app._emitWorkspace('file:will-save', path.join(vault, 'a.md'))
  await sleep(600)
  assert.equal(noticeLog.length, 0, '未配置时不应弹出任何通知')

  plugin.runManualPush()
  await waitFor('手动推送错误提示', () => noticeLog.some(n => n.options.type === 'error'))
  assert.match(noticeTexts().join('\n'), /未配置|不是 Git 仓库|未找到/)
  assert.equal(plugin._statusEl.textContent, 'Git: 同步失败')
  assert.equal(fs.existsSync(path.join(vault, '.git')), false, '未填写仓库地址时不应创建 .git')
  await unload(plugin)
})

test('手动命令：状态栏点击立即同步、拉取、推送、初始化', async () => {
  const bare = path.join(tmp, 'remote1.git')
  const vault = path.join(tmp, 'notes1')

  const { app, plugin } = await createPlugin(vault, {
    repoUrl: bare,
    branch: 'main',
    pushOnSave: false,
    pullOnStart: false,
    pushDelay: 200,
  })
  // 拉取命令
  plugin._commands.find(c => c.id === 'pull').callback()
  await waitFor('手动拉取通知', () => noticeLog.some(n => /Git：已是最新|已拉取/.test(n.message)))
  assert.equal(noticesOf('error').length, 0)

  // 推送命令
  write(vault, 'notes/manual-push.md', 'manual')
  noticeLog = []
  plugin._commands.find(c => c.id === 'push').callback()
  await waitFor('手动推送成功', () => remoteFile(bare, 'main', 'notes/manual-push.md') === 'manual')
  await waitFor('手动推送通知', () => noticeLog.some(n => /已提交并推送到 origin\/main/.test(n.message)))

  // 状态栏点击：立即同步（拉取 + 推送）
  const seed = fs.mkdtempSync(path.join(tmp, 'seed-manual-'))
  mustGit(['clone', '-q', bare, seed], tmp)
  write(seed, 'other/manual-remote.md', 'remote manual')
  mustGit(['add', '-A'], seed)
  mustGit(['commit', '-q', '-m', 'remote manual'], seed)
  mustGit(['push', '-q', 'origin', 'main'], seed)

  write(vault, 'notes/manual-sync.md', 'sync me')
  noticeLog = []
  plugin._statusEl.onclick()
  await waitFor('立即同步拉取远端文件', () => fs.existsSync(path.join(vault, 'other/manual-remote.md')))
  await waitFor('立即同步推送本地文件', () => remoteFile(bare, 'main', 'notes/manual-sync.md') === 'sync me')
  await waitFor('立即同步通知', () => noticeLog.some(n => /Git 同步完成/.test(n.message)))
  assert.equal(noticesOf('error').length, 0)

  // 初始化命令
  noticeLog = []
  plugin._commands.find(c => c.id === 'init').callback()
  await waitFor('初始化命令通知', () => noticeLog.some(n => /Git 仓库已就绪/.test(n.message)))
  await unload(plugin)
})

test('远程地址无效时给出中文错误提示且不崩溃', async () => {
  const local = path.join(tmp, 'notes-bad-remote')
  write(local, 'note.md', 'x')
  const { app, plugin } = await createPlugin('', {
    repoUrl: path.join(tmp, 'no-such-remote.git'),
    repoPath: local,
    branch: 'main',
    pullOnStart: true,
    startDelay: 30,
  })
  app._emitApp('load')
  await waitFor('错误提示', () => noticeLog.some(n => n.options.type === 'error'), 12000)
  const text = noticeTexts().join('\n')
  assert.match(text, /远程仓库地址无效|拉取远程分支失败|启动时拉取失败/)
  assert.equal(plugin._statusEl.textContent, 'Git: 同步失败')
  await unload(plugin)
})

test('多文件夹：仅同步 study-notes，work 目录保存不触发同步且永远不会被提交', async () => {
  const bare = makeBare('remote-scope')
  seedRepo(bare, { 'study-notes/existing.md': 'remote existing' })
  const vault = path.join(tmp, 'notes-scope')
  write(vault, 'study-notes/a.md', 'study a')
  write(vault, 'work/w.md', 'work secret')
  write(vault, 'top.md', 'top before')

  const { app, plugin } = await createPlugin(vault, {
    repoUrl: bare,
    branch: 'main',
    syncPaths: 'study-notes',
    ignorePaths: 'work',
    pullOnStart: false,
    pushOnSave: true,
    pushDelay: 220,
  })

  // 初始化仓库（第一次推送时完成）
  const before = remoteLog(bare, 'main').length
  // 保存 work 下的文件：不应触发任何同步
  app._emitWorkspace('file:will-save', path.join(vault, 'work/w.md'))
  await sleep(700)
  assert.equal(remoteLog(bare, 'main').length, before, '保存 work 不应产生提交')
  assert.equal(remoteFile(bare, 'main', 'work/w.md'), null)

  // 保存 study-notes 下的文件：只提交同步范围内的文件
  write(vault, 'side.md', 'outside include')
  write(vault, 'top.md', 'top after')
  app._emitWorkspace('file:will-save', path.join(vault, 'study-notes/a.md'))
  await waitFor('study-notes 推送成功', () => remoteFile(bare, 'main', 'study-notes/a.md') === 'study a')
  assert.equal(remoteFile(bare, 'main', 'work/w.md'), null, 'work 不应被推送')
  assert.equal(remoteFile(bare, 'main', 'top.md'), null, '未包含在同步范围的顶层文件不应被推送')
  assert.equal(remoteFile(bare, 'main', 'side.md'), null, '未包含在同步范围的顶层文件不应被推送')
  assert.equal(remoteLog(bare, 'main').length, before + 1)

  // 手动“提交并推送”同样遵守同步范围：work / top / side 仍留在本地
  write(vault, 'work/w2.md', 'work 2')
  write(vault, 'study-notes/b.md', 'study b')
  noticeLog = []
  plugin.runManualPush()
  await waitFor('手动推送 study-notes', () => remoteFile(bare, 'main', 'study-notes/b.md') === 'study b')
  assert.equal(remoteFile(bare, 'main', 'work/w2.md'), null)
  assert.equal(remoteFile(bare, 'main', 'top.md'), null)
  const workStatus = mustGit(['status', '--porcelain'], vault)
  assert.match(workStatus, /\?\? work\//, 'work 目录应保持本地未跟踪')
  assert.match(workStatus, /\?\? top\.md/, '范围外的 top.md 应保持本地未提交')
  assert.equal(mustGit(['status', '--porcelain', '--', 'study-notes'], vault), '', 'study-notes 应已提交干净')
  assert.equal(noticesOf('error').length, 0)

  // 本地手动暂存的 work 文件也不能被插件提交
  fs.writeFileSync(path.join(vault, 'work/w.md'), 'work staged change', 'utf8')
  mustGit(['add', '--', 'work/w.md'], vault)
  write(vault, 'study-notes/c.md', 'study c')
  noticeLog = []
  app._emitWorkspace('file:will-save', path.join(vault, 'study-notes/c.md'))
  await waitFor('再次推送 study-notes', () => remoteFile(bare, 'main', 'study-notes/c.md') === 'study c')
  const filesInLastCommit = mustGit(['show', '--pretty=format:', '--name-only', 'HEAD'], vault)
  assert.ok(!filesInLastCommit.includes('work/'), `提交中不应包含 work：${filesInLastCommit}`)
  assert.equal(remoteFile(bare, 'main', 'work/w.md'), null)
  assert.equal(noticesOf('error').length, 0)

  await unload(plugin)
})

test('仅配置“不同步目录”时：保存被忽略目录静默跳过，其他文件正常推送且排除忽略目录', async () => {
  const bare = makeBare('remote-ignore-only')
  seedRepo(bare, { 'README.md': 'remote readme' })
  const vault = path.join(tmp, 'notes-ignore-only')
  write(vault, 'note.md', 'note v1')
  write(vault, 'work/w.md', 'work secret')

  const { app, plugin } = await createPlugin(vault, {
    repoUrl: bare,
    branch: 'main',
    ignorePaths: 'work',
    pullOnStart: false,
    pushOnSave: true,
    pushDelay: 200,
  })

  // 保存 work：不应触发初始化/推送，也不应弹通知
  app._emitWorkspace('file:will-save', path.join(vault, 'work/w.md'))
  await sleep(600)
  assert.equal(remoteLog(bare, 'main').length, 1, '保存 work 不应产生提交')
  assert.equal(noticeLog.length, 0, '保存 work 不应有任何通知')

  // 保存根目录 note.md：只提交 note.md，排除 work
  write(vault, 'note.md', 'note v2')
  app._emitWorkspace('file:will-save', path.join(vault, 'note.md'))
  await waitFor('note.md 推送', () => remoteFile(bare, 'main', 'note.md') === 'note v2')
  assert.equal(remoteFile(bare, 'main', 'work/w.md'), null)
  assert.equal(remoteLog(bare, 'main').length, 2)
  assert.equal(noticesOf('error').length, 0)

  await unload(plugin)
})

test('仓库目录外的工作文件夹保存时不触发推送（多文件夹各自编辑）', async () => {
  const bare = makeBare('remote-separate')
  seedRepo(bare, { 'README.md': 'repo readme' })
  const base = path.join(tmp, 'multi-root')
  const study = path.join(base, 'study-notes')
  const work = path.join(base, 'work')
  write(study, 's.md', 'study v1')
  write(work, 'w.md', 'work v1')

  const { app, plugin } = await createPlugin(base, {
    repoUrl: bare,
    repoPath: study,
    branch: 'main',
    pullOnStart: false,
    pushOnSave: true,
    pushDelay: 200,
  })

  // 保存 work 文件夹里的文件（不在本地仓库目录内）：跳过
  app._emitWorkspace('file:will-save', path.join(work, 'w.md'))
  await sleep(600)
  assert.equal(remoteLog(bare, 'main').length, 1, '保存仓库外的 work 不应触发推送')
  assert.equal(noticeLog.length, 0)

  // 保存仓库目录内的文件：正常推送
  write(study, 's.md', 'study v2')
  app._emitWorkspace('file:will-save', path.join(study, 's.md'))
  await waitFor('study 仓库推送', () => remoteFile(bare, 'main', 's.md') === 'study v2')
  assert.equal(remoteFile(bare, 'main', 'work/w.md'), null)
  assert.equal(remoteLog(bare, 'main').length, 2)
  assert.equal(noticesOf('error').length, 0)

  await unload(plugin)
})

test('生成提交信息支持全部占位符', async () => {
  const vault = path.join(tmp, 'notes-template')
  fs.mkdirSync(vault, { recursive: true })
  const { plugin } = await createPlugin(vault, {
    branch: 'feature-x',
    commitMessage: ' [{date}] [{time}] [{datetime}] [{filename}] [{branch}] ',
  })
  const msg = plugin.renderCommitMessage(path.join(vault, 'dir', 'my-note.md'), 'feature-x')
  assert.match(msg, /^\[\d{4}-\d{2}-\d{2}\] \[\d{2}:\d{2}:\d{2}\] \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] \[my-note\] \[feature-x\]$/)
  await unload(plugin)
})

// ===========================================================================
// 运行
// ===========================================================================
let failed = 0
for (const t of tests) {
  const start = Date.now()
  try {
    await t.fn()
    console.log(`PASS  ${t.name} (${Date.now() - start}ms)`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${t.name} (${Date.now() - start}ms)`)
    console.error(e && e.stack || e)
  } finally {
    cleanupPlugins()
    noticeLog = []
    await sleep(150)
  }
}
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
console.log(failed ? `\n${failed}/${tests.length} 个测试失败` : `\n全部 ${tests.length} 个测试通过`)
process.exit(failed ? 1 : 0)
