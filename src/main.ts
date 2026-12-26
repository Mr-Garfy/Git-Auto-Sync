import { spawn } from 'child_process'
import * as nodeFs from 'fs'
import * as nodePath from 'path'
import * as nodeOs from 'os'
import { Plugin, PluginSettings, SettingTab, Notice } from '@typora-community-plugin/core'

const DEFAULT_BRANCH = 'main'
const DEFAULT_COMMIT_MESSAGE = 'docs: update {datetime}'
const NET_TIMEOUT = 90_000
const LOCAL_TIMEOUT = 30_000

type Settings = {
  repoUrl: string
  repoPath: string
  branch: string
  syncPaths: string
  ignorePaths: string
  commitMessage: string
  pullOnStart: boolean
  pushOnSave: boolean
  pushDelay: number
  startDelay: number
  showNotice: boolean
}

const DEFAULT_SETTINGS: Settings = {
  repoUrl: '',
  repoPath: '',
  branch: DEFAULT_BRANCH,
  syncPaths: '',
  ignorePaths: '',
  commitMessage: DEFAULT_COMMIT_MESSAGE,
  pullOnStart: true,
  pushOnSave: true,
  pushDelay: 1200,
  startDelay: 1500,
  showNotice: true,
}

type RunResult = {
  code: number
  out: string
  err: string
  timedOut?: boolean
  timeoutMs?: number
}

type RepoContext = {
  dir: string
  branch: string
}

class GitSyncError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitSyncError'
  }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function isDir(p: string): boolean {
  try {
    return nodeFs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isFile(p: string): boolean {
  try {
    return nodeFs.statSync(p).isFile()
  } catch {
    return false
  }
}

function ensureDir(p: string): void {
  try {
    nodeFs.mkdirSync(p, { recursive: true })
  } catch {
    // 后续的 git 命令会给出更准确的错误
  }
}

function normalizeLocalPath(input: string): string {
  let p = (input || '').trim()
  if (!p) return ''
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1).trim()
  }
  if (!p) return ''
  if (p === '~') {
    p = nodeOs.homedir()
  } else if (p.startsWith('~/') || p.startsWith('~\\')) {
    p = nodePath.join(nodeOs.homedir(), p.slice(2))
  }
  p = nodePath.normalize(p)
  const isRoot = /^[A-Za-z]:[\\/]?$/.test(p) || p === '/' || p === '\\'
  if (!isRoot && p.length > 1) {
    p = p.replace(/[\\/]+$/, '')
  }
  return p
}

function redact(text: string): string {
  return text.replace(/(https?:\/\/)[^/\s@]+@/gi, '$1***@')
}

function briefGitText(text: string): string {
  const lines = text
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !/^hint:/i.test(l) && !/^warning:/i.test(l))
  const fatal = lines.filter(l => /fatal:|error:/i.test(l))
  const picked = fatal.length ? fatal[fatal.length - 1] : lines[lines.length - 1] || ''
  return redact(picked).slice(0, 240)
}

function isBranchNotFoundError(r: RunResult): boolean {
  const t = `${r.err}\n${r.out}`
  return /Remote branch .* not found in upstream|couldn't find remote ref|no such remote ref|Could not find remote branch|not found in upstream|Unable to find remote branch/i.test(t)
}

function isPushRejected(r: RunResult): boolean {
  const t = `${r.err}\n${r.out}`
  if (/Authentication failed|Permission denied|could not read Username|unable to access|Could not resolve host/i.test(t)) return false
  return /\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(t)
}

function describeGitFailure(prefix: string, r: RunResult): string {
  if (r.timedOut) {
    return `${prefix}：操作超时（${Math.round((r.timeoutMs || NET_TIMEOUT) / 1000)} 秒），请检查网络或远程仓库是否可访问`
  }
  const text = `${r.err}\n${r.out}`
  const brief = briefGitText(text)

  if (/Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey|Invalid username or password|HTTP Basic: Access denied|Repository not found|returned error: 403/i.test(text)) {
    return `${prefix}：Git 认证失败。请先在命令行对该仓库执行一次 git pull / git push 完成账号或 SSH 密钥配置（${brief}）`
  }
  if (/Could not resolve host|Failed to connect|Connection timed out|Connection refused|unable to access|Network is unreachable|Could not resolve hostname|Operation timed out/i.test(text)) {
    return `${prefix}：无法连接远程仓库，请检查网络或代理（${brief}）`
  }
  if (/Please tell me who you are|unable to auto-detect email address|empty ident name|Author identity unknown/i.test(text)) {
    return `${prefix}：未配置 Git 提交者身份，请先执行 git config --global user.name "名字" 和 git config --global user.email "邮箱"`
  }
  if (/CONFLICT|Automatic merge failed|could not apply|Resolve all conflicts manually|needs merge|You have unmerged files/i.test(text)) {
    return `${prefix}：存在合并/变基冲突，请在仓库目录用命令行手动解决后再试（${brief}）`
  }
  if (/not a git repository/i.test(text)) {
    return `${prefix}：目录不是 Git 仓库（${brief}）`
  }
  if (/does not appear to be a git repository|Could not read from remote repository/i.test(text)) {
    return `${prefix}：远程仓库地址无效或无权访问，请检查仓库地址（${brief}）`
  }
  if (/detected dubious ownership/i.test(text)) {
    return `${prefix}：Git 认为仓库目录所有者不安全，请执行 git config --global --add safe.directory <仓库目录>（${brief}）`
  }
  return `${prefix}：${brief || `git 退出码 ${r.code}`}`
}

