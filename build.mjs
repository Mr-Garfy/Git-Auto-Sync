import * as esbuild from 'esbuild'
import typoraPlugin from '@typora-community-plugin/esbuild-plugin-typora'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.join(root, 'dist')

fs.rmSync(outDir, { recursive: true, force: true })
fs.mkdirSync(outDir, { recursive: true })

await esbuild.build({
  absWorkingDir: root,
  entryPoints: ['src/main.ts'],
  outfile: 'dist/main.js',
  bundle: true,
  format: 'esm',
  target: 'esnext',
  platform: 'browser',
  minify: false,
  sourcemap: false,
  plugins: [typoraPlugin()],
  logLevel: 'info',
})

fs.copyFileSync(path.join(root, 'src/manifest.json'), path.join(outDir, 'manifest.json'))
console.log('Built -> dist/main.js, dist/manifest.json')
