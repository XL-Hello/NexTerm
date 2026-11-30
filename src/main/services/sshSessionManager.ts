import { EventEmitter } from 'events'
import * as fs from 'fs'
import { Client as SshClient, type ConnectConfig } from 'ssh2'
import type {
  AuthMethodUsed,
  ServerConnectAttemptError,
  ServerRuntimeStatus
} from '@shared/types'
import type { ConfigStore } from './configStore'

interface ManagedSession {
  status: ServerRuntimeStatus
  client?: SshClient
  intentionalDisconnect: boolean
  abortController?: AbortController
  attemptSeq: number
}

interface HostCandidate {
  host: string
  role: 'primary' | 'backup'
}

export type SshClientFactory = () => SshClient

function isAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const sshErr = err as { level?: string; message?: string }
  if (sshErr.level === 'client-authentication') return true
  const msg = (sshErr.message ?? '').toLowerCase()
  return (
    msg.includes('all configured authentication methods failed') ||
    msg.includes('authentication') ||
    msg.includes('permission denied')
  )
}

function formatErrorReason(err: unknown, timeoutSec: number): string {
  if (!err) return '未知连接错误'
  const e = err as { code?: string; message?: string; level?: string }
  const msg = e.message ?? String(err)
  if (msg === 'CONNECT_TIMEOUT' || e.code === 'ETIMEDOUT' || msg.includes('Timed out')) {
    return `连接超时 (${timeoutSec}s)`
  }
  if (e.code === 'ECONNREFUSED') {
    return '连接被拒绝 (ECONNREFUSED)'
  }
  if (e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH') {
    return `网络不可达 (${e.code})`
  }
  if (e.code === 'ENOTFOUND') {
    return '无法解析主机地址 (ENOTFOUND)'
  }
  if (isAuthError(err)) {
    return '认证失败（私钥/密码未通过）'
  }
  return msg
}

export class SshSessionManager extends EventEmitter {
  private readonly configStore: ConfigStore
  private readonly clientFactory: SshClientFactory
  private readonly sessions = new Map<string, ManagedSession>()

  constructor(configStore: ConfigStore, clientFactory?: SshClientFactory) {
    super()
    this.configStore = configStore
    this.clientFactory = clientFactory ?? (() => new SshClient())
  }

  private getOrCreateSession(serverId: string): ManagedSession {
    let session = this.sessions.get(serverId)
    if (!session) {
      session = {
        status: {
          serverId,
          state: 'disconnected',
          activeTaskCount: 0,
          suspendedTaskCount: 0
        },
        intentionalDisconnect: false,
        attemptSeq: 0
      }
      this.sessions.set(serverId, session)
    }
    return session
  }

  private emitStatus(session: ManagedSession): void {
    this.emit('statusChanged', { ...session.status })
  }

  getClient(serverId: string): SshClient | undefined {
    const session = this.sessions.get(serverId)
    if (!session || session.status.state !== 'connected') return undefined
    return session.client
  }

  getStatus(serverId: string): ServerRuntimeStatus {
    const session = this.sessions.get(serverId)
    if (!session) {
      return {
        serverId,
        state: 'disconnected',
        activeTaskCount: 0,
        suspendedTaskCount: 0
      }
    }
    return {
      ...session.status,
      errors: session.status.errors ? [...session.status.errors] : undefined
    }
  }

  getAllStatuses(): Record<string, ServerRuntimeStatus> {
    const result: Record<string, ServerRuntimeStatus> = {}
    const config = this.configStore.getConfig()
    for (const server of config.servers) {
      result[server.id] = this.getStatus(server.id)
    }
    for (const [serverId] of this.sessions) {
      if (!result[serverId]) {
        result[serverId] = this.getStatus(serverId)
      }
    }
    return result
  }

  updateTaskCounts(serverId: string, activeTaskCount: number, suspendedTaskCount: number): void {
    const session = this.getOrCreateSession(serverId)
    if (
      session.status.activeTaskCount === activeTaskCount &&
      session.status.suspendedTaskCount === suspendedTaskCount
    ) {
      return
    }
    session.status = {
      ...session.status,
      activeTaskCount,
      suspendedTaskCount
    }
    this.emitStatus(session)
  }

  private readPrivateKey(explicitPath?: string): Buffer | undefined {
    const keyPath = explicitPath?.trim() || this.configStore.detectDefaultPrivateKey() || undefined
    if (!keyPath) return undefined
    try {
      if (fs.existsSync(keyPath) && fs.statSync(keyPath).isFile()) {
        return fs.readFileSync(keyPath)
      }
    } catch {
      // Ignore unreadable key file and allow password fallback
    }
    return undefined
  }

