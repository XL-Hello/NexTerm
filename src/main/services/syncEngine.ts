import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as path from 'path'
import type { SFTPWrapper } from 'ssh2'
import type {
  AdbStatus,
  LogEntry,
  LogLevel,
  SyncItem,
  SyncEndpoints,
  SyncProgress,
  SyncTaskRuntime
} from '@shared/types'
import {
  getSyncItemDisplayName,
  getSyncEndpoints,
  sameSyncDevice,
  pathsConflict,
  validateSyncItemSafety
} from '@shared/pathSafety'
import type { AdbService } from './adbService'
import { EndpointTransfer } from './endpointTransfer'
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
  activeEndpoints?: SyncEndpoints
  pendingTransfer?: Promise<void>
}

import {
  createAbortError,
  isAbortError,
  openSftp,
  sftpStat,
  ensureRemoteDir,
  clearRemoteDirContents,
  clearLocalDirContents,
  buildRemoteManifest,
  buildLocalManifest,
  downloadFileStream,
  uploadFileStream
} from './sftpTransfer'

export class SyncEngine extends EventEmitter {
  private readonly configStore: ConfigStore
  private readonly sshManager: SshSessionManager
  private readonly tasks = new Map<string, InternalTaskState>()
  private logs: LogEntry[] = []
  private readonly endpointTransfer: EndpointTransfer

  constructor(configStore: ConfigStore, sshManager: SshSessionManager, adbService?: AdbService) {
    super()
    this.configStore = configStore
    this.sshManager = sshManager
    this.endpointTransfer = new EndpointTransfer(configStore, sshManager, adbService)
    adbService?.on('reset', () => this.abortEndpointTransfers('adb', undefined, createAbortError('ADB was disabled or reconfigured')))
    adbService?.on('devices', (devices: AdbStatus['devices']) => {
      const online = new Set(devices.filter(({ state }) => state === 'device').map(({ serial }) => serial))
      for (const state of this.tasks.values()) {
        const endpoints = state.activeEndpoints
        if (!endpoints) continue
        const disconnected = [endpoints.source, endpoints.target].find((end) => end.kind === 'adb' && !online.has(end.deviceId))
        if (disconnected?.kind === 'adb') state.abortController?.abort(new Error('ADB device disconnected: ' + disconnected.deviceId))
      }
    })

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
    state.runtime.serverId = item.serverId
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

      const { target } = getSyncEndpoints(item)
      const otherTarget = getSyncEndpoints(other).target
      const sameHost = target.kind === 'ssh' && otherTarget.kind === 'ssh' &&
        this.sshManager.getStatus(target.deviceId).activeHost &&
        this.sshManager.getStatus(target.deviceId).activeHost === this.sshManager.getStatus(otherTarget.deviceId).activeHost &&
        this.configStore.getServer(target.deviceId)?.port === this.configStore.getServer(otherTarget.deviceId)?.port
      if ((sameSyncDevice(target, otherTarget) || sameHost) &&
        pathsConflict(target.path, otherTarget.path, target.kind === 'local')) {
        return `目标路径与活跃任务「${getSyncItemDisplayName(other)}」冲突，请等待其完成后再启动`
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
    if (!item.endpoints && (status.state !== 'connected' || !this.sshManager.getClient(item.serverId))) {
      return { error: '当前服务器未连接，无法执行同步任务' }
    }

    if (this.isItemLocked(itemId)) {
      return { error: '该同步项已在运行或处于持续同步状态' }
    }

    const safety = validateSyncItemSafety(item)
    if (!item.endpoints && safety.blocked) {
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
    if (item.endpoints) {
      state.pendingTransfer = this.runEndpointTransfer(item, state, item.endpoints)
    } else {
      void this.runTaskRound(item, state)
    }
    return { ok: true }
  }

  private abortEndpointTransfers(kind: 'ssh' | 'adb', deviceId: string | undefined, reason: Error): void {
    for (const state of this.tasks.values()) {
      const endpoints = state.activeEndpoints
      if (endpoints && [endpoints.source, endpoints.target].some((end) =>
        end.kind === kind && (!deviceId || end.deviceId === deviceId))) {
        state.abortController?.abort(reason)
      }
    }
  }

  private async runEndpointTransfer(item: SyncItem, state: InternalTaskState, endpoints: SyncEndpoints): Promise<void> {
    const controller = new AbortController()
    state.abortController = controller
    state.activeEndpoints = endpoints
    const taskName = getSyncItemDisplayName(item)
    const log = (level: LogLevel, message: string) => this.appendLog(item.serverId, taskName, level, message, item.id)
    try {
      const result = await this.endpointTransfer.execute(endpoints, controller.signal, (stage) => log('info', stage))
      state.runtime.lastResult = {
        status: 'success', finishedAt: Date.now(), filesTransferred: result.files, bytesTransferred: result.bytes
      }
      log('success', `拷贝完成（${result.files} 个文件）`)
    } catch (error) {
      const cancelled = isAbortError(controller.signal.reason)
      const message = error instanceof Error ? error.message : String(error)
      state.runtime.lastResult = { status: cancelled ? 'cancelled' : 'error', finishedAt: Date.now(), message }
      log(cancelled ? 'warn' : 'error', message)
    } finally {
      state.abortController = undefined
      state.activeEndpoints = undefined
      state.pendingTransfer = undefined
      state.runtime.phase = 'idle'
      this.emitRuntime(state)
    }
  }

  getPendingTransfers(): Promise<void>[] {
    return [...this.tasks.values()].flatMap((state) => state.pendingTransfer ? [state.pendingTransfer] : [])
  }

  cancelSingleSync(itemId: string): { ok: boolean; error?: string } {
    const state = this.tasks.get(itemId)
    if (!state || state.runtime.phase === 'idle') {
      return { ok: false, error: '该任务当前未在运行' }
    }

    if (state.activeEndpoints) {
      state.abortController?.abort(createAbortError('Transfer cancelled'))
      return { ok: true }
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
    if (item.endpoints) return { ok: false, error: 'This device pairing supports one-time copy only' }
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
    if (!state || state.runtime.phase === 'idle' || state.activeEndpoints) {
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
    this.abortEndpointTransfers('ssh', serverId, new Error('SSH connection was interrupted'))
    for (const [itemId, state] of this.tasks) {
      if (state.activeEndpoints || state.runtime.serverId !== serverId) continue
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
    this.abortEndpointTransfers('ssh', serverId, new Error('SSH device disconnected'))
    for (const [, state] of this.tasks) {
      if (state.activeEndpoints || state.runtime.serverId !== serverId) continue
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
        state.abortController.abort(createAbortError('Application is closing'))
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
