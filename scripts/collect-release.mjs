import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')
const cargoReleaseDir = path.join(rootDir, 'build', 'cargo', 'release')
const releaseDir = path.join(rootDir, 'release')

const args = new Set(process.argv.slice(2))
const shaOnly = args.has('--sha-only')

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
const tauriConf = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'src', 'tauri', 'tauri.conf.json'), 'utf8')
)

const productName = tauriConf.productName || 'NexTerm'
const version = pkg.version || tauriConf.version || '0.0.0'

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex').toUpperCase()
}

function formatBytes(bytes) {
  return `${bytes.toLocaleString('en-US')} bytes (${(bytes / (1024 * 1024)).toFixed(2)} MB)`
}

fs.mkdirSync(releaseDir, { recursive: true })

if (!shaOnly) {
  const copied = []
  function copyIfExists(srcPath, destName = path.basename(srcPath)) {
    if (!fs.existsSync(srcPath)) return
    const stat = fs.statSync(srcPath)
    if (!stat.isFile()) return
    const destPath = path.join(releaseDir, destName)
    fs.copyFileSync(srcPath, destPath)
    copied.push(destName)
  }

  // 1. Standalone portable executable
  if (process.platform === 'win32') {
    copyIfExists(
      path.join(cargoReleaseDir, 'nexterm.exe'),
      `${productName}-${version}-portable.exe`
    )
  } else {
    copyIfExists(
      path.join(cargoReleaseDir, 'nexterm'),
      `${productName}-${version}-portable`
    )
  }

  // 2. Installer bundles if present
  const bundleDir = path.join(cargoReleaseDir, 'bundle')
  const installerExts = new Set(['.msi', '.exe', '.dmg', '.appimage', '.deb', '.rpm'])
  function walkBundles(dir) {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walkBundles(full)
      } else if (entry.isFile() && installerExts.has(path.extname(entry.name).toLowerCase())) {
        copyIfExists(full, entry.name)
      }
    }
  }
  walkBundles(bundleDir)

  if (copied.length === 0) {
    console.warn(`[collect-release] No new release artifacts found under ${cargoReleaseDir}`)
  } else {
    console.log(`[collect-release] Collected ${copied.length} artifact(s) into ${releaseDir}`)
  }
}

// 3. Compute SHA-256 for all release artifacts and write release/SHA256SUMS.txt
const artifactFiles = fs
  .readdirSync(releaseDir, { withFileTypes: true })
  .filter((e) => e.isFile() && e.name !== 'SHA256SUMS.txt')
  .map((e) => e.name)
  .sort()

if (artifactFiles.length === 0) {
  console.warn(`[sha256] No files found in ${releaseDir}`)
  process.exit(0)
}

const sumLines = []
console.log('\n[sha256] Release artifacts:')
for (const name of artifactFiles) {
  const full = path.join(releaseDir, name)
  const size = fs.statSync(full).size
  const digest = sha256File(full)
  sumLines.push(`${digest}  ${name}`)
  console.log(`  - ${name}`)
  console.log(`    Size:   ${formatBytes(size)}`)
  console.log(`    SHA256: ${digest}`)
}

const sumsPath = path.join(releaseDir, 'SHA256SUMS.txt')
fs.writeFileSync(sumsPath, `${sumLines.join('\n')}\n`, 'utf8')
console.log(`\n[sha256] Wrote ${sumsPath}`)
