import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as path from 'path'
import type { Client as SshClient, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import type {
  LogEntry,
  LogLevel,
  SyncItem,
  SyncProgress,
  SyncTaskRuntime
} from '@shared/types'
import {
  getSyncItemDisplayName,
  pathsConflict,
  validateSyncItemSafety
} from '@shared/pathSafety'
import type { ConfigStore } from './configStore'
import type { SshSessionManager } from './sshSessionManager'

const MAX_LOGS = 1000
const PROGRESS_THROTTLE_MS = 120

interface InternalTaskState {
  runtime: SyncTaskRuntime
  abortController?: AbortController
  sftp?: SFTPWrapper
  timer?: NodeJS.Timeout
  suspending: boolean
  stopping: boolean
}

interface ManifestFile {
  relativePosixPath: string
  size: number
}

interface Manifest {
  isSingleFile: boolean
  dirs: string[] // relative posix paths
  files: ManifestFile[]
  totalBytes: number
}

function createAbortError(message = 'SYNC_ABORTED'): Error {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.message === 'SYNC_ABORTED')
}

function openSftp(client: SshClient): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) reject(err)
      else resolve(sftp)
    })
  })
}

function sftpStat(sftp: SFTPWrapper, remotePath: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, stats) => {
      if (err) reject(err)
      else resolve(stats)
    })
  })
}

