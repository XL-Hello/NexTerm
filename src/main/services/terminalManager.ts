import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import * as fs from 'fs'
import * as os from 'os'
import { spawn as spawnPty } from '@lydell/node-pty'
import type { Client as SshClient, ClientChannel } from 'ssh2'
import { extractCwdFromTerminalOutput, resolveTerminalSourceKind } from '@shared/terminalCwd'
import type { AdbDevice, CreateTerminalTabInput, TerminalSourceKind, TerminalTabInfo } from '@shared/types'
import { quoteAndroidPath, type AdbService } from './adbService'
import type { BuiltinEnvService } from './builtinEnvService'
import type { ConfigStore } from './configStore'
import type { SshSessionManager } from './sshSessionManager'

export interface PtyProcessLike {
  pid: number
  onData: (cb: (data: string) => void) => unknown
  onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => unknown
  write: (data: string) => void
  resize: (cols: number, rows: number) => void
  kill: (signal?: string) => void
}

export type PtySpawner = (
  file: string,
  args: string[],
  options: {
    name?: string
    cols: number
    rows: number
    cwd?: string
    env?: Record<string, string | undefined>
    useConpty?: boolean
  }
) => PtyProcessLike

const defaultPtySpawner: PtySpawner = (file, args, options) => spawnPty(file, args, options)

const WSL_FAST_FAIL_MS = 1200

interface ManagedTerminal {
  info: TerminalTabInfo
  stream?: ClientChannel
  pty?: PtyProcessLike
  cols: number
  rows: number
  closing: boolean
  hasUserInput: boolean
  reconnecting?: boolean
}