const IS_WIN = (() => {
  try {
    return (globalThis as any).process?.platform === 'win32'
  } catch {
    return false
  }
})()

// 把设置中的“同步范围”解析为多行路径条目（换行 / 分号分隔）
function splitScopeEntries(text: string): string[] {
  return (text || '')
    .split(/[\r\n;；]+/)
    .map(line => {
      let s = line.trim()
      if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        s = s.slice(1, -1).trim()
      }
      return s
    })
    .filter(Boolean)
}

function toComparePath(p: string): string {
  let s = nodePath.normalize(p || '').replace(/\\/g, '/')
  if (s.length > 1) s = s.replace(/\/+$/, '')
  return IS_WIN ? s.toLowerCase() : s
}

// child 是否等于 parent 或位于 parent 目录之内
function isPathInside(parent: string, child: string): boolean {
  const a = toComparePath(parent)
  const b = toComparePath(child)
  if (!a || !b) return false
  if (a === b) return true
  return b.startsWith(a.endsWith('/') ? a : a + '/')
}

function resolveScopePath(entry: string, baseDir: string): string {
  let e = entry
  if (e === '~' || e.startsWith('~/') || e.startsWith('~\\')) e = normalizeLocalPath(e)
  const abs = nodePath.isAbsolute(e) ? e : nodePath.join(baseDir, e)
  return normalizeLocalPath(abs)
}

function validateBranch(branch: string): void {
  if (!branch) return
  const invalid =
    branch.startsWith('-') ||
    /\s/.test(branch) ||
    /[~^:?*[\\]/.test(branch) ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch.includes('//') ||
    branch === '@' ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock')
  if (invalid) throw new GitSyncError(`分支名不合法：「${branch}」`)
}

function runGit(args: string[], cwd: string, options: { timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise(resolve => {
    let settled = false
    let out = ''
    let err = ''
    let child: any = null
    const timeoutMs = options.timeoutMs || LOCAL_TIMEOUT

    const finish = (r: RunResult) => {
      if (settled) return
      settled = true
      resolve(r)
    }

    const env: Record<string, string> = Object.assign(
      {},
      ((globalThis as any).process && (globalThis as any).process.env) || {},
      {
        // 禁止 git 弹出账号密码输入 / 凭据管理器窗口，避免在 Typora 里卡住
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        LC_ALL: 'C',
        LANG: 'C',
      },
    )

    try {
      child = spawn('git', args, { cwd, env, windowsHide: true })
    } catch (e: any) {
      finish({ code: -1, out: '', err: String((e && e.message) || e) })
      return
    }

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish({ code: -2, out, err: err || 'timeout', timedOut: true, timeoutMs })
    }, timeoutMs)

    if (child.stdout) child.stdout.on('data', (d: any) => { out += String(d) })
    if (child.stderr) child.stderr.on('data', (d: any) => { err += String(d) })
    child.on('error', (e: any) => {
      clearTimeout(timer)
      const msg = String((e && e.message) || e)
      finish({
        code: -1,
        out,
        err: /ENOENT/.test(msg) ? '未找到 git 命令，请先安装 Git 并把 git 加入 PATH' : msg,
      })
    })
    child.on('close', (code: number) => {
      clearTimeout(timer)
      finish({ code: code == null ? -1 : code, out, err })
    })
  })
}

// ---------------------------------------------------------------------------
// 设置页
// ---------------------------------------------------------------------------

class GitAutoSyncSettingTab extends SettingTab {
  private plugin: GitAutoSyncPlugin

  constructor(plugin: GitAutoSyncPlugin) {
    super()
    this.plugin = plugin
  }

  get name(): string {
    return 'Git Auto Sync'
  }

