import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigStore } from '../src/main/services/configStore'
import { SshSessionManager } from '../src/main/services/sshSessionManager'
import { generateRsaKeyPair, MockSshServer } from './helpers/mockSshServer'

function waitForEvent<T = unknown>(
  emitter: SshSessionManager,
  event: string,
  predicate: (payload: T) => boolean,
  timeoutMs = 5000
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(event, listener)
      reject(new Error(`Timed out waiting for event "${event}"`))
    }, timeoutMs)
    const listener = (payload: T) => {
      if (predicate(payload)) {
        clearTimeout(timer)
        emitter.off(event, listener)
        resolve(payload)
      }
    }
    emitter.on(event, listener)
  })
}

describe('SshSessionManager (multi-server, failover, auth fallback, drop & reconnect)', () => {
  let tmpDir: string
  let configStore: ConfigStore
  let sshManager: SshSessionManager
  const serversToStop: MockSshServer[] = []
  const rawServersToStop: Array<{ server: net.Server; sockets: Set<net.Socket> }> = []

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-test-failover-'))
    configStore = new ConfigStore(path.join(tmpDir, 'config'))
    sshManager = new SshSessionManager(configStore)
  })

  afterEach(async () => {
    sshManager.disposeAll()
    for (const s of serversToStop.splice(0)) {
      await s.stop()
    }
    for (const raw of rawServersToStop.splice(0)) {
      for (const sock of raw.sockets) {
        try {
          sock.destroy()
        } catch {
          // Ignore
        }
      }
      await new Promise<void>((resolve) => raw.server.close(() => resolve()))
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('keeps multiple servers online in parallel and isolates disconnect', async () => {
    const mock1 = new MockSshServer({
      host: '127.0.0.1',
      username: 'dev1',
      password: 'pw1',
      rootDir: path.join(tmpDir, 'remote1')
    })
    const mock2 = new MockSshServer({
      host: '127.0.0.1',
      username: 'dev2',
      password: 'pw2',
      rootDir: path.join(tmpDir, 'remote2')
    })
    serversToStop.push(mock1, mock2)
    const port1 = await mock1.start()
    const port2 = await mock2.start()

    const s1 = configStore.saveServer({
      name: 'Server 1',
      primaryHost: '127.0.0.1',
      port: port1,
      timeoutSec: 3,
      username: 'dev1',
      rememberPassword: true,
      password: 'pw1'
    })
    const s2 = configStore.saveServer({
      name: 'Server 2',
      primaryHost: '127.0.0.1',
      port: port2,
      timeoutSec: 3,
      username: 'dev2',
      rememberPassword: true,
      password: 'pw2'
    })

    const [st1, st2] = await Promise.all([
      sshManager.connect(s1.id),
      sshManager.connect(s2.id)
    ])

    expect(st1.state).toBe('connected')
    expect(st2.state).toBe('connected')
    expect(sshManager.getClient(s1.id)).toBeDefined()
    expect(sshManager.getClient(s2.id)).toBeDefined()

    sshManager.disconnect(s1.id)
    expect(sshManager.getStatus(s1.id).state).toBe('disconnected')
    expect(sshManager.getStatus(s2.id).state).toBe('connected')
    expect(sshManager.getClient(s2.id)).toBeDefined()
  })

  it('fails over from hanging primaryHost (timeout) to working backupHost', async () => {
    const mockBackup = new MockSshServer({
      host: '127.0.0.1',
      username: 'ops',
      password: 'secret',
      rootDir: path.join(tmpDir, 'remote-backup')
    })
    serversToStop.push(mockBackup)
    const sharedPort = await mockBackup.start()

    // Blackhole TCP server on 127.0.0.2 on the same port: accepts TCP, never sends SSH banner
    const blackholeSockets = new Set<net.Socket>()
    const blackhole = net.createServer((socket) => {
      blackholeSockets.add(socket)
      socket.on('close', () => blackholeSockets.delete(socket))
      socket.on('error', () => {
        // Ignore reset on timeout
      })
    })
    rawServersToStop.push({ server: blackhole, sockets: blackholeSockets })
    await new Promise<void>((resolve, reject) => {
      blackhole.once('error', reject)
      blackhole.listen(sharedPort, '127.0.0.2', () => resolve())
    })

    const profile = configStore.saveServer({
      name: 'Failover Server',
      primaryHost: '127.0.0.2',
      backupHost: '127.0.0.1',
      port: sharedPort,
      timeoutSec: 1,
      username: 'ops',
      rememberPassword: true,
      password: 'secret'
    })

    const status = await sshManager.connect(profile.id)
    expect(status.state).toBe('connected')
    expect(status.activeHost).toBe('127.0.0.1')
    expect(status.activeHostRole).toBe('backup')
    expect(status.authMethodUsed).toBe('password')
  })

  it('reports both primary and backup failure reasons when both hosts fail', async () => {
    // Grab an unused ephemeral port by binding then closing immediately
    const probe = net.createServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()))
    const closedPort = (probe.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => probe.close(() => resolve()))

    const profile = configStore.saveServer({
      name: 'Unreachable Dual',
      primaryHost: '127.0.0.1',
      backupHost: '127.0.0.2',
      port: closedPort,
      timeoutSec: 1,
      username: 'ops',
      rememberPassword: true,
      password: 'secret'
    })

    const status = await sshManager.connect(profile.id)
    expect(status.state).toBe('disconnected')
    expect(status.errors).toHaveLength(2)
    expect(status.errors?.[0].role).toBe('primary')
    expect(status.errors?.[0].reason).toBeTruthy()
    expect(status.errors?.[1].role).toBe('backup')
    expect(status.errors?.[1].reason).toBeTruthy()
  })

  it('supports privateKey auth and falls back to password when privateKey is rejected', async () => {
    const goodKey = generateRsaKeyPair()
    const badKey = generateRsaKeyPair()

    const goodKeyPath = path.join(tmpDir, 'id_good')
    const badKeyPath = path.join(tmpDir, 'id_bad')
    fs.writeFileSync(goodKeyPath, goodKey.privateKeyPem, 'utf8')
    fs.writeFileSync(badKeyPath, badKey.privateKeyPem, 'utf8')

    const mock = new MockSshServer({
      host: '127.0.0.1',
      username: 'keyuser',
      password: 'fallback-password',
      authorizedPublicKey: goodKey.publicKeyOpenSsh,
      rootDir: path.join(tmpDir, 'remote-auth')
    })
    serversToStop.push(mock)
    const port = await mock.start()

    // 1. Valid private key succeeds with authMethodUsed === 'privateKey'
    const keyProfile = configStore.saveServer({
      name: 'Key Auth',
      primaryHost: '127.0.0.1',
      port,
      timeoutSec: 3,
      username: 'keyuser',
      privateKeyPath: goodKeyPath,
      rememberPassword: true,
      password: 'fallback-password'
    })
    const keyStatus = await sshManager.connect(keyProfile.id)
    expect(keyStatus.state).toBe('connected')
    expect(keyStatus.authMethodUsed).toBe('privateKey')

    // 2. Rejected private key falls back to password
    const fallbackProfile = configStore.saveServer({
      name: 'Fallback Auth',
      primaryHost: '127.0.0.1',
      port,
      timeoutSec: 3,
      username: 'keyuser',
      privateKeyPath: badKeyPath,
      rememberPassword: true,
      password: 'fallback-password'
    })
    const fallbackStatus = await sshManager.connect(fallbackProfile.id)
    expect(fallbackStatus.state).toBe('connected')
    expect(fallbackStatus.authMethodUsed).toBe('password')
  })

  it('transitions to interrupted on unexpected drop, and reconnects after editing config', async () => {
    const mock1 = new MockSshServer({
      host: '127.0.0.1',
      username: 'admin',
      password: 'pw',
      rootDir: path.join(tmpDir, 'remote-drop-1')
    })
    const mock2 = new MockSshServer({
      host: '127.0.0.2',
      username: 'admin',
      password: 'pw',
      rootDir: path.join(tmpDir, 'remote-drop-2')
    })
    serversToStop.push(mock1, mock2)
    const port1 = await mock1.start()
    const port2 = await mock2.start()

    const profile = configStore.saveServer({
      name: 'Droppable',
      primaryHost: '127.0.0.1',
      port: port1,
      timeoutSec: 3,
      username: 'admin',
      rememberPassword: true,
      password: 'pw'
    })

    const initial = await sshManager.connect(profile.id)
    expect(initial.state).toBe('connected')

    const interruptedPromise = waitForEvent<string>(
      sshManager,
      'interrupted',
      (sid) => sid === profile.id
    )
    mock1.forceDropConnections()
    await interruptedPromise

    expect(sshManager.getStatus(profile.id).state).toBe('interrupted')

    // Edit server config to point to mock2 and reconnect
    configStore.saveServer({
      id: profile.id,
      name: 'Droppable',
      primaryHost: '127.0.0.2',
      port: port2,
      timeoutSec: 3,
      username: 'admin',
      rememberPassword: true,
      password: 'pw'
    })

    const reconnected = await sshManager.connect(profile.id)
    expect(reconnected.state).toBe('connected')
    expect(reconnected.activeHost).toBe('127.0.0.2')
  })
})
