import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'dist')
const manifestPath = path.join(distDir, 'manifest.json')

if (!fs.existsSync(manifestPath) || !fs.existsSync(path.join(distDir, 'main.js'))) {
  console.error('未找到 dist/main.js 或 dist/manifest.json，请先执行 npm run build')
  process.exit(1)
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

// 旧版本使用过的插件 id：安装新 id 时顺带禁用，避免重复加载
const LEGACY_IDS = ['git-autosync', 'garfy.git-autosync']

function candidates() {
  const list = []
  if (process.env.TYPORA_PLUGIN_DIR) list.push(process.env.TYPORA_PLUGIN_DIR)
  if (process.platform === 'win32') {
    if (process.env.APPDATA) list.push(path.join(process.env.APPDATA, 'Typora', 'plugins'))
  } else if (process.platform === 'darwin') {
    list.push(path.join(os.homedir(), 'Library', 'Application Support', 'Typora', 'plugins'))
  } else {
    list.push(path.join(os.homedir(), '.config', 'Typora', 'plugins'))
  }
  list.push(path.join(os.homedir(), '.typora', 'community-plugins'))
  return list
}

// 安装到所有已存在的插件数据目录（部分机器上同时存在新/旧两个目录）
const bases = [...new Set(candidates())].filter(p => fs.existsSync(p))
if (!bases.length) {
  console.error('未找到 typora-community-plugin 的安装目录。请先安装 typora-community-plugin，或设置环境变量 TYPORA_PLUGIN_DIR')
  process.exit(1)
}

for (const baseDir of bases) {
  const targetDir = path.join(baseDir, 'plugins', manifest.id)
  fs.mkdirSync(targetDir, { recursive: true })
  fs.copyFileSync(path.join(distDir, 'main.js'), path.join(targetDir, 'main.js'))
  fs.copyFileSync(manifestPath, path.join(targetDir, 'manifest.json'))
  console.log(`插件文件已复制到：${targetDir}`)

  // 启用插件，并禁用旧 id
  const settingsDir = path.join(baseDir, 'settings')
  fs.mkdirSync(settingsDir, { recursive: true })
  const enabledPath = path.join(settingsDir, 'plugins.json')
  let enabled = {}
  try {
    enabled = JSON.parse(fs.readFileSync(enabledPath, 'utf8'))
  } catch { /* 文件不存在或格式异常时重建 */ }
  for (const legacyId of LEGACY_IDS) {
    if (legacyId !== manifest.id && Object.prototype.hasOwnProperty.call(enabled, legacyId)) {
      delete enabled[legacyId]
      console.log(`已停用旧插件 id：${legacyId}`)
    }
  }
  enabled[manifest.id] = true
  fs.writeFileSync(enabledPath, JSON.stringify(enabled, null, 2) + '\n', 'utf8')
  console.log(`已在 ${enabledPath} 中启用 ${manifest.id}`)
}

console.log('请完全退出并重新打开 Typora 使插件生效，然后在「设置 → 插件」中找到 Git Auto Sync 进行配置。')
