import * as fs from 'fs'
import * as path from 'path'
import type { Client as SshClient, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'

interface ManifestFile {
  relativePosixPath: string
  size: number
}

export interface Manifest {
  isSingleFile: boolean
  dirs: string[] // relative posix paths
  files: ManifestFile[]
  totalBytes: number
}

export function createAbortError(message = 'SYNC_ABORTED'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.message === 'SYNC_ABORTED')
}

export function openSftp(client: SshClient): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) reject(err)
      else resolve(sftp)
    })
  })
}

export function sftpStat(sftp: SFTPWrapper, remotePath: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, stats) => {
      if (err) reject(err)
      else resolve(stats)
    })
  })
}

export function sftpReaddir(sftp: SFTPWrapper, remotePath: string): Promise<FileEntryWithStats[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(remotePath, (err, list) => {
      if (err) reject(err)
      else resolve(list)
    })
  })
}

function sftpMkdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

export function sftpUnlink(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(remotePath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

export function sftpRmdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(remotePath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

export async function ensureRemoteDir(sftp: SFTPWrapper, remoteDir: string): Promise<void> {
  const normalized = path.posix.normalize(remoteDir.replace(/\\/g, '/'))
  if (!normalized || normalized === '.' || normalized === '/') return

  try {
    const stat = await sftpStat(sftp, normalized)
    if (stat.isDirectory()) return
  } catch {
    // Does not exist yet; create parent first
  }

  const parent = path.posix.dirname(normalized)
  if (parent && parent !== normalized && parent !== '.') {
    await ensureRemoteDir(sftp, parent)
  }

  try {
    await sftpMkdir(sftp, normalized)
  } catch {
    // Ignore if created concurrently
    const stat = await sftpStat(sftp, normalized)
    if (!stat.isDirectory()) {
      throw new Error(`无法创建远端目录: ${normalized}`)
    }
  }
}

export async function clearRemoteDirContents(
  sftp: SFTPWrapper,
  remoteDir: string,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) throw createAbortError()
  let entries: FileEntryWithStats[]
  try {
    entries = await sftpReaddir(sftp, remoteDir)
  } catch {
    return
  }

  for (const entry of entries) {
    if (signal.aborted) throw createAbortError()
    if (entry.filename === '.' || entry.filename === '..') continue
    const fullPath = path.posix.join(remoteDir, entry.filename)
    if (entry.attrs.isDirectory()) {
      await clearRemoteDirContents(sftp, fullPath, signal)
      await sftpRmdir(sftp, fullPath)
    } else {
      await sftpUnlink(sftp, fullPath)
    }
  }
}

export async function clearLocalDirContents(localDir: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw createAbortError()
  if (!fs.existsSync(localDir)) return
  const entries = await fs.promises.readdir(localDir)
  for (const name of entries) {
    if (signal.aborted) throw createAbortError()
    const target = path.join(localDir, name)
    await fs.promises.rm(target, { recursive: true, force: true })
  }
}

export async function buildRemoteManifest(
  sftp: SFTPWrapper,
  remoteRoot: string,
  signal: AbortSignal
): Promise<Manifest> {
  if (signal.aborted) throw createAbortError()
  const rootStat = await sftpStat(sftp, remoteRoot)
  if (!rootStat.isDirectory()) {
    return {
      isSingleFile: true,
      dirs: [],
      files: [{ relativePosixPath: path.posix.basename(remoteRoot), size: rootStat.size }],
      totalBytes: rootStat.size
    }
  }

  const dirs: string[] = []
  const files: ManifestFile[] = []
  let totalBytes = 0

  const walk = async (currentRemote: string, relPrefix: string): Promise<void> => {
    if (signal.aborted) throw createAbortError()
    const entries = await sftpReaddir(sftp, currentRemote)
    for (const entry of entries) {
      if (signal.aborted) throw createAbortError()
      if (entry.filename === '.' || entry.filename === '..') continue
      const fullRemote = path.posix.join(currentRemote, entry.filename)
      const rel = relPrefix ? `${relPrefix}/${entry.filename}` : entry.filename
      if (entry.attrs.isDirectory()) {
        dirs.push(rel)
        await walk(fullRemote, rel)
      } else if (entry.attrs.isFile()) {
        files.push({ relativePosixPath: rel, size: entry.attrs.size })
        totalBytes += entry.attrs.size
      }
    }
  }

  await walk(remoteRoot, '')
  return { isSingleFile: false, dirs, files, totalBytes }
}

export async function buildLocalManifest(localRoot: string, signal: AbortSignal): Promise<Manifest> {
  if (signal.aborted) throw createAbortError()
  const rootStat = await fs.promises.stat(localRoot)
  if (!rootStat.isDirectory()) {
    return {
      isSingleFile: true,
      dirs: [],
      files: [{ relativePosixPath: path.basename(localRoot), size: rootStat.size }],
      totalBytes: rootStat.size
    }
  }

  const dirs: string[] = []
  const files: ManifestFile[] = []
  let totalBytes = 0

  const walk = async (currentLocal: string, relPrefix: string): Promise<void> => {
    if (signal.aborted) throw createAbortError()
    const entries = await fs.promises.readdir(currentLocal, { withFileTypes: true })
    for (const entry of entries) {
      if (signal.aborted) throw createAbortError()
      const fullLocal = path.join(currentLocal, entry.name)
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        dirs.push(rel)
        await walk(fullLocal, rel)
      } else if (entry.isFile()) {
        const st = await fs.promises.stat(fullLocal)
        files.push({ relativePosixPath: rel, size: st.size })
        totalBytes += st.size
      }
    }
  }

  await walk(localRoot, '')
  return { isSingleFile: false, dirs, files, totalBytes }
}

export function downloadFileStream(
  sftp: SFTPWrapper,
  remoteFile: string,
  localFile: string,
  signal: AbortSignal,
  onBytes: (delta: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError())
      return
    }
    const readStream = sftp.createReadStream(remoteFile)
    const writeStream = fs.createWriteStream(localFile)
    let settled = false

    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      readStream.destroy()
      writeStream.destroy()
      reject(err)
    }

    const onAbort = (): void => {
      fail(createAbortError())
    }

    signal.addEventListener('abort', onAbort, { once: true })
    readStream.on('data', (chunk: Buffer | string) => {
      onBytes(typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length)
    })
    readStream.on('error', (err: Error) => fail(err))
    writeStream.on('error', (err: Error) => fail(err))
    writeStream.on('finish', () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    })

    readStream.pipe(writeStream)
  })
}

export function uploadFileStream(
  sftp: SFTPWrapper,
  localFile: string,
  remoteFile: string,
  signal: AbortSignal,
  onBytes: (delta: number) => void
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError())
      return
    }
    const readStream = fs.createReadStream(localFile)
    const writeStream = sftp.createWriteStream(remoteFile)
    let settled = false

    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      readStream.destroy()
      writeStream.destroy()
      reject(err)
    }

    const onAbort = (): void => {
      fail(createAbortError())
    }

    signal.addEventListener('abort', onAbort, { once: true })
    readStream.on('data', (chunk: Buffer | string) => {
      onBytes(typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length)
    })
    readStream.on('error', (err: Error) => fail(err))
    writeStream.on('error', (err: Error) => fail(err))
    writeStream.on('close', () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    })

    readStream.pipe(writeStream)
  })
}