  onshow(): void {
    this.containerEl.innerHTML = ''
    const p = this.plugin

    this.addSettingTitle('仓库')

    this.addSetting(setting => {
      setting.addName('远程仓库地址')
      setting.addDescription('例如 https://github.com/you/notes.git 或 git@github.com:you/notes.git；留空则使用本地仓库已有的 origin')
      setting.addText(input => {
        input.type = 'text'
        input.value = p.getSettingText('repoUrl')
        input.placeholder = 'https://github.com/user/notes.git'
        input.oninput = () => { p.settings.set('repoUrl', input.value) }
      })
    })

    this.addSetting(setting => {
      setting.addName('本地仓库目录')
      setting.addDescription('留空表示直接使用当前 Typora 打开 / 笔记所在的文件夹；目录不存在且填了仓库地址时会自动克隆')
      setting.addText(input => {
        input.type = 'text'
        input.value = p.getSettingText('repoPath')
        input.placeholder = '留空 = 当前笔记文件夹，例如 D:\\Notes'
        input.oninput = () => { p.settings.set('repoPath', input.value) }
      })
    })

    this.addSetting(setting => {
      setting.addName('推送分支')
      setting.addDescription('拉取和推送的目标分支；留空则使用当前分支')
      setting.addText(input => {
        input.type = 'text'
        input.value = p.getSettingText('branch')
        input.placeholder = 'main'
        input.oninput = () => { p.settings.set('branch', input.value) }
      })
    })

    this.addSettingTitle('同步范围（多文件夹时只同步其中一部分）')

    this.addSetting(setting => {
      setting.addName('仅同步这些目录 / 文件')
      setting.addDescription('每行一个，也可用分号分隔，路径相对本地仓库目录（如 study-notes）；留空表示整个仓库都同步。填写后，其他目录保存时不会触发提交推送，也不会被提交')
      setting.addTextArea(el => {
        el.value = p.getSettingText('syncPaths')
        el.placeholder = 'study-notes'
        el.rows = 3
        el.oninput = () => { p.settings.set('syncPaths', el.value) }
      })
    })

    this.addSetting(setting => {
      setting.addName('不同步这些目录 / 文件')
      setting.addDescription('每行一个，也可用分号分隔，路径相对本地仓库目录（如 work）；优先级高于“仅同步这些目录”。这些目录保存时不会触发推送，且提交/推送时会被排除')
      setting.addTextArea(el => {
        el.value = p.getSettingText('ignorePaths')
        el.placeholder = 'work'
        el.rows = 3
        el.oninput = () => { p.settings.set('ignorePaths', el.value) }
      })
    })

    this.addSettingTitle('自动同步')

    this.addSetting(setting => {
      setting.addName('启动时自动拉取')
      setting.addDescription('Typora 启动并加载完成后，自动从远程仓库拉取到目标分支')
      setting.addCheckbox({ settings: p.settings as any, bindingKey: 'pullOnStart' })
    })

    this.addSetting(setting => {
      setting.addName('保存时自动推送')
      setting.addDescription('保存文件后自动执行 git add / commit / push，提交信息使用下方模板')
      setting.addCheckbox({ settings: p.settings as any, bindingKey: 'pushOnSave' })
    })

    this.addSetting(setting => {
      setting.addName('提交信息模板')
      setting.addDescription('可用占位符：{date} {time} {datetime} {filename} {branch}')
      setting.addText(input => {
        input.type = 'text'
        input.value = p.getSettingText('commitMessage')
        input.placeholder = DEFAULT_COMMIT_MESSAGE
        input.oninput = () => { p.settings.set('commitMessage', input.value) }
      })
    })

    this.addSetting(setting => {
      setting.addName('保存后延迟（毫秒）')
      setting.addDescription('保存事件触发时文件可能尚未写完，等待一段时间再推送；范围 200 ~ 60000')
      setting.addInput('number', input => {
        input.min = '200'
        input.max = '60000'
        input.step = '100'
        input.value = String(p.settings.get('pushDelay') ?? DEFAULT_SETTINGS.pushDelay)
        input.oninput = () => {
          if (input.value === '') return
          p.settings.set('pushDelay', clampInt(input.value, 200, 60000, DEFAULT_SETTINGS.pushDelay))
        }
      })
    })

    this.addSetting(setting => {
      setting.addName('启动拉取延迟（毫秒）')
      setting.addDescription('启动后等待多久再拉取，避免 Typora 还没打开笔记文件夹；范围 0 ~ 60000')
      setting.addInput('number', input => {
        input.min = '0'
        input.max = '60000'
        input.step = '100'
        input.value = String(p.settings.get('startDelay') ?? DEFAULT_SETTINGS.startDelay)
        input.oninput = () => {
          if (input.value === '') return
          p.settings.set('startDelay', clampInt(input.value, 0, 60000, DEFAULT_SETTINGS.startDelay))
        }
      })
    })

    this.addSetting(setting => {
      setting.addName('显示通知')
      setting.addDescription('显示自动同步成功 / 已是最新等提示（错误提示始终显示）')
      setting.addCheckbox({ settings: p.settings as any, bindingKey: 'showNotice' })
    })

    this.addSettingTitle('手动操作')

    this.addSetting(setting => {
      setting.addName('立即同步')
      setting.addDescription('先拉取远程更新，再提交并推送本地更改')
      setting.addButton(btn => {
        btn.textContent = '立即同步'
        btn.onclick = () => { p.runManualSync() }
      })
    })
  }
}

// ---------------------------------------------------------------------------
// 插件本体
// ---------------------------------------------------------------------------

export default class GitAutoSyncPlugin extends Plugin {
  private queue: Promise<any> = Promise.resolve()
  private pushTimer: any = null
  private pendingFile: string | undefined
  private unloaded = false
  private syncing = false
  private statusEl: HTMLElement | null = null
  private lastErrorMsg = ''
  private lastErrorAt = 0

