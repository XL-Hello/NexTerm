import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')

const inputIcon = process.argv[2]
  ? path.resolve(rootDir, process.argv[2])
  : path.join(rootDir, 'assets', 'ICON.png')

if (!fs.existsSync(inputIcon)) {
  console.error(`[icon:update] Source icon not found: ${inputIcon}`)
  process.exit(1)
}

const tauriIconsDir = path.join(rootDir, 'src', 'tauri', 'icons')
const rendererIconPath = path.join(rootDir, 'src', 'renderer', 'src', 'assets', 'app-icon.png')

const res = spawnSync(
  'node',
  [path.join(rootDir, 'scripts', 'run-tauri.mjs'), 'icon', inputIcon, '-o', tauriIconsDir],
  { cwd: rootDir, stdio: 'inherit', shell: process.platform === 'win32' }
)

if ((res.status ?? 0) !== 0) {
  process.exit(res.status ?? 1)
}

// Keep only desktop icons referenced by tauri.conf.json
const keep = new Set([
  '32x32.png',
  '128x128.png',
  '128x128@2x.png',
  'icon.icns',
  'icon.ico',
  'icon.png'
])
for (const entry of fs.readdirSync(tauriIconsDir, { withFileTypes: true })) {
  if (!keep.has(entry.name)) {
    fs.rmSync(path.join(tauriIconsDir, entry.name), { recursive: true, force: true })
  }
}

// Sync 128x128 icon for renderer TopBar & About modal
fs.copyFileSync(path.join(tauriIconsDir, '128x128.png'), rendererIconPath)
console.log(`[icon:update] Updated desktop icons in ${tauriIconsDir}`)
console.log(`[icon:update] Synced UI icon to ${rendererIconPath}`)