  private attemptSingleAuth(
    config: ConnectConfig,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<SshClient> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('CONNECT_CANCELLED'))
        return
      }

      const client = this.clientFactory()
      let settled = false

      const cleanup = (): void => {
        clearTimeout(hardTimer)
        signal.removeEventListener('abort', onAbort)
        client.removeListener('ready', onReady)
        client.removeListener('error', onError)
        client.removeListener('close', onClose)
      }

      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        // Keep a no-op error listener so destroying an in-flight ssh2 Client
        // does not emit an unhandled 'error' event (e.g. "Connection lost before handshake")
        client.on('error', () => {})
        try {
          client.destroy()
        } catch {
          // Ignore destroy errors
        }
        reject(err)
      }

      const onAbort = (): void => {
        fail(new Error('CONNECT_CANCELLED'))
      }

      const onReady = (): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(client)
      }

      const onError = (err: Error): void => {
        fail(err)
      }

      const onClose = (): void => {
        fail(new Error('连接在握手完成前被远端关闭'))
      }

      const hardTimer = setTimeout(() => {
        fail(new Error('CONNECT_TIMEOUT'))
      }, timeoutMs + 250)

      signal.addEventListener('abort', onAbort, { once: true })
      client.once('ready', onReady)
      client.once('error', onError)
      client.once('close', onClose)

      try {
        client.connect({
          ...config,
          readyTimeout: timeoutMs
        })
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private async attemptHostWithFallback(params: {
    host: string
    port: number
    username: string
    timeoutMs: number
    privateKey?: Buffer
    password?: string
    signal: AbortSignal
  }): Promise<{ client: SshClient; authMethodUsed: AuthMethodUsed }> {
    const baseConfig: ConnectConfig = {
      host: params.host,
      port: params.port,
      username: params.username,
      keepaliveInterval: 15000,
      keepaliveCountMax: 2
    }

    if (!params.privateKey && !params.password) {
      throw new Error('未找到可用私钥且未提供密码')
    }

    if (params.privateKey) {
      try {
        const client = await this.attemptSingleAuth(
          { ...baseConfig, privateKey: params.privateKey },
          params.timeoutMs,
          params.signal
        )
        return { client, authMethodUsed: 'privateKey' }
      } catch (err) {
        if (params.signal.aborted) {
          throw err
        }
        // Only fall back to password on the same host if private key auth failed (not network timeout/unreachable)
        if (params.password && isAuthError(err)) {
          const client = await this.attemptSingleAuth(
            { ...baseConfig, password: params.password },
            params.timeoutMs,
            params.signal
          )
          return { client, authMethodUsed: 'password' }
        }
        throw err
      }
    }

    const client = await this.attemptSingleAuth(
      { ...baseConfig, password: params.password },
      params.timeoutMs,
      params.signal
    )
    return { client, authMethodUsed: 'password' }
  }

  private attachActiveClientListeners(serverId: string, session: ManagedSession, client: SshClient): void {
    const handleDrop = (): void => {
      if (session.client !== client) return
      session.client = undefined
      if (session.intentionalDisconnect) {
        return
      }
      session.status = {
        ...session.status,
        state: 'interrupted',
        connectingMessage: undefined
      }
      this.emit('interrupted', serverId)
      this.emitStatus(session)
    }

    client.on('close', handleDrop)
    client.on('end', handleDrop)
    client.on('error', () => {
      // 'close' usually follows; ensure drop is handled even if close doesn't fire
      handleDrop()
    })
  }

  async connect(serverId: string, oneTimePassword?: string): Promise<ServerRuntimeStatus> {
    const server = this.configStore.getServer(serverId)
    if (!server) {
      return {
        serverId,
        state: 'disconnected',
        errors: [{ host: '-', role: 'primary', reason: '未找到服务器配置' }],
        activeTaskCount: 0,
        suspendedTaskCount: 0
      }
    }

    const session = this.getOrCreateSession(serverId)

    // Cancel any existing in-flight connection attempt
    if (session.abortController) {
      session.abortController.abort()
      session.abortController = undefined
    }

    // Close existing live client cleanly without emitting interrupted
    if (session.client) {
      session.intentionalDisconnect = true
      const prevClient = session.client
      session.client = undefined
      try {
        prevClient.end()
      } catch {
        // Ignore close error
      }
    }

    const seq = ++session.attemptSeq
    const abortController = new AbortController()
    session.abortController = abortController
    session.intentionalDisconnect = false

    const timeoutSec = server.timeoutSec > 0 ? server.timeoutSec : 3
    const timeoutMs = timeoutSec * 1000
    const hosts: HostCandidate[] = [{ host: server.primaryHost.trim(), role: 'primary' }]
    if (server.backupHost?.trim()) {
      hosts.push({ host: server.backupHost.trim(), role: 'backup' })
    }

    const privateKey = this.readPrivateKey(server.privateKeyPath)
    const password =
      oneTimePassword !== undefined && oneTimePassword !== ''
        ? oneTimePassword
        : this.configStore.getServerPassword(serverId)

    const errors: ServerConnectAttemptError[] = []

    for (let i = 0; i < hosts.length; i++) {
      const candidate = hosts[i]
      if (abortController.signal.aborted || session.attemptSeq !== seq) {
        break
      }

      session.status = {
        ...session.status,
        state: 'connecting',
        connectingMessage:
          candidate.role === 'primary'
            ? `主地址连接中 (${timeoutSec}s)...`
            : `主地址失败，尝试备地址 (${timeoutSec}s)...`,
        errors: undefined
      }
      this.emitStatus(session)

      try {
        const { client, authMethodUsed } = await this.attemptHostWithFallback({
          host: candidate.host,
          port: server.port || 22,
          username: server.username,
          timeoutMs,
          privateKey,
          password,
          signal: abortController.signal
        })

        if (abortController.signal.aborted || session.attemptSeq !== seq) {
          try {
            client.end()
          } catch {
            // Ignore
          }
          break
        }

        session.abortController = undefined
        session.client = client
        session.intentionalDisconnect = false
        session.status = {
          ...session.status,
          state: 'connected',
          activeHost: candidate.host,
          activeHostRole: candidate.role,
          authMethodUsed,
          connectingMessage: undefined,
          errors: undefined
        }

        this.attachActiveClientListeners(serverId, session, client)
        this.configStore.updateServerLastConnected(serverId)
        this.emit('connected', serverId)
        this.emitStatus(session)
        return this.getStatus(serverId)
      } catch (err) {
        if (abortController.signal.aborted || session.attemptSeq !== seq) {
          break
        }
        errors.push({
          host: `${candidate.host}:${server.port || 22}`,
          role: candidate.role,
          reason: formatErrorReason(err, timeoutSec)
        })
      }
    }

    if (session.attemptSeq !== seq) {
      return this.getStatus(serverId)
    }

    session.abortController = undefined

    if (abortController.signal.aborted) {
      session.status = {
        ...session.status,
        state: session.status.suspendedTaskCount > 0 ? 'interrupted' : 'disconnected',
        connectingMessage: undefined
      }
      this.emitStatus(session)
      return this.getStatus(serverId)
    }

    session.status = {
      ...session.status,
      state: 'disconnected',
      activeHost: undefined,
      activeHostRole: undefined,
      authMethodUsed: undefined,
      connectingMessage: undefined,
      errors
    }
    this.emitStatus(session)
    return this.getStatus(serverId)
  }

  cancelConnect(serverId: string): void {
    const session = this.sessions.get(serverId)
    if (!session) return
    if (session.abortController) {
      session.abortController.abort()
      session.abortController = undefined
    }
    if (session.status.state === 'connecting') {
      session.status = {
        ...session.status,
        state: session.status.suspendedTaskCount > 0 ? 'interrupted' : 'disconnected',
        connectingMessage: undefined
      }
      this.emitStatus(session)
    }
  }

  disconnect(serverId: string): void {
    const session = this.sessions.get(serverId)
    if (!session) return

    session.attemptSeq++
    if (session.abortController) {
      session.abortController.abort()
      session.abortController = undefined
    }

    session.intentionalDisconnect = true
    const client = session.client
    session.client = undefined
    if (client) {
      try {
        client.end()
        client.destroy()
      } catch {
        // Ignore close error
      }
    }

    session.status = {
      serverId,
      state: 'disconnected',
      activeHost: undefined,
      activeHostRole: undefined,
      authMethodUsed: undefined,
      connectingMessage: undefined,
      errors: undefined,
      activeTaskCount: 0,
      suspendedTaskCount: 0
    }
    this.emit('disconnected', serverId)
    this.emitStatus(session)
  }

  disposeAll(): void {
    for (const serverId of Array.from(this.sessions.keys())) {
      this.disconnect(serverId)
    }
  }
}