  onload(): void {
    this.registerSettings(new PluginSettings<Settings>(this.app as any, this.manifest, { version: 1 }))
    this.settings.setDefault(DEFAULT_SETTINGS as any)
    this.registerSettingTab(new GitAutoSyncSettingTab(this) as any)

    try {
      this.statusEl = this.addStatusBarItem({
        position: 'right',
        type: 'item',
        hint: 'Git Auto Sync：点击立即同步',
      })
      this.statusEl.style.cursor = 'pointer'
      this.statusEl.onclick = () => { this.runManualSync() }
    } catch {
      this.statusEl = null
    }
    this.refreshIdleStatus()

    this.registerCommand({
      id: 'sync-now',
      title: '立即同步（拉取 + 提交 + 推送）',
      scope: 'global',
      hotkey: 'Ctrl+Alt+S',
      callback: () => { this.runManualSync() },
    })
    this.registerCommand({
      id: 'pull',
      title: '从远程拉取',
      scope: 'global',
      callback: () => { this.runManualPull() },
    })
    this.registerCommand({
      id: 'push',
      title: '提交并推送到远程',
      scope: 'global',
      hotkey: 'Ctrl+Alt+P',
      callback: () => { this.runManualPush() },
    })
    this.registerCommand({
      id: 'init',
      title: '初始化 / 关联远程仓库',
      scope: 'global',
      callback: () => { this.runInit() },
    })

    // 保存文件时触发自动推送
    this.register(this.app.workspace.on('file:will-save', (filePath: string) => {
      this.onFileWillSave(filePath)
    }))

    // 设置改动后刷新状态栏
    try {
      const off = (this.settings as any).onChange('*', () => {
        if (!this.syncing) this.refreshIdleStatus()
      })
      if (typeof off === 'function') this.register(off)
    } catch { /* ignore */ }

    {
      let started = false
      const schedule = () => {
        if (started || this.unloaded) return
        if (!this.settings.get('pullOnStart')) return
        started = true
        const delay = clampInt(this.settings.get('startDelay'), 0, 60000, DEFAULT_SETTINGS.startDelay)
        const t = setTimeout(() => { this.runStartupPull() }, delay)
        this.register(() => clearTimeout(t))
      }
      try {
        const dispose = (this.app as any).on('load', schedule)
        if (typeof dispose === 'function') this.register(dispose)
      } catch { /* ignore */ }
      // 兜底：极少数情况下 load 事件未触发时，也不至于永远不拉取
      const fallback = setTimeout(schedule, 5000)
      this.register(() => clearTimeout(fallback))
    }

    this.register(() => {
      this.unloaded = true
      if (this.pushTimer) {
        clearTimeout(this.pushTimer)
        this.pushTimer = null
      }
    })
  }

  // ---- 设置读写 -----------------------------------------------------------

  getSettingText(key: keyof Settings): string {
    const value = this.settings.get(key)
    return value == null ? '' : String(value)
  }

  private getRepoUrl(): string {
    return this.getSettingText('repoUrl').trim()
  }

  private getRepoPathSetting(): string {
    return this.getSettingText('repoPath').trim()
  }

  private getBranchSetting(): string {
    return this.getSettingText('branch').trim()
  }

  private getVaultDir(): string {
    try {
      const p = (this.app as any).vault && (this.app as any).vault.path
      return typeof p === 'string' ? normalizeLocalPath(p) : ''
    } catch {
      return ''
    }
  }

  private getRepoDir(): string {
    const configured = this.getRepoPathSetting()
    if (configured) return normalizeLocalPath(configured)
    return this.getVaultDir()
  }

  private isConfigured(): boolean {
    if (this.getRepoUrl()) return true
    const dir = this.getRepoDir()
    if (!dir) return false
    return isDir(nodePath.join(dir, '.git')) || isFile(nodePath.join(dir, '.git'))
  }

  // ---- 同步范围 -------------------------------------------------------------
  // 返回保存的文件是否在同步范围内：必须位于本地仓库目录内，
  // 若填写了“仅同步这些目录”则必须位于其中之一，且不能位于“不同步这些目录”中。

  private isFileInSyncScope(filePath: string, repoDir: string): boolean {
    if (!filePath) return false
    let file = normalizeLocalPath(filePath)
    if (!nodePath.isAbsolute(file)) file = normalizeLocalPath(nodePath.join(repoDir, file))
    if (!isPathInside(repoDir, file)) return false

    const ignore = splitScopeEntries(this.getSettingText('ignorePaths')).map(e => resolveScopePath(e, repoDir))
    for (const abs of ignore) {
      if (isPathInside(abs, file)) return false
    }

    const include = splitScopeEntries(this.getSettingText('syncPaths')).map(e => resolveScopePath(e, repoDir))
    if (include.length === 0) return true
    return include.some(abs => isPathInside(abs, file))
  }

  // 生成 git pathspec：只包含同步范围内的路径，排除忽略目录（空数组表示范围内没有任何可同步内容）
  private async buildScopePathspecs(dir: string): Promise<string[]> {
    const include = splitScopeEntries(this.getSettingText('syncPaths')).map(e => resolveScopePath(e, dir))
    const ignore = splitScopeEntries(this.getSettingText('ignorePaths')).map(e => resolveScopePath(e, dir))

    const excludeSpecs: string[] = []
    for (const abs of ignore) {
      const same = toComparePath(abs) === toComparePath(dir)
      if (same || isPathInside(abs, dir)) return []
      if (!isPathInside(dir, abs)) continue
      const rel = nodePath.relative(dir, abs).replace(/\\/g, '/')
      if (!rel) return []
      const spec = `:(exclude,literal)${rel}`
      if (!excludeSpecs.includes(spec)) excludeSpecs.push(spec)
    }

    let includeSpecs: string[] = []
    if (include.length === 0) {
      includeSpecs = ['.']
    } else {
      for (const abs of include) {
        const same = toComparePath(abs) === toComparePath(dir)
        if (same || isPathInside(abs, dir)) {
          includeSpecs = ['.']
          break
        }
        if (!isPathInside(dir, abs)) continue
        const rel = nodePath.relative(dir, abs).replace(/\\/g, '/')
        if (!rel) {
          includeSpecs = ['.']
          break
        }
        // 目录/文件可能还不存在（或已被删除），此时若仓库跟踪了它，仍然需要保留该路径以提交删除
        let usable = isDir(abs) || isFile(abs)
        if (!usable) {
          const r = await runGit(['ls-files', '-z', '--', rel], dir)
          usable = r.code === 0 && !!r.out
        }
        if (usable && !includeSpecs.includes(rel)) includeSpecs.push(rel)
      }
      if (includeSpecs.length === 0) return []
    }

    return [...includeSpecs, ...excludeSpecs]
  }

