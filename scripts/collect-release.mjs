import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const rootDir = path.resolve(__dirname, '..')
const cargoReleaseDir = path.join(rootDir, 'build', 'cargo', 'release')
const releaseDir = path.join(rootDir, 'release')

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
const tauriConf = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'src', 'tauri', 'tauri.conf.json'), 'utf8')
)

const productName = tauriConf.productName || 'NexTerm'
const version = pkg.version || tauriConf.version || '0.0.0'

fs.mkdirSync(releaseDir, { recursive: true })

const copied = []

function copyIfExists(srcPath, destName = path.basename(srcPath)) {
  if (!fs.existsSync(srcPath)) return
  const stat = fs.statSync(srcPath)
  if (!stat.isFile()) return
  const destPath = path.join(releaseDir, destName)
  fs.copyFileSync(srcPath, destPath)
  copied.push({ file: destName, size: stat.size })
}

// 1. Copy standalone release executable using "<ProductName>-<Version>-portable.exe" convention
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

// 2. Copy installer bundles if present
const bundleDir = path.join(cargoReleaseDir, 'bundle')
const installerExts = new Set(['.msi', '.exe', '.dmg', '.appimage', '.deb', '.rpm'])

function walkBundles(dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkBundles(full)
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase()
      if (installerExts.has(ext)) {
        copyIfExists(full, entry.name)
      }
    }
  }
}

walkBundles(bundleDir)

if (copied.length === 0) {
  console.warn(`[collect-release] No release artifacts found under ${cargoReleaseDir}`)
} else {
  console.log(`[collect-release] Collected ${copied.length} artifact(s) into ${releaseDir}:`)
  for (const item of copied) {
    const mb = (item.size / (1024 * 1024)).toFixed(2)
    console.log(`  - ${item.file} (${mb} MB)`)
  }
}
