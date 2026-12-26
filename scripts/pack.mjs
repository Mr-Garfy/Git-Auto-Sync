// 将 dist/ 打包为插件市场要求的 plugin.zip：
// 根目录直接包含 manifest.json、main.js（有 style.css 时一并打包），不套多余文件夹。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'dist')
const outFile = path.join(root, 'plugin.zip')

const required = ['manifest.json', 'main.js']
for (const name of required) {
  if (!fs.existsSync(path.join(distDir, name))) {
    console.error(`未找到 dist/${name}，请先执行 npm run build`)
    process.exit(1)
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'manifest.json'), 'utf8'))
if (!manifest.id || !manifest.version) {
  console.error('dist/manifest.json 缺少 id 或 version')
  process.exit(1)
}
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.[A-Za-z0-9][A-Za-z0-9._-]*$/.test(manifest.id)) {
  console.error(`manifest id 应为 <author>.<plugin-name> 形式，当前为：${manifest.id}`)
  process.exit(1)
}

const files = [...required]
if (fs.existsSync(path.join(distDir, 'style.css'))) files.push('style.css')

// ---- 最小 ZIP 写入实现（deflate 压缩，UTF-8 文件名） ----
const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  crcTable[n] = c >>> 0
}
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function dosDateTime(date) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f)
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f)
  return { time, day }
}

const localParts = []
const centralParts = []
let offset = 0

for (const name of files) {
  const fullPath = path.join(distDir, name)
  const data = fs.readFileSync(fullPath)
  const compressed = zlib.deflateRawSync(data, { level: 9 })
  const nameBuf = Buffer.from(name, 'utf8')
  const crc = crc32(data)
  const { time, day } = dosDateTime(fs.statSync(fullPath).mtime)

  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0) // local file header signature
  local.writeUInt16LE(20, 4) // version needed to extract
  local.writeUInt16LE(0x0800, 6) // general purpose flags: UTF-8 file name
  local.writeUInt16LE(8, 8) // compression method: deflate
  local.writeUInt16LE(time, 10)
  local.writeUInt16LE(day, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  local.writeUInt16LE(0, 28) // extra field length

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0) // central directory header signature
  central.writeUInt16LE(20, 4) // version made by
  central.writeUInt16LE(20, 6) // version needed
  central.writeUInt16LE(0x0800, 8) // flags
  central.writeUInt16LE(8, 10) // method
  central.writeUInt16LE(time, 12)
  central.writeUInt16LE(day, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(nameBuf.length, 28)
  central.writeUInt16LE(0, 30) // extra length
  central.writeUInt16LE(0, 32) // comment length
  central.writeUInt16LE(0, 34) // disk number start
  central.writeUInt16LE(0, 36) // internal attributes
  central.writeUInt32LE(0, 38) // external attributes
  central.writeUInt32LE(offset, 42) // relative offset of local header

  localParts.push(local, nameBuf, compressed)
  centralParts.push(central, nameBuf)
  offset += local.length + nameBuf.length + compressed.length
}

const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0)
const end = Buffer.alloc(22)
end.writeUInt32LE(0x06054b50, 0) // end of central directory signature
end.writeUInt16LE(0, 4) // number of this disk
end.writeUInt16LE(0, 6) // disk where central directory starts
end.writeUInt16LE(files.length, 8) // entries on this disk
end.writeUInt16LE(files.length, 10) // total entries
end.writeUInt32LE(centralSize, 12) // size of central directory
end.writeUInt32LE(offset, 16) // offset of central directory
end.writeUInt16LE(0, 20) // comment length

fs.writeFileSync(outFile, Buffer.concat([...localParts, ...centralParts, end]))
const size = fs.statSync(outFile).size
console.log(`已打包 plugin.zip（${manifest.id}@${manifest.version}，${files.join(' + ')}，${size} 字节）`)