function sftpReaddir(sftp: SFTPWrapper, remotePath: string): Promise<FileEntryWithStats[]> {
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

function sftpUnlink(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(remotePath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function sftpRmdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(remotePath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

async function ensureRemoteDir(sftp: SFTPWrapper, remoteDir: string): Promise<void> {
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

async function clearRemoteDirContents(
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

async function clearLocalDirContents(localDir: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw createAbortError()
  if (!fs.existsSync(localDir)) return
  const entries = await fs.promises.readdir(localDir)
  for (const name of entries) {
    if (signal.aborted) throw createAbortError()
    const target = path.join(localDir, name)
    await fs.promises.rm(target, { recursive: true, force: true })
  }
}

async function buildRemoteManifest(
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

async function buildLocalManifest(localRoot: string, signal: AbortSignal): Promise<Manifest> {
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

function downloadFileStream(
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

function uploadFileStream(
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

export class SyncEngine extends EventEmitter {
  private readonly configStore: ConfigStore
  private readonly sshManager: SshSessionManager
  private readonly tasks = new Map<string, InternalTaskState>()
  private logs: LogEntry[] = []

  constructor(configStore: ConfigStore, sshManager: SshSessionManager) {
    super()
    this.configStore = configStore
    this.sshManager = sshManager

    this.sshManager.on('interrupted', (serverId: string) => {
      this.handleServerInterrupted(serverId)
    })
    this.sshManager.on('connected', (serverId: string) => {
      this.handleServerConnected(serverId)
    })
    this.sshManager.on('disconnected', (serverId: string) => {
      this.handleServerDisconnected(serverId)
    })
  }

  private getOrCreateTaskState(item: SyncItem): InternalTaskState {
    let state = this.tasks.get(item.id)
    if (!state) {
      state = {
        runtime: {
          itemId: item.id,
          serverId: item.serverId,
          phase: 'idle',
          continuous: false
        },
        suspending: false,
        stopping: false
      }
      this.tasks.set(item.id, state)
    }
    return state
  }

  private emitRuntime(state: InternalTaskState): void {
    this.emit('runtimeChanged', {
      ...state.runtime,
      progress: state.runtime.progress ? { ...state.runtime.progress } : undefined,
      lastResult: state.runtime.lastResult ? { ...state.runtime.lastResult } : undefined
    })
    this.syncServerTaskCounts(state.runtime.serverId)
  }

  private syncServerTaskCounts(serverId: string): void {
    let activeCount = 0
    let suspendedCount = 0
    for (const state of this.tasks.values()) {
      if (state.runtime.serverId !== serverId) continue
      if (state.runtime.phase === 'running' || state.runtime.phase === 'polling-wait') {
        activeCount++
      } else if (state.runtime.phase === 'suspended') {
        suspendedCount++
      }
    }
    this.sshManager.updateTaskCounts(serverId, activeCount, suspendedCount)
  }

  appendLog(
    serverId: string,
    taskName: string,
    level: LogLevel,
    message: string,
    taskId?: string
  ): LogEntry {
    const entry: LogEntry = {
      id: randomUUID(),
      serverId,
      taskId,
      taskName,
      level,
      message,
      timestamp: Date.now()
    }
    this.logs.push(entry)
    if (this.logs.length > MAX_LOGS) {
      this.logs = this.logs.slice(this.logs.length - MAX_LOGS)
    }
    this.emit('logAppended', entry)
    return entry
  }

  getLogs(serverId?: string): LogEntry[] {
    if (!serverId) return [...this.logs]
    return this.logs.filter((entry) => entry.serverId === serverId)
  }

  clearLogs(serverId?: string): void {
    if (!serverId) {
      this.logs = []
    } else {
      this.logs = this.logs.filter((entry) => entry.serverId !== serverId)
    }
  }

  isItemLocked(itemId: string): boolean {
    const state = this.tasks.get(itemId)
    return Boolean(state && state.runtime.phase !== 'idle')
  }

  getRuntimes(): Record<string, SyncTaskRuntime> {
    const result: Record<string, SyncTaskRuntime> = {}
    for (const [itemId, state] of this.tasks) {
      result[itemId] = {
        ...state.runtime,
        progress: state.runtime.progress ? { ...state.runtime.progress } : undefined,
        lastResult: state.runtime.lastResult ? { ...state.runtime.lastResult } : undefined
      }
    }
    return result
  }

  private checkPathConflict(item: SyncItem): string | null {
    for (const [otherId, state] of this.tasks) {
      if (otherId === item.id) continue
      if (state.runtime.phase === 'idle') continue

      const other = this.configStore.getSyncItem(otherId)
      if (!other) continue

      if (item.direction === 'remote-to-local' && other.direction === 'remote-to-local') {
        if (pathsConflict(item.localPath, other.localPath, true)) {
          return `目标路径与活跃任务「${getSyncItemDisplayName(other)}」存在本地路径冲突（相同或父子包含），请等待其完成后再启动`
        }
      } else if (
        item.direction === 'local-to-remote' &&
        other.direction === 'local-to-remote' &&
        item.serverId === other.serverId
      ) {
        if (pathsConflict(item.remotePath, other.remotePath, false)) {
          return `目标路径与活跃任务「${getSyncItemDisplayName(other)}」存在远端路径冲突（相同或父子包含），请等待其完成后再启动`
        }
      }
    }
    return null
  }

  private validateCanStart(itemId: string): { item: SyncItem } | { error: string } {
    const item = this.configStore.getSyncItem(itemId)
    if (!item) {
      return { error: '未找到指定的同步项' }
    }

    const status = this.sshManager.getStatus(item.serverId)
    if (status.state !== 'connected' || !this.sshManager.getClient(item.serverId)) {
      return { error: '当前服务器未连接，无法执行同步任务' }
    }

    if (this.isItemLocked(itemId)) {
      return { error: '该同步项已在运行或处于持续同步状态' }
    }

    const safety = validateSyncItemSafety(item)
    if (safety.blocked) {
      return { error: safety.reason ?? '目标路径未通过安全校验' }
    }

    const conflict = this.checkPathConflict(item)
    if (conflict) {
      return { error: conflict }
    }

    return { item }
  }

  startSingleSync(itemId: string): { ok: boolean; error?: string } {
    const check = this.validateCanStart(itemId)
    if ('error' in check) {
      return { ok: false, error: check.error }
    }

    const { item } = check
    const state = this.getOrCreateTaskState(item)
    state.suspending = false
    state.stopping = false
    state.runtime = {
      ...state.runtime,
      phase: 'running',
      continuous: false,
      nextRunAt: undefined
    }
    this.emitRuntime(state)
    void this.runTaskRound(item, state)
    return { ok: true }
  }

  cancelSingleSync(itemId: string): { ok: boolean; error?: string } {
    const state = this.tasks.get(itemId)
    if (!state || state.runtime.phase === 'idle') {
      return { ok: false, error: '该任务当前未在运行' }
    }

    state.stopping = true
    state.suspending = false
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    if (state.abortController) {
      state.abortController.abort()
    }
    if (state.sftp) {
      try {
        state.sftp.end()
      } catch {
        // Ignore
      }
      state.sftp = undefined
    }

    const item = this.configStore.getSyncItem(itemId)
    const taskName = item ? getSyncItemDisplayName(item) : itemId
    this.appendLog(state.runtime.serverId, taskName, 'warn', '已取消本次同步任务', itemId)

    state.runtime = {
      ...state.runtime,
      phase: 'idle',
      continuous: false,
      nextRunAt: undefined,
      progress: undefined,
      lastResult: {
        status: 'cancelled',
        finishedAt: Date.now(),
        message: '已取消'
      }
    }
    this.emitRuntime(state)
    return { ok: true }
  }

  startContinuousSync(itemId: string): { ok: boolean; error?: string } {
    const check = this.validateCanStart(itemId)
    if ('error' in check) {
      return { ok: false, error: check.error }
    }

    const { item } = check
    const state = this.getOrCreateTaskState(item)
    state.suspending = false
    state.stopping = false
    state.runtime = {
      ...state.runtime,
      phase: 'running',
      continuous: true,
      nextRunAt: undefined
    }
    this.appendLog(
      item.serverId,
      getSyncItemDisplayName(item),
      'info',
      `启动持续同步（间隔 ${item.intervalSec}s），开始执行首轮传输`,
      item.id
    )
    this.emitRuntime(state)
    void this.runTaskRound(item, state)
    return { ok: true }
  }

  stopContinuousSync(itemId: string): { ok: boolean; error?: string } {
    const state = this.tasks.get(itemId)
    if (!state || state.runtime.phase === 'idle') {
      return { ok: false, error: '该任务当前未处于持续同步状态' }
    }

    state.stopping = true
    state.suspending = false
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    if (state.abortController) {
      state.abortController.abort()
    }
    if (state.sftp) {
      try {
        state.sftp.end()
      } catch {
        // Ignore
      }
      state.sftp = undefined
    }

    const item = this.configStore.getSyncItem(itemId)
    const taskName = item ? getSyncItemDisplayName(item) : itemId
    this.appendLog(state.runtime.serverId, taskName, 'info', '已停止持续同步', itemId)

    state.runtime = {
      ...state.runtime,
      phase: 'idle',
      continuous: false,
      nextRunAt: undefined,
      progress: undefined,
      lastResult: {
        status: 'cancelled',
        finishedAt: Date.now(),
        message: '已停止持续同步'
      }
    }
    this.emitRuntime(state)
    return { ok: true }
  }

  private scheduleNextPoll(item: SyncItem, state: InternalTaskState): void {
    if (!state.runtime.continuous || state.stopping || state.suspending) return
    const delayMs = Math.max(1, item.intervalSec) * 1000
    const nextRunAt = Date.now() + delayMs

    state.runtime = {
      ...state.runtime,
      phase: 'polling-wait',
      nextRunAt,
      progress: undefined
    }
    this.emitRuntime(state)

    state.timer = setTimeout(() => {
      state.timer = undefined
      if (!state.runtime.continuous || state.stopping || state.suspending) return
      const latestItem = this.configStore.getSyncItem(item.id)
      if (!latestItem) {
        state.runtime = {
          ...state.runtime,
          phase: 'idle',
          continuous: false,
          nextRunAt: undefined
        }
        this.emitRuntime(state)
        return
      }
      state.runtime = {
        ...state.runtime,
        phase: 'running',
        nextRunAt: undefined
      }
      this.emitRuntime(state)
      void this.runTaskRound(latestItem, state)
    }, delayMs)
  }

  private async runTaskRound(item: SyncItem, state: InternalTaskState): Promise<void> {
    const taskName = getSyncItemDisplayName(item)
    const client = this.sshManager.getClient(item.serverId)
    if (!client) {
      if (state.suspending) return
      this.appendLog(item.serverId, taskName, 'error', 'SSH 会话不可用，同步失败', item.id)
      state.runtime = {
        ...state.runtime,
        phase: 'idle',
        continuous: false,
        nextRunAt: undefined,
        progress: undefined,
        lastResult: {
          status: 'error',
          finishedAt: Date.now(),
          message: 'SSH 会话不可用'
        }
      }
      this.emitRuntime(state)
      return
    }

    const safety = validateSyncItemSafety(item)
    if (safety.blocked) {
      const reason = safety.reason ?? '高危路径拦截'
      this.appendLog(item.serverId, taskName, 'error', reason, item.id)
      state.runtime = {
        ...state.runtime,
        phase: 'idle',
        continuous: false,
        nextRunAt: undefined,
        progress: undefined,
        lastResult: {
          status: 'error',
          finishedAt: Date.now(),
          message: reason
        }
      }
      this.emitRuntime(state)
      return
    }

    const abortController = new AbortController()
    state.abortController = abortController
    let sftp: SFTPWrapper | undefined

    const directionLabel = item.direction === 'remote-to-local' ? '远端 → 本地' : '本地 → 远端'
    const modeLabel = item.mode === 'mirror' ? '完全同步' : '单纯拷贝'
    this.appendLog(
      item.serverId,
      taskName,
      'info',
      `开始同步 [${directionLabel} · ${modeLabel}]`,
      item.id
    )

    let filesDone = 0
    let filesTotal = 0
    let bytesDone = 0
    let bytesTotal = 0
    let lastProgressEmit = 0

    const reportProgress = (currentFile?: string, force = false): void => {
      if (abortController.signal.aborted || state.suspending || state.stopping) return
      const now = Date.now()
      if (!force && now - lastProgressEmit < PROGRESS_THROTTLE_MS) return
      lastProgressEmit = now

      const percent =
        bytesTotal > 0
          ? Math.min(100, Math.round((bytesDone / bytesTotal) * 100))
          : filesTotal > 0
            ? Math.min(100, Math.round((filesDone / filesTotal) * 100))
            : 100

      const progress: SyncProgress = {
        currentFile,
        filesDone,
        filesTotal,
        bytesDone,
        bytesTotal,
        percent
      }
      state.runtime = {
        ...state.runtime,
        progress
      }
      this.emitRuntime(state)
    }

    try {
      sftp = await openSftp(client)
      state.sftp = sftp

      if (item.direction === 'remote-to-local') {
        const manifest = await buildRemoteManifest(sftp, item.remotePath, abortController.signal)
        filesTotal = manifest.files.length
        bytesTotal = manifest.totalBytes
        reportProgress(undefined, true)

        if (manifest.isSingleFile) {
          const singleFile = manifest.files[0]
          let targetLocalFile = item.localPath
          const localExists = fs.existsSync(item.localPath)
          if (localExists && fs.statSync(item.localPath).isDirectory()) {
            if (item.mode === 'mirror') {
              await clearLocalDirContents(item.localPath, abortController.signal)
            }
            targetLocalFile = path.join(item.localPath, singleFile.relativePosixPath)
          } else {
            await fs.promises.mkdir(path.dirname(targetLocalFile), { recursive: true })
          }

          reportProgress(singleFile.relativePosixPath, true)
          await downloadFileStream(
            sftp,
            item.remotePath,
            targetLocalFile,
            abortController.signal,
            (delta) => {
              bytesDone += delta
              reportProgress(singleFile.relativePosixPath)
            }
          )
          filesDone = 1
          reportProgress(singleFile.relativePosixPath, true)
        } else {
          await fs.promises.mkdir(item.localPath, { recursive: true })
          if (item.mode === 'mirror') {
            this.appendLog(item.serverId, taskName, 'warn', `清空本地目标目录: ${item.localPath}`, item.id)
            await clearLocalDirContents(item.localPath, abortController.signal)
          }

          for (const relDir of manifest.dirs) {
            if (abortController.signal.aborted) throw createAbortError()
            const targetDir = path.join(item.localPath, ...relDir.split('/'))
            await fs.promises.mkdir(targetDir, { recursive: true })
          }

          for (const file of manifest.files) {
            if (abortController.signal.aborted) throw createAbortError()
            const remoteFile = path.posix.join(item.remotePath, file.relativePosixPath)
            const localFile = path.join(item.localPath, ...file.relativePosixPath.split('/'))
            await fs.promises.mkdir(path.dirname(localFile), { recursive: true })
            reportProgress(file.relativePosixPath, true)

            await downloadFileStream(
              sftp,
              remoteFile,
              localFile,
              abortController.signal,
              (delta) => {
                bytesDone += delta
                reportProgress(file.relativePosixPath)
              }
            )
            filesDone++
            reportProgress(file.relativePosixPath, true)
          }
        }
      } else {
        // local-to-remote
        const manifest = await buildLocalManifest(item.localPath, abortController.signal)
        filesTotal = manifest.files.length
        bytesTotal = manifest.totalBytes
        reportProgress(undefined, true)

        if (manifest.isSingleFile) {
          const singleFile = manifest.files[0]
          let targetRemoteFile = item.remotePath.replace(/\\/g, '/')
          let remoteIsDir = false
          try {
            const st = await sftpStat(sftp, targetRemoteFile)
            remoteIsDir = st.isDirectory()
          } catch {
            remoteIsDir = false
          }

          if (remoteIsDir) {
            if (item.mode === 'mirror') {
              await clearRemoteDirContents(sftp, targetRemoteFile, abortController.signal)
            }
            targetRemoteFile = path.posix.join(targetRemoteFile, singleFile.relativePosixPath)
          } else {
            await ensureRemoteDir(sftp, path.posix.dirname(targetRemoteFile))
          }

          reportProgress(singleFile.relativePosixPath, true)
          await uploadFileStream(
            sftp,
            item.localPath,
            targetRemoteFile,
            abortController.signal,
            (delta) => {
              bytesDone += delta
              reportProgress(singleFile.relativePosixPath)
            }
          )
          filesDone = 1
          reportProgress(singleFile.relativePosixPath, true)
        } else {
          const remoteRoot = item.remotePath.replace(/\\/g, '/')
          await ensureRemoteDir(sftp, remoteRoot)
          if (item.mode === 'mirror') {
            this.appendLog(item.serverId, taskName, 'warn', `清空远端目标目录: ${remoteRoot}`, item.id)
            await clearRemoteDirContents(sftp, remoteRoot, abortController.signal)
          }

          for (const relDir of manifest.dirs) {
            if (abortController.signal.aborted) throw createAbortError()
            await ensureRemoteDir(sftp, path.posix.join(remoteRoot, relDir))
          }

          for (const file of manifest.files) {
            if (abortController.signal.aborted) throw createAbortError()
            const localFile = path.join(item.localPath, ...file.relativePosixPath.split('/'))
            const remoteFile = path.posix.join(remoteRoot, file.relativePosixPath)
            await ensureRemoteDir(sftp, path.posix.dirname(remoteFile))
            reportProgress(file.relativePosixPath, true)

            await uploadFileStream(
              sftp,
              localFile,
              remoteFile,
              abortController.signal,
              (delta) => {
                bytesDone += delta
                reportProgress(file.relativePosixPath)
              }
            )
            filesDone++
            reportProgress(file.relativePosixPath, true)
          }
        }
      }

      if (state.suspending || state.stopping) return

      this.appendLog(
        item.serverId,
        taskName,
        'success',
        `同步完成：共传输 ${filesDone} 个文件 (${bytesDone} B)`,
        item.id
      )

      state.runtime = {
        ...state.runtime,
        progress: undefined,
        lastResult: {
          status: 'success',
          finishedAt: Date.now(),
          filesTransferred: filesDone,
          bytesTransferred: bytesDone
        }
      }

      if (state.runtime.continuous) {
        this.scheduleNextPoll(item, state)
      } else {
        state.runtime = {
          ...state.runtime,
          phase: 'idle',
          nextRunAt: undefined
        }
        this.emitRuntime(state)
      }
    } catch (err) {
      if (state.suspending || state.stopping) {
        return
      }
      if (isAbortError(err)) {
        return
      }

      const reason = err instanceof Error ? err.message : String(err)
      this.appendLog(item.serverId, taskName, 'error', `同步失败: ${reason}`, item.id)

      state.runtime = {
        ...state.runtime,
        progress: undefined,
        lastResult: {
          status: 'error',
          finishedAt: Date.now(),
          message: reason
        }
      }

      if (state.runtime.continuous) {
        // Keep continuous loop alive across transient errors if connection is still up
        if (this.sshManager.getStatus(item.serverId).state === 'connected') {
          this.scheduleNextPoll(item, state)
        }
      } else {
        state.runtime = {
          ...state.runtime,
          phase: 'idle',
          nextRunAt: undefined
        }
        this.emitRuntime(state)
      }
    } finally {
      if (state.abortController === abortController) {
        state.abortController = undefined
      }
      if (sftp) {
        if (state.sftp === sftp) {
          state.sftp = undefined
        }
        try {
          sftp.end()
        } catch {
          // Ignore
        }
      }
    }
  }

  private handleServerInterrupted(serverId: string): void {
    for (const [itemId, state] of this.tasks) {
      if (state.runtime.serverId !== serverId) continue
      if (state.runtime.phase !== 'running' && state.runtime.phase !== 'polling-wait') continue

      state.suspending = true
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
      if (state.abortController) {
        state.abortController.abort()
      }
      if (state.sftp) {
        try {
          state.sftp.end()
        } catch {
          // Ignore
        }
        state.sftp = undefined
      }

      const item = this.configStore.getSyncItem(itemId)
      const taskName = item ? getSyncItemDisplayName(item) : itemId
      this.appendLog(
        serverId,
        taskName,
        'warn',
        '服务器连接意外断开，任务已挂起，等待重连后自动恢复',
        itemId
      )

      state.runtime = {
        ...state.runtime,
        phase: 'suspended',
        nextRunAt: undefined,
        progress: undefined
      }
      this.emitRuntime(state)
    }
  }

  private handleServerConnected(serverId: string): void {
    for (const [itemId, state] of this.tasks) {
      if (state.runtime.serverId !== serverId) continue
      if (state.runtime.phase !== 'suspended') continue

      const item = this.configStore.getSyncItem(itemId)
      if (!item) {
        state.runtime = {
          ...state.runtime,
          phase: 'idle',
          continuous: false,
          nextRunAt: undefined
        }
        this.emitRuntime(state)
        continue
      }

      state.suspending = false
      state.stopping = false
      this.appendLog(
        serverId,
        getSyncItemDisplayName(item),
        'info',
        '服务器重连成功，自动恢复挂起的同步任务',
        itemId
      )

      state.runtime = {
        ...state.runtime,
        phase: 'running',
        nextRunAt: undefined
      }
      this.emitRuntime(state)
      void this.runTaskRound(item, state)
    }
  }

  private handleServerDisconnected(serverId: string): void {
    for (const [, state] of this.tasks) {
      if (state.runtime.serverId !== serverId) continue
      if (state.runtime.phase === 'idle') continue

      state.stopping = true
      state.suspending = false
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
      if (state.abortController) {
        state.abortController.abort()
      }
      if (state.sftp) {
        try {
          state.sftp.end()
        } catch {
          // Ignore
        }
        state.sftp = undefined
      }

      state.runtime = {
        ...state.runtime,
        phase: 'idle',
        continuous: false,
        nextRunAt: undefined,
        progress: undefined
      }
      this.emitRuntime(state)
    }
  }

  disposeAll(): void {
    for (const state of this.tasks.values()) {
      state.stopping = true
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
      if (state.abortController) {
        state.abortController.abort()
      }
      if (state.sftp) {
        try {
          state.sftp.end()
        } catch {
          // Ignore
        }
        state.sftp = undefined
      }
    }
  }
}
