import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AdbService, parseAdbDevices, type AdbRunner } from '../src/main/services/adbService'
import { ConfigStore } from '../src/main/services/configStore'
import { EndpointTransfer } from '../src/main/services/endpointTransfer'
import { SshSessionManager } from '../src/main/services/sshSessionManager'
import { SyncEngine } from '../src/main/services/syncEngine'
import { TerminalManager, type PtyProcessLike, type PtySpawner } from '../src/main/services/terminalManager'
import { canRunQuickCommandInAdbContext, validateQuickCommandsExportFile } from '../src/shared/quickCommandUtils'
import { getLineEndingForTerminal } from '../src/shared/terminalCwd'
import type { SyncEndpoint, SyncItem, SyncTaskRuntime } from '../src/shared/types'
import { MockSshServer } from './helpers/mockSshServer'

const automatic = 'C:\\Platform Tools\\adb.exe'
const manual = 'D:\\Android\\adb.exe'
const androidPath = '/sdcard/中文 文本.txt'
const content = '验证中文路径\n'

describe('NexTerm 1.0.1 ADB', () => {
  let folder: string
  let config: ConfigStore
  let ssh: SshSessionManager
  let adb: AdbService
  let runner: ReturnType<typeof vi.fn<AdbRunner>>
  let available: string[]
  let devices: Map<string, string>
  let queryFailure: boolean
  let denyPush: boolean
  let remoteFileMissing: boolean
  let pausePull: boolean
  const pushed = new Map<string, string>()
  const servers: MockSshServer[] = []

  beforeEach(async () => {
    folder = await fs.mkdtemp(path.join(tmpdir(), 'nexterm-adb-test-'))
    config = new ConfigStore(path.join(folder, 'config'))
    ssh = new SshSessionManager(config)
    available = [automatic, manual]
    devices = new Map([['SERIAL-A', 'device'], ['SERIAL-B', 'device'], ['SERIAL-C', 'unauthorized']])
    queryFailure = false
    denyPush = false
    remoteFileMissing = false
    pausePull = false
    pushed.clear()
    runner = vi.fn<AdbRunner>(async (_file, args, signal) => {
      signal.throwIfAborted()
      if (args[0] === 'version') return 'Android Debug Bridge version 1.0.41\r\nVersion 36.0.2\r\n'
      if (args[0] === 'devices') {
        if (queryFailure) throw new Error('adb server unavailable')
        return 'List of devices attached\r\n' + [...devices].map(([id, state]) => id + '\t' + state).join('\r\n')
      }
      const [, serial, command, first, second] = args
      if (command === 'get-state') return devices.get(serial) || 'offline'
      if (command === 'pull') {
        if (pausePull) {
          await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        }
        if (remoteFileMissing) throw new Error('file disappeared')
        await fs.writeFile(second, content, 'utf8')
      }
      if (command === 'push') {
        if (denyPush) throw new Error('Permission denied')
        pushed.set(serial + ':' + second, await fs.readFile(first, 'utf8'))
      }
      if (command === 'shell') {
        const shellCommand = args.at(-1)!
        if (shellCommand.includes('printf file')) return 'file'
        if (shellCommand.startsWith('stat -c')) return String(Buffer.byteLength(content))
        if (shellCommand.includes('missing')) throw new Error('Directory is not accessible')
      }
      return ''
    })
    adb = new AdbService(undefined, runner, () => [automatic], async (file) => available.includes(file))
  })

  afterEach(async () => {
    adb.dispose()
    ssh.disposeAll()
    await Promise.all(servers.splice(0).map((server) => server.stop()))
    await fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 75 })
  })

  async function connectedSsh(name: string) {
    const directory = path.join(folder, name)
    const server = new MockSshServer({ username: 'test', password: 'test-pass', rootDir: directory })
    servers.push(server)
    const port = await server.start()
    const profile = config.saveServer({
      primaryHost: '127.0.0.1', port, username: 'test', name,
      timeoutSec: 3, password: 'test-pass', rememberPassword: true
    })
    const connection = await ssh.connect(profile.id)
    expect(connection.state, JSON.stringify(connection.errors)).toBe('connected')
    return { id: profile.id, directory }
  }

  it('detects ADB, prioritizes a manual full path and restores settings after restart', async () => {
    expect((await adb.detect()).executable).toBeUndefined()
    expect(runner).not.toHaveBeenCalled()
    expect(await adb.setSettings({ enabled: true, manualPath: '' })).toMatchObject({
      executable: automatic, version: '1.0.41 (36.0.2)'
    })
    expect(await adb.setSettings({ enabled: true, manualPath: manual })).toMatchObject({ executable: manual })
    const rediscovered = await adb.setSettings({ enabled: true, manualPath: 'E:\\missing\\adb.exe' })
    expect(rediscovered.executable).toBeUndefined()
    expect(rediscovered.detectionError).toMatch(/specified adb.exe/)
    config.setAdbSettings({ enabled: true, manualPath: manual })
    expect(new ConfigStore(config.getBaseDir()).getConfig().adb).toEqual({ enabled: true, manualPath: manual })
    available = [automatic]
    expect((await adb.setSettings({ enabled: true, manualPath: manual })).executable).toBeUndefined()
  })

  it('distinguishes empty, failed and recovered refreshes and uses a shared successful snapshot', async () => {
    const initial = await adb.setSettings({ enabled: true, manualPath: '' })
    expect(initial.devices).toHaveLength(3)
    expect(parseAdbDevices('List of devices attached\nSERIAL\tno permissions\n')).toEqual([
      { serial: 'SERIAL', state: 'no permissions' }
    ])
    queryFailure = true
    const failed = await adb.refreshDevices()
    expect(failed.devices).toEqual(initial.devices)
    expect(failed.queryError).toContain('adb server unavailable')
    devices.clear()
    queryFailure = false
    expect(await adb.refreshDevices()).toMatchObject({ devices: [], queryError: undefined, refreshing: false })
  })

  it('uses per-device PTYs and presets and invalidates an in-flight shortcut on disconnect or reconnect', async () => {
    await adb.setSettings({ enabled: true, manualPath: '' })
    const launches: Array<{ args: string[]; write: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> }> = []
    const spawn: PtySpawner = (_exe, args) => {
      const pty: PtyProcessLike = {
        pid: launches.length + 1, onData: vi.fn(), onExit: vi.fn(),
        write: vi.fn(), resize: vi.fn(), kill: vi.fn()
      }
      launches.push({ args, write: vi.mocked(pty.write), kill: vi.mocked(pty.kill) })
      return pty
    }
    const term = new TerminalManager(config, ssh, undefined, spawn, adb)
    try {
      const preset = config.saveTerminalPreset({
        serverId: 'adb:SERIAL-A', remotePath: '/sdcard/中文 路径', name: 'Data', isDefault: true
      })
      const tabA = await term.createTab({ serverId: 'adb:SERIAL-A', presetId: preset.id })
      const tabB = await term.createTab({ serverId: 'adb:SERIAL-B' })
      expect(launches[0].args.slice(0, 4)).toEqual(['-s', 'SERIAL-A', 'shell', '-tt'])
      expect(launches[0].args[4]).toContain("'/sdcard/中文 路径'")
      expect(launches[1].args.slice(0, 2)).toEqual(['-s', 'SERIAL-B'])
      expect(getLineEndingForTerminal('adb', tabA.serverId)).toBe('\r')
      expect(await term.writeCommand(tabA.id, 'echo one\r', tabA.sessionId!)).toBe(true)
      expect(launches[0].write).toHaveBeenCalledWith('echo one\r')
      expect(launches[1].write).not.toHaveBeenCalled()
      devices.delete('SERIAL-A')
      expect(await term.writeCommand(tabA.id, 'echo two\r', tabA.sessionId!)).toBe(false)
      await adb.refreshDevices()
      expect(term.getTabs('adb:SERIAL-A')[0].status).toBe('interrupted')
      expect(term.getTabs('adb:SERIAL-B')[0].status).toBe('running')
      expect(launches[1].kill).not.toHaveBeenCalled()
      const restored = new ConfigStore(config.getBaseDir())
      expect(restored.getTerminalPresetsByServer('adb:SERIAL-A')).toEqual([preset])
      await expect(term.createTab({ serverId: 'adb:SERIAL-A' })).rejects.toThrow(/offline/)
      devices.set('SERIAL-A', 'device')
      const reopened = await term.reconnectTab(tabA.id)
      expect(reopened.sessionId).not.toBe(tabA.sessionId)
      expect(await term.writeCommand(tabA.id, 'stale\r', tabA.sessionId!)).toBe(false)
      await adb.setSettings({ enabled: false, manualPath: '' })
      expect(term.getTabs().find(({ id }) => id === tabB.id)?.status).toBe('interrupted')
    } finally {
      term.disposeAll()
    }
  })

  it('falls back from an invalid preset and keeps ADB-only commands restricted through export and import', async () => {
    await adb.setSettings({ enabled: true, manualPath: '' })
    const spawn: PtySpawner = () => ({ pid: 1, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() })
    const term = new TerminalManager(config, ssh, undefined, spawn, adb)
    const output = vi.fn()
    term.on('terminalData', output)
    try {
      const tab = await term.createTab({ serverId: 'adb:SERIAL-A', remotePath: '/missing' })
      expect(tab.currentPath).toBeUndefined()
      expect(output.mock.calls[0][0].data).toContain('default directory')
      const group = config.saveQuickCommandGroup({ name: 'Android', scope: 'global', envType: 'adb' })
      config.saveQuickCommandItem({ groupId: group.id, name: 'List', command: 'pwd', confirmBeforeRun: true })
      config.saveQuickCommandItem({ groupId: group.id, name: 'Echo', command: 'echo ok', confirmBeforeRun: false, envType: 'all' })
      const exported = validateQuickCommandsExportFile(config.buildQuickCommandsExport([group.id], '1.0.1'))
      if (!exported.ok) throw new Error(exported.error)
      const restored = new ConfigStore(path.join(folder, 'imported'))
      const result = restored.importQuickCommandsData(exported.data, { mapServerScopeTo: 'global' })
      expect(result.groups.find(({ name }) => name === 'Android')?.envType).toBe('adb')
      expect(result.items.find(({ name }) => name === 'Echo')?.envType).toBe('all')
      expect(canRunQuickCommandInAdbContext('adb', 'ssh')).toBe(false)
      expect(canRunQuickCommandInAdbContext('adb', 'adb')).toBe(true)
      expect(canRunQuickCommandInAdbContext('all', 'adb')).toBe(true)
    } finally {
      term.disposeAll()
    }
  })

  function local(file: string): SyncEndpoint { return { kind: 'local', path: path.join(folder, file) } }
  function android(serial = 'SERIAL-A'): SyncEndpoint { return { kind: 'adb', deviceId: serial, path: androidPath } }

  it('copies local directories including empty folders and rejects aliased descendants', async () => {
    const transfer = new EndpointTransfer(config, ssh, adb)
    const source = local('来源 路径')
    const target = local('目标 路径')
    await fs.mkdir(path.join(source.path, '空 文件夹'), { recursive: true })
    await fs.writeFile(path.join(source.path, '文件.txt'), content)
    await fs.mkdir(target.path)
    await fs.writeFile(path.join(target.path, '文件.txt'), 'to overwrite')
    await fs.writeFile(path.join(target.path, 'keep.txt'), 'keep')
    const signal = new AbortController().signal
    await expect(transfer.execute({ source, target }, signal, vi.fn())).resolves.toEqual({ files: 1, bytes: Buffer.byteLength(content) })
    expect(await fs.readFile(path.join(target.path, '文件.txt'), 'utf8')).toBe(content)
    expect(await fs.readFile(path.join(target.path, 'keep.txt'), 'utf8')).toBe('keep')
    expect((await fs.stat(path.join(target.path, '空 文件夹'))).isDirectory()).toBe(true)
    await fs.symlink(source.path, path.join(folder, 'junction'), 'junction')
    await expect(transfer.execute({ source, target: local('junction\\nested') }, signal, vi.fn())).rejects.toThrow(/overlap/)
  })

  it('copies between Windows and a selected ADB device in both directions, preserving literal paths', async () => {
    await adb.setSettings({ enabled: true, manualPath: '' })
    const transfer = new EndpointTransfer(config, ssh, adb)
    const destination = local('中文 下载.txt')
    const signal = new AbortController().signal
    await transfer.execute({ source: android('SERIAL-B'), target: destination }, signal, vi.fn())
    expect(await fs.readFile(destination.path, 'utf8')).toBe(content)
    expect(runner).toHaveBeenCalledWith(automatic, ['-s', 'SERIAL-B', 'pull', androidPath, destination.path], expect.anything(), undefined)
    await transfer.execute({ source: destination, target: android() }, signal, vi.fn())
    expect(pushed.get('SERIAL-A:' + androidPath)).toBe(content)
    denyPush = true
    await expect(transfer.execute({ source: destination, target: android() }, signal, vi.fn()))
      .rejects.toThrow(/Copying source to target: Permission denied.*partial files/)
  })

  it('uses SFTP for SSH to SSH and stages both ADB/SSH directions locally', async () => {
    await adb.setSettings({ enabled: true, manualPath: '' })
    const a = await connectedSsh('ssh-a')
    const b = await connectedSsh('ssh-b')
    await fs.writeFile(path.join(a.directory, '源 文件.txt'), content)
    const transfer = new EndpointTransfer(config, ssh, adb)
    const source: SyncEndpoint = { kind: 'ssh', deviceId: a.id, path: '/源 文件.txt' }
    const destination: SyncEndpoint = { kind: 'ssh', deviceId: b.id, path: '/目标 文件.txt' }
    const signal = new AbortController().signal
    await transfer.execute({ source, target: destination }, signal, vi.fn())
    expect(await fs.readFile(path.join(b.directory, '目标 文件.txt'), 'utf8')).toBe(content)
    await transfer.execute({ source, target: android() }, signal, vi.fn())
    expect(pushed.get('SERIAL-A:' + androidPath)).toBe(content)
    await transfer.execute({ source: android(), target: destination }, signal, vi.fn())
    expect(await fs.readFile(path.join(b.directory, '目标 文件.txt'), 'utf8')).toBe(content)
    const scratchPaths = runner.mock.calls.flatMap(([, args]) => {
      if (args[2] === 'pull') return [path.dirname(args[4])]
      if (args[2] === 'push') return [path.dirname(args[3])]
      return []
    })
    expect(scratchPaths).toHaveLength(2)
    for (const scratch of scratchPaths) await expect(fs.stat(scratch)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('stops on first-leg failure and keeps a cancelling task locked until staging is removed', async () => {
    await adb.setSettings({ enabled: true, manualPath: '' })
    const remote = await connectedSsh('ssh-target')
    const engine = new SyncEngine(config, ssh, adb)
    const item = config.saveSyncItem({
      endpoints: { source: android(), target: { kind: 'ssh', deviceId: remote.id, path: '/new.txt' } },
      serverId: '', remotePath: '', localPath: '', direction: 'remote-to-local', mode: 'copy', intervalSec: 30
    })
    const waitForResult = () => new Promise<SyncTaskRuntime>((resolve) => {
      const listener = (runtime: SyncTaskRuntime) => {
        if (runtime.itemId !== item.id || runtime.phase !== 'idle') return
        engine.off('runtimeChanged', listener)
        resolve(runtime)
      }
      engine.on('runtimeChanged', listener)
    })
    remoteFileMissing = true
    const failed = waitForResult()
    expect(engine.startSingleSync(item.id).ok).toBe(true)
    expect((await failed).lastResult).toMatchObject({
      status: 'error', message: expect.stringContaining('Copying source to local staging')
    })
    await expect(fs.stat(path.join(remote.directory, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(engine.getLogs().some(({ message }) => message === 'Copying local staging to target')).toBe(false)

    remoteFileMissing = false
    pausePull = true
    const cancelled = waitForResult()
    expect(engine.startContinuousSync(item.id).ok).toBe(false)
    expect(engine.startSingleSync(item.id).ok).toBe(true)
    await vi.waitFor(() => expect(runner.mock.calls.filter(([, args]) => args[2] === 'pull')).toHaveLength(2))
    const payload = runner.mock.calls.filter(([, args]) => args[2] === 'pull').at(-1)![1][4]
    expect(engine.cancelSingleSync(item.id).ok).toBe(true)
    expect(engine.isItemLocked(item.id)).toBe(true)
    expect((await cancelled).lastResult?.status).toBe('cancelled')
    await expect(fs.stat(path.dirname(payload))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.stat(path.join(remote.directory, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    engine.disposeAll()
  })

  it('reads legacy settings and revalidates reverse directions, overlap and the ADB-to-ADB release gate', async () => {
    const remote = await connectedSsh('legacy')
    const original: SyncItem = config.saveSyncItem({
      serverId: remote.id, remotePath: '/old', localPath: 'D:\\old', direction: 'remote-to-local', mode: 'mirror', intervalSec: 23
    })
    const restored = new ConfigStore(config.getBaseDir())
    expect(restored.getSyncItem(original.id)).toEqual(original)
    const save = (source: SyncEndpoint, target: SyncEndpoint) => restored.saveSyncItem({
      endpoints: { source, target }, serverId: '', remotePath: '', localPath: '',
      direction: 'remote-to-local', mode: 'copy', intervalSec: 30
    })
    const explicit = save(android(), local('target.txt'))
    expect(restored.flipSyncDirection(explicit.id).endpoints).toEqual({
      source: local('target.txt'), target: android()
    })
    expect(() => save(local('folder'), local('folder\\nested'))).toThrow(/outside/)
    expect(() => save(android(), android('SERIAL-B'))).toThrow(/unavailable/)
  })
})
