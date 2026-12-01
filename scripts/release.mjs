import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')

const rawArgs = process.argv.slice(2)
const withBundle = rawArgs.includes('--bundle')
const offline = rawArgs.includes('--offline')
const skipTypecheck = rawArgs.includes('--skip-typecheck')

function run(cmd, args, cwd = rootDir) {
  console.log(`\n> ${cmd} ${args.join(' ')}`)
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32'
  })
  if (res.error) {
    console.error(res.error)
    process.exit(1)
  }
  if ((res.status ?? 0) !== 0) {
    process.exit(res.status ?? 1)
  }
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'

if (!skipTypecheck) {
  run(npmCmd, ['run', 'typecheck'])
}

const tauriArgs = [path.join(rootDir, 'scripts', 'run-tauri.mjs'), 'build']
if (!withBundle) {
  tauriArgs.push('--no-bundle')
}
if (offline) {
  tauriArgs.push('--', '--offline')
}

run('node', tauriArgs)
run('node', [path.join(rootDir, 'scripts', 'collect-release.mjs')])
