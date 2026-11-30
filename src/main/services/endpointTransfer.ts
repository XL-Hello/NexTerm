import { createReadStream, createWriteStream, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { SFTPWrapper } from 'ssh2'
import type { SyncEndpoint, SyncEndpoints } from '@shared/types'
import { sameSyncDevice } from '@shared/pathSafety'
import { quoteAndroidPath, type AdbService } from './adbService'
import type { ConfigStore } from './configStore'
import type { SshSessionManager } from './sshSessionManager'
import {
  buildLocalManifest, buildRemoteManifest, downloadFileStream, ensureRemoteDir, openSftp,
  uploadFileStream, type Manifest
} from './sftpTransfer'

type RemoteEndpoint = Exclude<SyncEndpoint, { kind: 'local' }>
type ReportStage = (stage: string) => void

function operationFailed(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function missing(error: unknown): boolean {
  const code = (error as { code?: string | number })?.code
  return code === 'ENOENT' || code === 2
}

async function canonicalPath(file: string, realpath: (file: string) => Promise<string>, paths: typeof path.posix): Promise<string> {
  try {
    return await realpath(file)
  } catch (error) {
    const parent = paths.dirname(file)
    if (!missing(error) || parent === file) throw error
    return paths.join(await canonicalPath(parent, realpath, paths), paths.basename(file))
  }
}

function remoteRealpath(sftp: SFTPWrapper, file: string): Promise<string> {
  return new Promise((resolve, reject) => sftp.realpath(file, (error, result) => error ? reject(error) : resolve(result)))
}

function validateRelative(name: string, forWindows: boolean): void {
  for (const segment of name.split('/')) {
    if (!segment || segment === '.' || segment === '..' ||
      (forWindows && (/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(segment) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment)))) {
      throw new Error('The target cannot represent the source file name: ' + name)
    }
  }
}

async function requireFreeSpace(directory: string, bytes: number): Promise<void> {
  const stat = await fs.statfs(directory, { bigint: true })
  if (stat.bavail * stat.bsize < BigInt(bytes)) throw new Error('Insufficient temporary storage')
}

async function assertLocalTarget(file: string, directory: boolean): Promise<void> {
  const stat = await fs.lstat(file).catch((error) => { if (!missing(error)) throw error })
  if (stat && !(directory ? stat.isDirectory() : stat.isFile())) throw new Error('Target type conflict: ' + file)
}

async function assertSshTarget(sftp: SFTPWrapper, file: string, directory: boolean): Promise<void> {
  await new Promise<void>((resolve, reject) => sftp.lstat(file, (error, stat) => {
    if (error) return missing(error) ? resolve() : reject(error)
    if (!(directory ? stat.isDirectory() : stat.isFile())) reject(new Error('Target type conflict: ' + file))
    else resolve()
  }))
}

export class EndpointTransfer {
  constructor(private readonly configStore: ConfigStore, private readonly sshManager: SshSessionManager, private readonly adb?: AdbService) {}

  private requireAdb(): AdbService {
    if (!this.adb) throw new Error('ADB is unavailable')
    return this.adb
  }

  private adbShell(endpoint: RemoteEndpoint, command: string, signal: AbortSignal): Promise<string> {
    return this.requireAdb().runOnDevice(endpoint.deviceId, ['shell', '-T', command], signal, 60000)
  }

  private async adbManifest(source: RemoteEndpoint, signal: AbortSignal): Promise<Manifest> {
    const quoted = quoteAndroidPath(source.path)
    const kind = (await this.adbShell(source, 'if [ -f ' + quoted + ' ]; then printf file; elif [ -d ' +
      quoted + ' ]; then printf directory; else exit 1; fi', signal)).trim()
    if (kind === 'file') {
      const size = Number((await this.adbShell(source, 'stat -c %s -- ' + quoted, signal)).trim())
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('Unexpected ADB file size')
      return { isSingleFile: true, dirs: [], files: [{ relativePosixPath: path.posix.basename(source.path), size }], totalBytes: size }
    }
    if (kind !== 'directory') throw new Error('Unexpected ADB source type')
    const listing = await this.adbShell(source, 'cd -- ' + quoted + " && find . -type d -print0 && printf '\\0' && " +
      "find . -type f -exec sh -c 'for file; do size=$(stat -c %s -- \"$file\") || exit; printf \"%s\\0%s\\0\" \"$file\" \"$size\"; done' sh {} +", signal)
    const fields = listing.split('\0')
    const divider = fields.indexOf('')
    if (divider < 1 || fields.at(-1) !== '' || (fields.length - divider - 2) % 2 !== 0) throw new Error('Unexpected ADB directory listing')
    const dirs = fields.slice(0, divider).filter((dir) => dir !== '.').map((dir) => dir.slice(2))
    const files: Manifest['files'] = []
    let totalBytes = 0
    for (let i = divider + 1; i < fields.length - 1; i += 2) {
      const size = Number(fields[i + 1])
      if (!fields[i].startsWith('./') || !/^\d+$/.test(fields[i + 1]) || !Number.isSafeInteger(size)) throw new Error('Unexpected ADB file entry')
      files.push({ relativePosixPath: fields[i].slice(2), size })
      totalBytes += size
    }
    return { isSingleFile: false, dirs, files, totalBytes }
  }

  private async open(endpoint: SyncEndpoint, signal: AbortSignal): Promise<SFTPWrapper | undefined> {
    if (endpoint.kind === 'local') return undefined
    if (endpoint.kind === 'adb') {
      await this.requireAdb().requireDevice(endpoint.deviceId, signal)
      return undefined
    }
    const client = this.sshManager.getClient(endpoint.deviceId)
    if (!client || this.sshManager.getStatus(endpoint.deviceId).state !== 'connected') {
      throw new Error('SSH device is offline: ' + endpoint.deviceId)
    }
    const sftp = await openSftp(client)
    if (signal.aborted) {
      sftp.end()
      signal.throwIfAborted()
    }
    return sftp
  }

  private async checkOverlap(endpoints: SyncEndpoints, manifest: Manifest, sourceSftp?: SFTPWrapper, targetSftp?: SFTPWrapper): Promise<void> {
    const { source, target } = endpoints
    const sameSshHost = source.kind === 'ssh' && target.kind === 'ssh' &&
      this.sshManager.getStatus(source.deviceId).activeHost === this.sshManager.getStatus(target.deviceId).activeHost &&
      this.configStore.getServer(source.deviceId)?.port === this.configStore.getServer(target.deviceId)?.port
    if (!sameSyncDevice(source, target) && !sameSshHost) return
    const paths = source.kind === 'local' ? path : path.posix
    const realpath = (sftp?: SFTPWrapper) => (file: string) => sftp ? remoteRealpath(sftp, file) : fs.realpath(file)
    const [from, to] = await Promise.all([
      realpath(sourceSftp)(source.path), canonicalPath(target.path, realpath(targetSftp), paths)
    ])
    let sameLocalFile = false
    if (source.kind === 'local' && manifest.isSingleFile) {
      const a = await fs.stat(from, { bigint: true })
      const b = await fs.stat(to, { bigint: true }).catch((error) => { if (!missing(error)) throw error })
      sameLocalFile = Boolean(b && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev)
    }
    const relative = paths.relative(from, to)
    if (sameLocalFile || !relative || (!manifest.isSingleFile && relative !== '..' && !relative.startsWith('..' + paths.sep) && !paths.isAbsolute(relative))) {
      throw new Error('Source and target overlap')
    }
  }

  private async ensureDirectory(target: SyncEndpoint, directory: string, signal: AbortSignal, sftp?: SFTPWrapper): Promise<void> {
    signal.throwIfAborted()
    if (target.kind === 'local') {
      await assertLocalTarget(directory, true)
      await fs.mkdir(directory, { recursive: true })
    } else if (target.kind === 'ssh' && sftp) {
      await assertSshTarget(sftp, directory, true)
      await ensureRemoteDir(sftp, directory)
    } else if (target.kind === 'adb') {
      const quoted = quoteAndroidPath(directory)
      await this.adbShell(target, 'test ! -L ' + quoted + ' && mkdir -p -- ' + quoted, signal)
    }
  }

  private async copyLeg(source: SyncEndpoint, target: SyncEndpoint, manifest: Manifest,
    signal: AbortSignal, sourceSftp?: SFTPWrapper, targetSftp?: SFTPWrapper): Promise<void> {
    const sourcePath = source.kind === 'local' ? path : path.posix
    const targetPath = target.kind === 'local' ? path : path.posix
    if (manifest.isSingleFile) {
      await this.ensureDirectory(target, targetPath.dirname(target.path), signal, targetSftp)
    } else {
      await this.ensureDirectory(target, target.path, signal, targetSftp)
      for (const directory of manifest.dirs) {
        await this.ensureDirectory(target, targetPath.join(target.path, directory), signal, targetSftp)
      }
    }
    for (const entry of manifest.files) {
      signal.throwIfAborted()
      const from = manifest.isSingleFile ? source.path : sourcePath.join(source.path, entry.relativePosixPath)
      const to = manifest.isSingleFile ? target.path : targetPath.join(target.path, entry.relativePosixPath)
      if (target.kind === 'local') await assertLocalTarget(to, false)
      if (targetSftp) await assertSshTarget(targetSftp, to, false)
      if (sourceSftp) {
        await downloadFileStream(sourceSftp, from, to, signal, () => {})
      } else if (targetSftp) {
        await uploadFileStream(targetSftp, from, to, signal, () => {})
      } else if (source.kind === 'adb') {
        await this.requireAdb().runOnDevice(source.deviceId, ['pull', from, to], signal)
      } else if (target.kind === 'adb') {
        const quoted = quoteAndroidPath(to)
        await this.adbShell(target, 'test ! -L ' + quoted + ' && { test ! -e ' + quoted + ' || test -f ' + quoted + '; }', signal)
        await this.requireAdb().runOnDevice(target.deviceId, ['push', from, to], signal)
      } else {
        await pipeline(createReadStream(from), createWriteStream(to), { signal })
      }
    }
    signal.throwIfAborted()
  }

  async execute(endpoints: SyncEndpoints, signal: AbortSignal, report: ReportStage): Promise<{ files: number; bytes: number }> {
    const { source, target } = endpoints
    if (source.kind === 'adb' && target.kind === 'adb') throw new Error('ADB-to-ADB transfer is unavailable in this build')
    let stage = 'Checking source'
    let targetStarted = false
    let scratch: string | undefined
    const sftpChannels: SFTPWrapper[] = []
    const closeChannels = () => {
      for (const channel of sftpChannels.splice(0)) {
        try { channel.end() } catch { /* The connection may already be closed. */ }
      }
    }
    signal.addEventListener('abort', closeChannels, { once: true })
    try {
      report(stage)
      const sourceSftp = await this.open(source, signal)
      if (sourceSftp) sftpChannels.push(sourceSftp)
      signal.throwIfAborted()
      const manifest = source.kind === 'local' ? await buildLocalManifest(source.path, signal)
        : sourceSftp ? await buildRemoteManifest(sourceSftp, source.path, signal)
        : await this.adbManifest(source as RemoteEndpoint, signal)

      stage = 'Checking target'
      report(stage)
      const targetSftp = await this.open(target, signal)
      if (targetSftp) sftpChannels.push(targetSftp)
      signal.throwIfAborted()
      await this.checkOverlap(endpoints, manifest, sourceSftp, targetSftp)
      const stagesLocally = source.kind !== 'local' && target.kind !== 'local'
      if (!manifest.isSingleFile) {
        for (const name of [...manifest.dirs, ...manifest.files.map((file) => file.relativePosixPath)]) {
          validateRelative(name, stagesLocally || target.kind === 'local')
        }
      }

      if (stagesLocally) {
        stage = 'Preparing local staging space'
        report(stage)
        scratch = await fs.mkdtemp(path.join(tmpdir(), 'nexterm-transfer-'))
        await requireFreeSpace(scratch, manifest.totalBytes)
        const staged: SyncEndpoint = { kind: 'local', path: path.join(scratch, 'payload') }
        stage = 'Copying source to local staging'
        report(stage)
        await this.copyLeg(source, staged, manifest, signal, sourceSftp)
        signal.throwIfAborted()
        if (target.kind === 'adb') await this.requireAdb().requireDevice(target.deviceId, signal)
        stage = 'Copying local staging to target'
        report(stage)
        targetStarted = true
        await this.copyLeg(staged, target, manifest, signal, undefined, targetSftp)
      } else {
        stage = 'Copying source to target'
        report(stage)
        targetStarted = true
        await this.copyLeg(source, target, manifest, signal, sourceSftp, targetSftp)
      }
      return { files: manifest.files.length, bytes: manifest.totalBytes }
    } catch (error) {
      const reason = signal.aborted ? signal.reason : error
      throw new Error(stage + ': ' + operationFailed(reason) + (targetStarted ? '. The target may contain partial files.' : ''))
    } finally {
      signal.removeEventListener('abort', closeChannels)
      closeChannels()
      if (scratch) {
        try {
          await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        } catch (error) {
          throw new Error(stage + ': Unable to remove local staging files: ' + operationFailed(error))
        }
      }
    }
  }
}