  // ---- 状态栏 / 通知 -------------------------------------------------------

  private notify(message: string, type: 'info' | 'success' | 'warning' | 'error' = 'info', duration = 3000, force = false): void {
    if (!force && (type === 'info' || type === 'success' || type === 'warning')) {
      const show = this.settings.get('showNotice')
      if (show === false) return
    }
    try {
      new Notice(escapeHtml(message), { type, duration } as any)
    } catch {
      try { new Notice(escapeHtml(message), duration) } catch { /* ignore */ }
    }
  }

  private timestamp(): string {
    const d = new Date()
    const p = (n: number) => (n < 10 ? '0' + n : '' + n)
    return `${p(d.getHours())}:${p(d.getMinutes())}`
  }

  private updateStatus(state: 'idle' | 'syncing' | 'ok' | 'error' | 'unconfigured', detail = ''): void {
    if (!this.statusEl) return
    if (state === 'syncing') this.statusEl.textContent = 'Git: 同步中…'
    else if (state === 'ok') this.statusEl.textContent = `Git: 已同步 ${this.timestamp()}`
    else if (state === 'error') this.statusEl.textContent = 'Git: 同步失败'
    else if (state === 'unconfigured') this.statusEl.textContent = 'Git: 未配置仓库'
    else this.statusEl.textContent = 'Git: 就绪'
    try {
      ;(this.statusEl as any).title = detail || 'Git Auto Sync：点击立即同步'
    } catch { /* ignore */ }
  }

  private refreshIdleStatus(): void {
    this.updateStatus(this.isConfigured() ? 'idle' : 'unconfigured')
  }

  private reportError(err: unknown, fallbackPrefix: string, force: boolean): void {
    let msg = err instanceof Error ? err.message : String(err)
    if (!msg) msg = fallbackPrefix
    if (msg.startsWith(fallbackPrefix)) {
      // 已经是完整文案
    } else if (!/^(克隆|拉取|推送|提交|暂存|初始化|无法|未配置|未找到|目录|分支)/.test(msg)) {
      msg = `${fallbackPrefix}：${msg}`
    }
    this.updateStatus('error', msg)
    const now = Date.now()
    if (!force && msg === this.lastErrorMsg && now - this.lastErrorAt < 60000) {
      this.lastErrorAt = now
      return
    }
    this.lastErrorMsg = msg
    this.lastErrorAt = now
    this.notify(msg, 'error', 8000, true)
  }

  // ---- 串行队列 -----------------------------------------------------------

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  // ---- Git 基础操作 -------------------------------------------------------

