import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')

const nextVersion = (process.argv[2] || '').trim()
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(nextVersion)) {
  console.error('Usage: npm run version:set -- <x.y.z>  (e.g. npm run version:set -- 1.0.3)')
  process.exit(1)
}

function replaceInFile(relPath, replacer) {
  const full = path.join(rootDir, relPath)
  if (!fs.existsSync(full)) return false
  const before = fs.readFileSync(full, 'utf8')
  const after = replacer(before)
  if (after === before) return false
  fs.writeFileSync(full, after, 'utf8')
  console.log(`  updated ${relPath}`)
  return true
}

console.log(`[version:set] Syncing version to ${nextVersion}:`)

// 1. package.json
replaceInFile('package.json', (src) =>
  src.replace(/("version"\s*:\s*")[^"]+(")/, `$1${nextVersion}$2`)
)

// 2. src/tauri/tauri.conf.json
replaceInFile('src/tauri/tauri.conf.json', (src) =>
  src.replace(/("version"\s*:\s*")[^"]+(")/, `$1${nextVersion}$2`)
)

// 3. src/tauri/Cargo.toml
replaceInFile('src/tauri/Cargo.toml', (src) =>
  src.replace(/(\[package\][\s\S]*?\bversion\s*=\s*")[^"]+(")/, `$1${nextVersion}$2`)
)

// 4. src/tauri/Cargo.lock (keeps Cargo.lock in sync with Cargo.toml)
replaceInFile('src/tauri/Cargo.lock', (src) =>
  src.replace(/(name = "nexterm"\r?\nversion = ")[^"]+(")/, `$1${nextVersion}$2`)
)

// 5. README.md & README.zh-CN.md badges & portable exe example
for (const readme of ['README.md', 'README.zh-CN.md']) {
  replaceInFile(readme, (src) =>
    src
      .replace(/(badge\/version-v)[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(-)/g, `$1${nextVersion}$3`)
      .replace(/(NexTerm-)[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(-portable\.exe)/g, `$1${nextVersion}$3`)
  )
}

console.log('[version:set] Done.')