function escapeSingleQuotedPosix(input: string): string {
  return input.replace(/'/g, `'\\''`)
}

function checkRemoteDirExists(client: SshClient, remotePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    client.sftp((err, sftp) => {
      if (err || !sftp) {
        resolve(false)
        return
      }
      sftp.stat(remotePath, (statErr, stats) => {
        try {
          sftp.end()
        } catch {
          // Ignore
        }
        if (statErr || !stats) {
          resolve(false)
        } else {
          resolve(stats.isDirectory())
        }
      })
    })
  })
}

function getDefaultLocalArgs(envId: string): string[] {
  switch (envId) {
    case 'builtin:powershell':
    case 'builtin:pwsh':
      return ['-NoLogo']
    case 'builtin:cmd':
      return []
    case 'builtin:git-bash':
      return ['--login', '-i']
    default:
      return []
  }
}

function getFallbackLocalExecutable(envId: string): string {
  switch (envId) {
    case 'builtin:powershell':
      return 'powershell.exe'
    case 'builtin:pwsh':
      return 'pwsh.exe'
    case 'builtin:cmd':
      return 'cmd.exe'
    case 'builtin:git-bash':
      return 'bash.exe'
    default:
      throw new Error(`不支持的本地终端环境: ${envId}`)
  }
}

function getDefaultTabTitle(serverId: string, sourceKind: TerminalSourceKind): string {
  if (sourceKind === 'adb') return serverId.slice(4)
  if (sourceKind === 'wsl') {
    const distro = serverId.slice('builtin:wsl:'.length).trim()
    return distro || 'WSL'
  }
  if (sourceKind === 'local') {
    switch (serverId) {
      case 'builtin:powershell':
        return 'PowerShell'
      case 'builtin:pwsh':
        return 'PowerShell 7'
      case 'builtin:cmd':
        return 'CMD'
      case 'builtin:git-bash':
        return 'Git Bash'
      default:
        return '本机终端'
    }
  }
  return '终端'
}

export class TerminalManager extends EventEmitter {
  private readonly configStore: ConfigStore
  private readonly sshManager: SshSessionManager
  private readonly builtinEnvService?: BuiltinEnvService
  private readonly ptySpawner: PtySpawner
  private readonly tabs = new Map<string, ManagedTerminal>()

  constructor(
    configStore: ConfigStore,
    sshManager: SshSessionManager,
    builtinEnvService?: BuiltinEnvService,
    ptySpawner?: PtySpawner,
    private readonly adbService?: AdbService
  ) {
    super()
    this.configStore = configStore
    this.sshManager = sshManager
    this.builtinEnvService = builtinEnvService
    this.ptySpawner = ptySpawner ?? defaultPtySpawner
    adbService?.on('reset', () => this.interruptAdbTabs(() => false))
    adbService?.on('devices', (devices: AdbDevice[]) => {
      this.interruptAdbTabs((serial) => devices.some((device) => device.serial === serial && device.state === 'device'))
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

  private emitTabChanged(tab: ManagedTerminal): void {
    this.emit('tabChanged', { ...tab.info })
  }

  private emitData(tab: ManagedTerminal, data: string): void {
    this.emit('terminalData', {
      tabId: tab.info.id,
      serverId: tab.info.serverId,
      data
    })
  }

  private handleOutputChunk(tab: ManagedTerminal, text: string): void {
    const detected = extractCwdFromTerminalOutput(text)
    if (detected && detected !== tab.info.currentPath) {
      tab.info.currentPath = detected
      this.emitTabChanged(tab)
    }
    this.emitData(tab, text)
  }

  private killPty(pty: PtyProcessLike): void {
    const pid = pty.pid
    try {
      pty.kill()
    } catch {
      // Ignore kill errors on already exited PTYs
    }
    if (this.ptySpawner === defaultPtySpawner && process.platform === 'win32' && pid > 0) {
      try {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
          // Best-effort child process tree cleanup on Windows
        })
      } catch {
        // Ignore taskkill invocation failures
      }
    }
  }

  getTabs(serverId?: string): TerminalTabInfo[] {
    const filterId = serverId?.trim()
    const result: TerminalTabInfo[] = []
    for (const tab of this.tabs.values()) {
      if (!filterId || tab.info.serverId === filterId) {
        result.push({ ...tab.info })
      }
    }
    return result
  }

  private async resolveLocalExecutable(envId: string): Promise<string> {
    if (this.builtinEnvService) {
      try {
        const envs = await this.builtinEnvService.discover()
        const matched = envs.find((env) => env.id === envId && env.kind === 'local')
        if (matched?.executable) {
          return matched.executable
        }
      } catch {
        // Fall through to default executable mapping
      }
    }
    return getFallbackLocalExecutable(envId)
  }

  private async openLocalPtyForTab(tab: ManagedTerminal): Promise<void> {
    const executable = await this.resolveLocalExecutable(tab.info.serverId)
    const args = getDefaultLocalArgs(tab.info.serverId)
    const requestedPath = (tab.info.currentPath || tab.info.remotePath)?.trim()

    let effectiveCwd = os.homedir()
    let missingPath: string | null = null

    if (requestedPath && requestedPath !== '~') {
      let existsDir = false
      try {
        existsDir = fs.existsSync(requestedPath) && fs.statSync(requestedPath).isDirectory()
      } catch {
        existsDir = false
      }
      if (existsDir) {
        effectiveCwd = requestedPath
      } else {
        missingPath = requestedPath
      }
    }

    const pty = this.ptySpawner(executable, args, {
      name: 'xterm-256color',
      cols: tab.cols,
      rows: tab.rows,
      cwd: effectiveCwd,
      env: process.env
    })

    tab.pty = pty
    tab.hasUserInput = false
    tab.info.currentPath = effectiveCwd
    tab.info.status = 'running'
    this.emitTabChanged(tab)

    if (missingPath) {
      this.emitData(
        tab,
        `\r\n\x1b[33m[WARN] 预设路径 ${missingPath} 不存在，已回退至用户主目录\x1b[0m\r\n`
      )
    }

    pty.onData((data: string) => {
      if (tab.pty !== pty) return
      this.handleOutputChunk(tab, data)
    })

    pty.onExit(({ exitCode }) => {
      if (tab.pty !== pty) return
      tab.pty = undefined
      if (tab.closing) return
      tab.info.status = 'exited'
      this.emitTabChanged(tab)
      this.emitData(tab, `\r\n\x1b[90m[进程已退出，退出码 ${exitCode}]\x1b[0m\r\n`)
    })
  }

  private openWslPtyForTab(tab: ManagedTerminal): void {
    const distro = tab.info.serverId.slice('builtin:wsl:'.length).trim()
    if (!distro) {
      throw new Error('无效的 WSL 发行版标识')
    }

    const targetPath = (tab.info.currentPath || tab.info.remotePath)?.trim()
    const shouldUseCd = Boolean(targetPath && targetPath !== '~')

    const spawnWsl = (withCd: boolean): void => {
      const args = withCd && targetPath ? ['-d', distro, '--cd', targetPath] : ['-d', distro]
      const pty = this.ptySpawner('wsl.exe', args, {
        name: 'xterm-256color',
        cols: tab.cols,
        rows: tab.rows,
        cwd: os.homedir(),
        env: process.env
      })
      const spawnedAt = Date.now()

      tab.pty = pty
      tab.hasUserInput = false
      tab.info.currentPath = withCd && targetPath ? targetPath : '~'
      tab.info.status = 'running'
      this.emitTabChanged(tab)

      pty.onData((data: string) => {
        if (tab.pty !== pty) return
        this.handleOutputChunk(tab, data)
      })

      pty.onExit(({ exitCode }) => {
        if (tab.pty !== pty) return
        tab.pty = undefined
        if (tab.closing) return

        if (
          withCd &&
          targetPath &&
          exitCode !== 0 &&
          !tab.hasUserInput &&
          Date.now() - spawnedAt <= WSL_FAST_FAIL_MS
        ) {
          this.emitData(
            tab,
            `\r\n\x1b[33m[WARN] 预设路径 ${targetPath} 不存在，已回退至 ~\x1b[0m\r\n`
          )
          try {
            spawnWsl(false)
            return
          } catch {
            // Fall through to exited state if fallback spawn also fails
          }
        }

        tab.info.status = 'exited'
        this.emitTabChanged(tab)
        this.emitData(tab, `\r\n\x1b[90m[进程已退出，退出码 ${exitCode}]\x1b[0m\r\n`)
      })
    }

    if (shouldUseCd && targetPath) {
      try {
        spawnWsl(true)
      } catch {
        this.emitData(
          tab,
          `\r\n\x1b[33m[WARN] 预设路径 ${targetPath} 不存在，已回退至 ~\x1b[0m\r\n`
        )
        spawnWsl(false)
      }
    } else {
      spawnWsl(false)
    }
  }

  private async openAdbForTab(tab: ManagedTerminal): Promise<void> {
    if (!this.adbService) throw new Error('ADB is unavailable')
    const serial = tab.info.serverId.slice('adb:'.length)
    const lifetime = this.adbService.getLifetimeSignal()
    const executable = await this.adbService.requireDevice(serial, lifetime)
    const requestedPath = tab.info.currentPath || tab.info.remotePath
    let cwd = requestedPath && requestedPath !== '~' ? requestedPath : undefined
    if (cwd) {
      const quoted = quoteAndroidPath(cwd)
      try {
        await this.adbService.runOnDevice(serial, ['shell', `test -d ${quoted} && cd -- ${quoted}`], lifetime, 6000)
      } catch (error) {
        lifetime.throwIfAborted()
        this.emitData(tab, `\r\n[ADB: ${cwd}: ${String(error)}. Using the device default directory.]\r\n`)
        cwd = undefined
      }
    }
    if (tab.closing) throw new Error('The terminal tab was closed')
    await this.adbService.requireDevice(serial, lifetime)
    if (tab.closing) throw new Error('The terminal tab was closed')

    const args = ['-s', serial, 'shell', '-tt']
    if (cwd) {
      args.push(`cd -- ${quoteAndroidPath(cwd)} || cd /; exec /system/bin/sh -i`)
    }
    const pty = this.ptySpawner(executable, args, {
      name: 'xterm-256color', cols: tab.cols, rows: tab.rows,
      cwd: os.homedir(), env: process.env, useConpty: true
    })
    tab.pty = pty
    tab.info.sessionId = randomUUID()
    tab.info.currentPath = cwd
    tab.info.status = 'running'
    this.emitTabChanged(tab)

    pty.onData((data) => {
      if (tab.pty === pty) this.handleOutputChunk(tab, data)
    })
    pty.onExit(({ exitCode }) => {
      if (tab.pty !== pty || tab.closing) return
      tab.pty = undefined
      tab.info.status = exitCode === 0 ? 'exited' : 'interrupted'
      this.emitTabChanged(tab)
      this.emitData(tab, `\r\n[ADB shell exited with code ${exitCode}]\r\n`)
      if (exitCode === 0) {
        const sessionId = tab.info.sessionId
        void this.adbService?.requireDevice(serial, lifetime).catch(() => {
          if (tab.closing || tab.info.sessionId !== sessionId || tab.pty) return
          tab.info.status = 'interrupted'
          this.emitTabChanged(tab)
        })
      }
    })
  }

  private interruptAdbTabs(keep: (serial: string) => boolean): void {
    for (const tab of this.tabs.values()) {
      if (tab.info.sourceKind !== 'adb' || !tab.pty || keep(tab.info.serverId.slice(4))) continue
      const pty = tab.pty
      tab.pty = undefined
      this.killPty(pty)
      tab.info.status = 'interrupted'
      this.emitTabChanged(tab)
      this.emitData(tab, '\r\n[ADB device disconnected. Reconnect to reopen the shell.]\r\n')
    }
  }

  private async openShellForTab(tab: ManagedTerminal, client: SshClient): Promise<void> {
    const targetPath = (tab.info.currentPath || tab.info.remotePath)?.trim()
    const shouldCheckPath = Boolean(targetPath && targetPath !== '~')
    let pathExists = true

    if (shouldCheckPath && targetPath) {
      pathExists = await checkRemoteDirExists(client, targetPath)
    }

    await new Promise<void>((resolve, reject) => {
      client.shell(
        {
          term: 'xterm-256color',
          cols: tab.cols,
          rows: tab.rows
        },
        (err, stream) => {
          if (err) {
            reject(err)
            return
          }

          tab.stream = stream
          tab.info.sessionId = randomUUID()
          tab.info.status = 'running'
          if (shouldCheckPath && targetPath && pathExists) {
            tab.info.currentPath = targetPath
          }
          this.emitTabChanged(tab)

          stream.on('data', (chunk: Buffer) => {
            this.handleOutputChunk(tab, chunk.toString('utf8'))
          })

          stream.stderr?.on('data', (chunk: Buffer) => {
            this.handleOutputChunk(tab, chunk.toString('utf8'))
          })

          stream.on('close', () => {
            if (tab.stream !== stream) return
            tab.stream = undefined
            if (tab.closing) return
            if (this.sshManager.getStatus(tab.info.serverId).state === 'connected') {
              tab.info.status = 'exited'
              this.emitTabChanged(tab)
            }
          })

          if (shouldCheckPath && targetPath) {
            if (pathExists) {
              const escaped = escapeSingleQuotedPosix(targetPath)
              stream.write(`cd '${escaped}'\n`)
            } else {
              this.emitData(
                tab,
                `\r\n\x1b[33m[WARN] 预设路径 ${targetPath} 不存在，已停留在 ~\x1b[0m\r\n`
              )
            }
          }

          resolve()
        }
      )
    })
  }

  async createTab(input: CreateTerminalTabInput): Promise<TerminalTabInfo> {
    const sourceKind: TerminalSourceKind =
      input.sourceKind ?? resolveTerminalSourceKind(input.serverId)

    let client: SshClient | undefined
    if (sourceKind === 'ssh') {
      client = this.sshManager.getClient(input.serverId)
      if (!client || this.sshManager.getStatus(input.serverId).state !== 'connected') {
        throw new Error('服务器未连接，无法新建终端标签页')
      }
    }

    const preset = input.presetId ? this.configStore.getTerminalPreset(input.presetId) : undefined
    if (sourceKind === 'adb' && !input.serverId.startsWith('adb:')) throw new Error('Invalid ADB target')
    if (sourceKind === 'adb' && preset && preset.serverId !== input.serverId) throw new Error('Preset belongs to a different device')
    const remotePath = input.remotePath?.trim() || preset?.remotePath?.trim() || undefined
    const title =
      input.title?.trim() || preset?.name?.trim() || getDefaultTabTitle(input.serverId, sourceKind)

    const tab: ManagedTerminal = {
      info: {
        id: randomUUID(),
        serverId: input.serverId,
        sourceKind,
        title,
        presetId: preset?.id ?? input.presetId,
        remotePath,
        currentPath: remotePath && remotePath !== '~' ? remotePath : undefined,
        status: 'running',
        sessionId: randomUUID()
      },
      cols: input.cols && input.cols > 0 ? Math.floor(input.cols) : 100,
      rows: input.rows && input.rows > 0 ? Math.floor(input.rows) : 30,
      closing: false,
      hasUserInput: false
    }

    this.tabs.set(tab.info.id, tab)
    try {
      if (sourceKind === 'local') {
        await this.openLocalPtyForTab(tab)
      } else if (sourceKind === 'wsl') {
        this.openWslPtyForTab(tab)
      } else if (sourceKind === 'adb') {
        await this.openAdbForTab(tab)
      } else {
        await this.openShellForTab(tab, client!)
      }
      return { ...tab.info }
    } catch (err) {
      this.tabs.delete(tab.info.id)
      throw err
    }
  }

  async duplicateTab(tabId: string): Promise<TerminalTabInfo> {
    const orig = this.tabs.get(tabId)
    if (!orig) {
      throw new Error('未找到指定的终端标签页')
    }

    const inheritedPath = orig.info.currentPath || orig.info.remotePath
    const baseName = orig.info.title.replace(/\s+\(\d+\)$/, '').trim() || orig.info.title

    let count = 0
    for (const t of this.tabs.values()) {
      if (t.info.serverId !== orig.info.serverId) continue
      if (t.info.title === baseName || t.info.title.startsWith(`${baseName} (`)) {
        count += 1
      }
    }
    const title = `${baseName} (${count + 1})`

    return this.createTab({
      serverId: orig.info.serverId,
      sourceKind: orig.info.sourceKind,
      title,
      presetId: orig.info.presetId,
      remotePath: inheritedPath,
      cols: orig.cols,
      rows: orig.rows
    })
  }

  write(tabId: string, data: string, sessionId?: string): boolean {
    const tab = this.tabs.get(tabId)
    if (!tab || tab.info.status !== 'running' || (sessionId && tab.info.sessionId !== sessionId)) return false
    if (tab.pty) {
      tab.hasUserInput = true
      tab.pty.write(data)
      return true
    }
    if (tab.stream) {
      tab.stream.write(data)
      return true
    }
    return false
  }

  async writeCommand(tabId: string, data: string, sessionId: string): Promise<boolean> {
    const tab = this.tabs.get(tabId)
    if (tab?.info.sourceKind === 'adb') {
      if (!tab.pty || tab.info.sessionId !== sessionId) return false
      try {
        await this.adbService?.requireDevice(tab.info.serverId.slice(4))
      } catch {
        return false
      }
    }
    return this.write(tabId, data, sessionId)
  }

  resize(tabId: string, cols: number, rows: number): void {
    const tab = this.tabs.get(tabId)
    if (!tab) return
    const safeCols = Math.max(10, Math.floor(cols))
    const safeRows = Math.max(4, Math.floor(rows))
    tab.cols = safeCols
    tab.rows = safeRows
    if (tab.info.status !== 'running') return
    if (tab.pty) {
      try {
        tab.pty.resize(safeCols, safeRows)
      } catch {
        // Ignore resize errors on closing PTYs
      }
      return
    }
    if (tab.stream) {
      try {
        tab.stream.setWindow(safeRows, safeCols, 0, 0)
      } catch {
        // Ignore resize errors on closing streams
      }
    }
  }

  renameTab(tabId: string, title: string): TerminalTabInfo {
    const tab = this.tabs.get(tabId)
    if (!tab) {
      throw new Error('未找到指定的终端标签页')
    }
    const trimmed = title.trim()
    if (!trimmed) {
      throw new Error('标签页名称不能为空')
    }
    tab.info.title = trimmed
    this.emitTabChanged(tab)
    return { ...tab.info }
  }

  async reconnectTab(tabId: string): Promise<TerminalTabInfo> {
    const tab = this.tabs.get(tabId)
    if (!tab) {
      throw new Error('未找到指定的终端标签页')
    }

    if (tab.info.sourceKind === 'adb') {
      if (tab.reconnecting || tab.pty) throw new Error('ADB shell is already open or opening')
      tab.reconnecting = true
      try {
        await this.openAdbForTab(tab)
        return { ...tab.info }
      } finally {
        tab.reconnecting = false
      }
    }

    if (tab.info.sourceKind === 'local' || tab.info.sourceKind === 'wsl') {
      tab.info.sessionId = randomUUID()
      if (tab.pty) {
        const oldPty = tab.pty
        tab.pty = undefined
        this.killPty(oldPty)
      }
      if (tab.info.sourceKind === 'local') {
        await this.openLocalPtyForTab(tab)
      } else {
        this.openWslPtyForTab(tab)
      }
      return { ...tab.info }
    }

    const client = this.sshManager.getClient(tab.info.serverId)
    if (!client || this.sshManager.getStatus(tab.info.serverId).state !== 'connected') {
      throw new Error('服务器未连接，无法重新连接终端')
    }

    if (tab.stream) {
      const oldStream = tab.stream
      tab.stream = undefined
      try {
        oldStream.end()
      } catch {
        // Ignore
      }
    }

    await this.openShellForTab(tab, client)
    return { ...tab.info }
  }

  closeTab(tabId: string): void {
    const tab = this.tabs.get(tabId)
    if (!tab) return
    tab.closing = true
    if (tab.pty) {
      const oldPty = tab.pty
      tab.pty = undefined
      this.killPty(oldPty)
    }
    if (tab.stream) {
      try {
        tab.stream.end()
        tab.stream.close()
      } catch {
        // Ignore
      }
      tab.stream = undefined
    }
    this.tabs.delete(tabId)
    this.emit('tabClosed', { tabId, serverId: tab.info.serverId })
  }

  private handleServerInterrupted(serverId: string): void {
    for (const tab of this.tabs.values()) {
      if (tab.info.sourceKind !== 'ssh' || tab.info.serverId !== serverId) continue
      if (tab.stream) {
        const oldStream = tab.stream
        tab.stream = undefined
        try {
          oldStream.end()
        } catch {
          // Ignore
        }
      }
      tab.info.status = 'interrupted'
      this.emitTabChanged(tab)
      this.emitData(
        tab,
        '\r\n\x1b[31m[连接已断开，待服务器重连后可恢复/重开会话]\x1b[0m\r\n'
      )
    }
  }

  private handleServerConnected(serverId: string): void {
    const client = this.sshManager.getClient(serverId)
    if (!client) return
    for (const tab of this.tabs.values()) {
      if (tab.info.sourceKind !== 'ssh' || tab.info.serverId !== serverId) continue
      if (tab.info.status !== 'interrupted') continue
      void this.openShellForTab(tab, client).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err)
        this.emitData(tab, `\r\n\x1b[31m[终端自动重连失败: ${msg}]\x1b[0m\r\n`)
      })
    }
  }

  private handleServerDisconnected(serverId: string): void {
    for (const tab of this.tabs.values()) {
      if (tab.info.sourceKind !== 'ssh' || tab.info.serverId !== serverId) continue
      if (tab.stream) {
        const oldStream = tab.stream
        tab.stream = undefined
        try {
          oldStream.end()
        } catch {
          // Ignore
        }
      }
      tab.info.status = 'exited'
      this.emitTabChanged(tab)
    }
  }

  disposeAll(): void {
    for (const tab of this.tabs.values()) {
      tab.closing = true
      if (tab.pty) {
        const oldPty = tab.pty
        tab.pty = undefined
        this.killPty(oldPty)
      }
      if (tab.stream) {
        try {
          tab.stream.end()
        } catch {
          // Ignore
        }
        tab.stream = undefined
      }
    }
    this.tabs.clear()
  }
}