  private async currentBranch(dir: string): Promise<string> {
    let r = await runGit(['symbolic-ref', '--short', 'HEAD'], dir)
    if (r.code === 0) {
      const b = r.out.trim()
      if (b) return b
    }
    r = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], dir)
    if (r.code === 0) {
      const b = r.out.trim()
      if (b && b !== 'HEAD') return b
    }
    return ''
  }

  private async ensureOrigin(dir: string, url: string): Promise<void> {
    let r = await runGit(['remote', 'get-url', 'origin'], dir)
    if (r.code !== 0) {
      r = await runGit(['remote', 'add', 'origin', url], dir)
      if (r.code !== 0) throw new GitSyncError(describeGitFailure('添加远程仓库 origin 失败', r))
      return
    }
    if (r.out.trim() !== url) {
      r = await runGit(['remote', 'set-url', 'origin', url], dir)
      if (r.code !== 0) throw new GitSyncError(describeGitFailure('更新远程仓库地址失败', r))
    }
  }

  private async requireOrigin(dir: string): Promise<void> {
    const r = await runGit(['remote', 'get-url', 'origin'], dir)
    if (r.code !== 0 || !r.out.trim()) {
      throw new GitSyncError('未配置远程仓库地址，且本地仓库没有 origin 远程。请在插件设置中填写“远程仓库地址”。')
    }
  }

  private async ensureBranch(dir: string, branch: string): Promise<void> {
    const cur = await this.currentBranch(dir)
    if (cur === branch) return
    const localExists = (await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], dir)).code === 0
    let r: RunResult | null = null
    if (localExists) {
      r = await runGit(['checkout', branch], dir)
    } else {
      const remoteExists = (await runGit(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], dir)).code === 0
      if (remoteExists) {
        r = await runGit(['checkout', '-b', branch, '--track', `origin/${branch}`], dir)
        if (r.code !== 0) r = await runGit(['checkout', branch], dir)
      } else {
        const hasHead = (await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], dir)).code === 0
        if (hasHead) {
          r = await runGit(['checkout', '-b', branch], dir)
        } else {
          r = await runGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], dir)
        }
      }
    }
    if (r && r.code !== 0) {
      throw new GitSyncError(describeGitFailure(`无法切换到分支 ${branch}（请先提交或清理冲突文件）`, r))
    }
  }

  private async restoreDeletedTrackedFiles(dir: string): Promise<void> {
    const r = await runGit(['ls-files', '-z', '--deleted'], dir)
    if (r.code !== 0 || !r.out) return
    const files = r.out.split('\0').filter(Boolean)
    for (let i = 0; i < files.length; i += 80) {
      const chunk = files.slice(i, i + 80)
      await runGit(['checkout', '--', ...chunk], dir)
    }
  }

  // ---- 仓库初始化与校验 ----------------------------------------------------

  private async initRepo(dir: string, url: string, branch: string): Promise<void> {
    validateBranch(branch)
    let r = await runGit(['init'], dir)
    if (r.code !== 0) throw new GitSyncError(describeGitFailure('初始化 Git 仓库失败', r))

    await runGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], dir)

    r = await runGit(['remote', 'add', 'origin', url], dir)
    if (r.code !== 0) {
      r = await runGit(['remote', 'set-url', 'origin', url], dir)
      if (r.code !== 0) throw new GitSyncError(describeGitFailure('关联远程仓库失败', r))
    }

    r = await runGit(
      ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
      dir,
      { timeoutMs: NET_TIMEOUT },
    )
    if (r.code === 0) {
      const c = await runGit(['checkout', '-B', branch, `origin/${branch}`], dir)
      if (c.code !== 0) {
        // 本地已有同名文件：退回 reset --mixed，保留本地文件，并把远端被“删除”的跟踪文件恢复回来
        await runGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], dir)
        const r2 = await runGit(['reset', '--mixed', `origin/${branch}`], dir)
        if (r2.code !== 0) throw new GitSyncError(describeGitFailure('初始化仓库失败', r2))
        await this.restoreDeletedTrackedFiles(dir)
        this.notify(
          '初始化：检测到本地与远端存在同名文件，已保留本地文件；差异将在下次保存推送时提交。',
          'warning',
          6000,
          true,
        )
      }
      return
    }
    if (isBranchNotFoundError(r)) {
      // 远程还没有这个分支（空仓库 / 新分支）：保留本地文件，之后的推送会创建分支
      return
    }
    throw new GitSyncError(describeGitFailure('拉取远程分支失败', r))
  }

  private async ensureRepo(): Promise<RepoContext> {
    const dir = this.getRepoDir()
    if (!dir) {
      throw new GitSyncError('未找到本地仓库目录：请在插件设置中填写“本地仓库目录”，或先打开一个 Typora 笔记文件夹')
    }
    const url = this.getRepoUrl()
    if (url.startsWith('-')) throw new GitSyncError('远程仓库地址不合法')
    const branchSetting = this.getBranchSetting()
    if (branchSetting) validateBranch(branchSetting)

    const gitMarker = nodePath.join(dir, '.git')
    const hasGit = isDir(gitMarker) || isFile(gitMarker)

    // 本地目录不存在：需要远程地址并自动克隆
    if (!isDir(dir)) {
      if (!url) throw new GitSyncError(`本地目录不存在：${dir}。请填写“远程仓库地址”以自动克隆，或检查“本地仓库目录”。`)
      const parent = nodePath.dirname(dir)
      ensureDir(parent)
      const cloneBranch = branchSetting || DEFAULT_BRANCH
      let r = await runGit(['clone', '--branch', cloneBranch, url, dir], parent, { timeoutMs: NET_TIMEOUT })
      if (r.code !== 0 && isBranchNotFoundError(r)) {
        // 远程没有这个分支：克隆默认分支，稍后由 ensureBranch 创建目标分支
        r = await runGit(['clone', url, dir], parent, { timeoutMs: NET_TIMEOUT })
      }
      if (r.code !== 0) throw new GitSyncError(describeGitFailure('克隆远程仓库失败', r))
    }

    if (!hasGit && !(isDir(gitMarker) || isFile(gitMarker))) {
      if (!url) throw new GitSyncError(`目录不是 Git 仓库：${dir}。请在插件设置中填写“远程仓库地址”。`)
      await this.initRepo(dir, url, branchSetting || DEFAULT_BRANCH)
    } else {
      if (url) await this.ensureOrigin(dir, url)
      else await this.requireOrigin(dir)
    }

    let branch = branchSetting
    if (!branch) branch = await this.currentBranch(dir)
    if (!branch) branch = DEFAULT_BRANCH
    validateBranch(branch)
    await this.ensureBranch(dir, branch)

    return { dir, branch }
  }

  // ---- 拉取 ---------------------------------------------------------------

  private async doPull(): Promise<{ changed: boolean; message: string; branch: string }> {
    const { dir, branch } = await this.ensureRepo()

    const hasHead = (await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], dir)).code === 0
    if (!hasHead) {
      // 本地还没有任何提交：尝试拉取远端分支内容
      const f = await runGit(
        ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
        dir,
        { timeoutMs: NET_TIMEOUT },
      )
      if (f.code === 0) {
        const c = await runGit(['checkout', '-B', branch, `origin/${branch}`], dir)
        if (c.code !== 0) {
          await runGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], dir)
          const r2 = await runGit(['reset', '--mixed', `origin/${branch}`], dir)
          if (r2.code !== 0) throw new GitSyncError(describeGitFailure('拉取失败', r2))
          await this.restoreDeletedTrackedFiles(dir)
          return { changed: true, message: `已拉取 origin/${branch} 的内容（本地同名文件已保留）`, branch }
        }
        return { changed: true, message: `已拉取 origin/${branch} 的内容`, branch }
      }
      if (isBranchNotFoundError(f)) {
        return { changed: false, message: '仓库尚无提交，跳过拉取', branch }
      }
      throw new GitSyncError(describeGitFailure('拉取远程仓库失败', f))
    }

    const r = await runGit(
      ['pull', '--rebase', '--autostash', 'origin', branch],
      dir,
      { timeoutMs: NET_TIMEOUT },
    )
    if (r.code !== 0) {
      if (isBranchNotFoundError(r)) {
        return { changed: false, message: `远程分支 ${branch} 尚不存在，跳过拉取`, branch }
      }
      await runGit(['rebase', '--abort'], dir)
      throw new GitSyncError(describeGitFailure('拉取失败（可能存在冲突）', r))
    }
    const text = `${r.out}\n${r.err}`
    const upToDate = /Already up[ -]to[ -]date/i.test(text) || /已经是最新/.test(text)
    return {
      changed: !upToDate,
      message: upToDate ? '已是最新' : `已拉取 origin/${branch} 的最新内容`,
      branch,
    }
  }

  // ---- 提交并推送 ----------------------------------------------------------

  private renderCommitMessage(filename: string | undefined, branch: string): string {
    const now = new Date()
    const p = (n: number) => (n < 10 ? '0' + n : '' + n)
    const date = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
    const time = `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`
    const file = filename ? nodePath.basename(filename, nodePath.extname(filename)) : ''
    const tpl = this.getSettingText('commitMessage').trim() || DEFAULT_COMMIT_MESSAGE
    const msg = tpl
      .replace(/\{date\}/g, date)
      .replace(/\{time\}/g, time)
      .replace(/\{datetime\}/g, `${date} ${time}`)
      .replace(/\{filename\}/g, file)
      .replace(/\{branch\}/g, branch)
      .replace(/[\r\n]+/g, ' ')
      .trim()
    return msg || `update: ${date} ${time}`
  }

  private async doPush(filename?: string): Promise<{ pushed: boolean; committed: boolean; message: string; branch: string }> {
    const { dir, branch } = await this.ensureRepo()

    // 0. 同步范围：只暂存/提交范围内的路径，忽略目录（例如 work）完全不参与
    const specs = await this.buildScopePathspecs(dir)
    if (specs.length === 0) {
      return { pushed: false, committed: false, message: '同步范围内没有需要推送的更改', branch }
    }

    // 1. 暂存范围内的更改（不影响范围外已暂存的内容）
    let r = await runGit(['add', '-A', '--', ...specs], dir)
    if (r.code !== 0) throw new GitSyncError(describeGitFailure('暂存更改失败', r))

    const diffCached = await runGit(['diff', '--cached', '--quiet', '--', ...specs], dir)
    const hasStaged = diffCached.code === 1

    // 2. 是否有尚未推送的本地提交
    const remoteRefExists = (await runGit(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], dir)).code === 0
    let ahead = 0
    if (remoteRefExists) {
      const ar = await runGit(['rev-list', '--count', `refs/remotes/origin/${branch}..HEAD`], dir)
      if (ar.code === 0) ahead = parseInt(ar.out.trim(), 10) || 0
    } else {
      const hasHead = (await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], dir)).code === 0
      ahead = hasHead ? 1 : 0
    }

    if (!hasStaged && ahead === 0) {
      return { pushed: false, committed: false, message: '没有需要推送的更改', branch }
    }

    // 3. 提交
    let committed = false
    if (hasStaged) {
      const msg = this.renderCommitMessage(filename, branch)
      r = await runGit(['commit', '-m', msg, '--', ...specs], dir)
      if (r.code === 0) {
        committed = true
      } else if (!/nothing to commit|no changes added to commit/i.test(`${r.err}\n${r.out}`)) {
        throw new GitSyncError(describeGitFailure('提交更改失败', r))
      }
    }

    if (!committed && ahead === 0) {
      return { pushed: false, committed: false, message: '没有需要推送的更改', branch }
    }

    // 4. 推送；若远端有新提交导致被拒绝，则先拉取（rebase）再重试一次
    const pushArgs = ['push', 'origin', `HEAD:refs/heads/${branch}`]
    r = await runGit(pushArgs, dir, { timeoutMs: NET_TIMEOUT })
    if (r.code !== 0 && isPushRejected(r)) {
      const pull = await runGit(
        ['pull', '--rebase', '--autostash', 'origin', branch],
        dir,
        { timeoutMs: NET_TIMEOUT },
      )
      if (pull.code === 0) {
        r = await runGit(pushArgs, dir, { timeoutMs: NET_TIMEOUT })
      } else {
        await runGit(['rebase', '--abort'], dir)
        throw new GitSyncError(describeGitFailure('推送被拒绝，拉取合并失败（可能存在冲突）', pull))
      }
    }

    if (r.code !== 0) {
      if (/Everything up-to-date/i.test(`${r.err}\n${r.out}`)) {
        return { pushed: false, committed, message: '远程已是最新，无需推送', branch }
      }
      throw new GitSyncError(describeGitFailure('推送到远程仓库失败', r))
    }

    return {
      pushed: true,
      committed,
      message: committed ? `已提交并推送到 origin/${branch}` : `已推送本地提交到 origin/${branch}`,
      branch,
    }
  }

  // ---- 启动 / 保存触发 -----------------------------------------------------

  private onFileWillSave(filePath: string): void {
    if (this.unloaded) return
    if (!this.settings.get('pushOnSave')) return
    if (!this.isConfigured()) return

    // 保存的文件不在同步范围内（例如 work 文件夹 / 仓库目录之外）：直接跳过，不触发同步
    if (filePath) {
      const dir = this.getRepoDir()
      if (!dir || !this.isFileInSyncScope(filePath, dir)) return
    }

    this.pendingFile = filePath || this.pendingFile
    const delay = clampInt(this.settings.get('pushDelay'), 200, 60000, DEFAULT_SETTINGS.pushDelay)
    if (this.pushTimer) clearTimeout(this.pushTimer)
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      const file = this.pendingFile
      this.pendingFile = undefined
      this.enqueue(() => this.autoPush(file))
    }, delay)
  }

  private runStartupPull(): void {
    if (this.unloaded) return
    if (!this.isConfigured()) return
    this.enqueue(async () => {
      if (this.unloaded) return
      this.syncing = true
      this.updateStatus('syncing')
      try {
        const res = await this.doPull()
        this.updateStatus('ok', res.message)
        if (res.changed || /已是最新|跳过拉取/.test(res.message)) {
          this.notify(`Git：${res.message}`, 'info', 2500)
        }
      } catch (e) {
        this.reportError(e, '启动时拉取失败', false)
      } finally {
        this.syncing = false
      }
    })
  }

  private async autoPush(filename?: string): Promise<void> {
    if (this.unloaded) return
    this.syncing = true
    this.updateStatus('syncing')
    try {
      const res = await this.doPush(filename)
      if (res.pushed) {
        this.lastErrorMsg = ''
        this.updateStatus('ok', res.message)
        this.notify(`Git：${res.message}`, 'success', 2200)
      } else {
        this.updateStatus('ok', res.message)
      }
    } catch (e) {
      this.reportError(e, '自动推送失败', false)
    } finally {
      this.syncing = false
    }
  }

  // ---- 手动命令 -----------------------------------------------------------

  runManualSync(): void {
    if (this.syncing) {
      this.notify('Git：正在同步中，请稍候…', 'info', 2000, true)
      return
    }
    this.enqueue(async () => {
      if (this.unloaded) return
      this.syncing = true
      this.updateStatus('syncing')
      try {
        const pull = await this.doPull()
        const push = await this.doPush()
        this.updateStatus('ok', `${pull.message}；${push.message}`)
        this.lastErrorMsg = ''
        const changed = pull.changed || push.pushed
        this.notify(
          `Git 同步完成：${pull.message}；${push.message}`,
          changed ? 'success' : 'info',
          3200,
          true,
        )
      } catch (e) {
        this.reportError(e, '同步失败', true)
      } finally {
        this.syncing = false
      }
    })
  }

  runManualPull(): void {
    this.enqueue(async () => {
      if (this.unloaded) return
      this.syncing = true
      this.updateStatus('syncing')
      try {
        const res = await this.doPull()
        this.updateStatus('ok', res.message)
        this.lastErrorMsg = ''
        this.notify(`Git：${res.message}`, res.changed ? 'success' : 'info', 2800, true)
      } catch (e) {
        this.reportError(e, '拉取失败', true)
      } finally {
        this.syncing = false
      }
    })
  }

  runManualPush(): void {
    this.enqueue(async () => {
      if (this.unloaded) return
      this.syncing = true
      this.updateStatus('syncing')
      try {
        const res = await this.doPush()
        this.updateStatus('ok', res.message)
        this.lastErrorMsg = ''
        this.notify(`Git：${res.message}`, res.pushed ? 'success' : 'info', 2800, true)
      } catch (e) {
        this.reportError(e, '推送失败', true)
      } finally {
        this.syncing = false
      }
    })
  }

  runInit(): void {
    this.enqueue(async () => {
      if (this.unloaded) return
      this.syncing = true
      this.updateStatus('syncing')
      try {
        const { dir, branch } = await this.ensureRepo()
        this.updateStatus('ok', `仓库已就绪：${dir}（分支 ${branch}）`)
        this.lastErrorMsg = ''
        this.notify(`Git 仓库已就绪：分支 ${branch}，目录 ${dir}`, 'success', 4000, true)
      } catch (e) {
        this.reportError(e, '初始化仓库失败', true)
      } finally {
        this.syncing = false
      }
    })
  }
}
