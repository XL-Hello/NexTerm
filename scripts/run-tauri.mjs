import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')
const tauriDir = path.join(rootDir, 'src', 'tauri')
const binName = process.platform === 'win32' ? 'tauri.cmd' : 'tauri'
const tauriBin = path.join(rootDir, 'node_modules', '.bin', binName)

const args = process.argv.slice(2)
const result = spawnSync(tauriBin, args, {
  cwd: tauriDir,
  stdio: 'inherit',
  shell: process.platform === 'win32'
})

if (result.error) {
  console.error(result.error)
  process.exit(1)
}
process.exit(result.status ?? 0)
