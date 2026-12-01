import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')

const cleanAll = process.argv.includes('--all')
const targets = [path.join(rootDir, 'build')]
if (cleanAll) {
  targets.push(path.join(rootDir, 'release'))
}

for (const dir of targets) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true })
    console.log(`[clean] Removed ${path.relative(rootDir, dir)}/`)
  } else {
    console.log(`[clean] Already clean: ${path.relative(rootDir, dir)}/`)
  }
}
