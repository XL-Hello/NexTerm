import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  extractCwdFromTerminalOutput,
  getLineEndingForTerminal,
  resolveTerminalSourceKind
} from '@shared/terminalCwd'
import { validateQuickCommandsExportFile } from '@shared/quickCommandUtils'
import type { QuickCommandEnvType, TerminalTabInfo } from '@shared/types'
import { BuiltinEnvService } from '../src/main/services/builtinEnvService'
import { ConfigStore } from '../src/main/services/configStore'
import { SshSessionManager } from '../src/main/services/sshSessionManager'
import {
  TerminalManager,
  type PtyProcessLike,
  type PtySpawner
} from '../src/main/services/terminalManager'
import { resolveTitleBarOverlayOptions, TITLE_BAR_HEIGHT } from '../src/main/services/titleBarTheme'
import { en } from '../src/renderer/src/i18n/en'
import { zhCN } from '../src/renderer/src/i18n/zh-CN'
import { MockSshServer } from './helpers/mockSshServer'

interface SpawnRecord {
  file: string
  args: string[]
  options: Parameters<PtySpawner>[2]
  pty: MockPtyProcess
}

class MockPtyProcess implements PtyProcessLike {
  readonly pid: number
  readonly writes: string[] = []
  readonly resizes: Array<{ cols: number; rows: number }> = []
  killed = false
  killCalls = 0
  private dataListeners: Array<(data: string) => void> = []
  private exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = []

  constructor(pid: number) {
    this.pid = pid
  }

  onData(cb: (data: string) => void): { dispose: () => void } {
    this.dataListeners.push(cb)
    return {
      dispose: () => {
        this.dataListeners = this.dataListeners.filter((fn) => fn !== cb)
      }
    }
  }

  onExit(cb: (e: { exitCode: number; signal?: number }) => void): { dispose: () => void } {
    this.exitListeners.push(cb)
    return {
      dispose: () => {
        this.exitListeners = this.exitListeners.filter((fn) => fn !== cb)
      }
    }
  }

  write(data: string): void {
    this.writes.push(data)
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows })
  }

  kill(): void {
    this.killed = true
    this.killCalls += 1
  }

  emitData(data: string): void {
    for (const cb of [...this.dataListeners]) {
      cb(data)
    }
  }

  emitExit(exitCode: number, signal?: number): void {
    for (const cb of [...this.exitListeners]) {
      cb({ exitCode, signal })
    }
  }
}

function createMockPtySpawner(): { spawner: PtySpawner; spawns: SpawnRecord[] } {
  const spawns: SpawnRecord[] = []
  let nextPid = 40000
  const spawner: PtySpawner = (file, args, options) => {
    const pty = new MockPtyProcess(nextPid++)
    spawns.push({ file, args: [...args], options: { ...options }, pty })
    return pty
  }
  return { spawner, spawns }
}

function waitForOutput(
  outputs: Map<string, string>,
  terminalManager: TerminalManager,
  tabId: string,
  expectedSubstring: string,
  timeoutMs = 8000
): Promise<string> {
  const existing = outputs.get(tabId) ?? ''
  if (existing.includes(expectedSubstring)) {
    return Promise.resolve(existing)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      terminalManager.off('terminalData', listener)
      reject(
        new Error(
          `Timed out waiting for "${expectedSubstring}" in tab ${tabId}; got: ${JSON.stringify(
            outputs.get(tabId) ?? ''
          )}`
        )
      )
    }, timeoutMs)
    const listener = (payload: { tabId: string; data: string }) => {
      if (payload.tabId === tabId && (outputs.get(tabId) ?? '').includes(expectedSubstring)) {
        clearTimeout(timer)
        terminalManager.off('terminalData', listener)
        resolve(outputs.get(tabId) ?? '')
      }
    }
    terminalManager.on('terminalData', listener)
  })
}

function waitForTabStatus(
  terminalManager: TerminalManager,
  tabId: string,
  status: TerminalTabInfo['status'],
  timeoutMs = 8000
): Promise<TerminalTabInfo> {
  const found = terminalManager.getTabs().find((t) => t.id === tabId)
  if (found && found.status === status) {
    return Promise.resolve(found)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      terminalManager.off('tabChanged', listener)
      reject(new Error(`Timed out waiting for tab ${tabId} to become "${status}"`))
    }, timeoutMs)
    const listener = (tab: TerminalTabInfo) => {
      if (tab.id === tabId && tab.status === status) {
        clearTimeout(timer)
        terminalManager.off('tabChanged', listener)
        resolve(tab)
      }
    }
    terminalManager.on('tabChanged', listener)
  })
}

describe('v1.0.4 terminalCwd utilities', () => {
  it('resolves terminal sourceKind accurately for local, wsl, and ssh serverIds', () => {
    expect(resolveTerminalSourceKind('builtin:powershell')).toBe('local')
    expect(resolveTerminalSourceKind('builtin:pwsh')).toBe('local')
    expect(resolveTerminalSourceKind('builtin:cmd')).toBe('local')
    expect(resolveTerminalSourceKind('builtin:git-bash')).toBe('local')
    expect(resolveTerminalSourceKind('builtin:wsl:Ubuntu')).toBe('wsl')
    expect(resolveTerminalSourceKind('builtin:wsl:Ubuntu-22.04')).toBe('wsl')
    expect(resolveTerminalSourceKind('srv-1')).toBe('ssh')
  })

  it('extracts CWD from OSC 7 (POSIX, URL-encoded, Windows) and OSC 9;9 sequences', () => {
    expect(extractCwdFromTerminalOutput('\x1b]7;file://host/home/nvidia/app\x07')).toBe(
      '/home/nvidia/app'
    )
    expect(extractCwdFromTerminalOutput('\x1b]7;file://host/home/user/my%20proj\x1b\\')).toBe(
      '/home/user/my proj'
    )
    expect(extractCwdFromTerminalOutput('\x1b]7;file://PC/D:/work/proj\x07')).toBe(
      'D:\\work\\proj'
    )
    expect(extractCwdFromTerminalOutput('\x1b]9;9;D:\\WTSD\\work\x07')).toBe('D:\\WTSD\\work')
    expect(extractCwdFromTerminalOutput('\x1b]9;9;C:\\Users\\Dev\\repo\x1b\\')).toBe(
      'C:\\Users\\Dev\\repo'
    )
  })

  it('returns the LAST reported path when multiple OSC sequences appear in one chunk, and null for plain text', () => {
    const multiChunk =
      'prompt$ \x1b]7;file://host/home/first\x07output\x1b]9;9;D:\\second\\dir\x07more\x1b]7;file://host/opt/final%20path\x1b\\done'
    expect(extractCwdFromTerminalOutput(multiChunk)).toBe('/opt/final path')

    expect(extractCwdFromTerminalOutput('plain terminal output without osc')).toBeNull()
    expect(extractCwdFromTerminalOutput('\x1b[32mcolored text\x1b[0m')).toBeNull()
    expect(extractCwdFromTerminalOutput('')).toBeNull()
  })

  it('returns correct line endings per terminal type', () => {
    expect(getLineEndingForTerminal('local', 'builtin:powershell')).toBe('\r')
    expect(getLineEndingForTerminal('local', 'builtin:pwsh')).toBe('\r')
    expect(getLineEndingForTerminal('local', 'builtin:cmd')).toBe('\r')

    expect(getLineEndingForTerminal('local', 'builtin:git-bash')).toBe('\n')
    expect(getLineEndingForTerminal('wsl', 'builtin:wsl:Ubuntu-22.04')).toBe('\n')
    expect(getLineEndingForTerminal('ssh', 'srv-1')).toBe('\n')
  })
})

describe('v1.0.4 TerminalManager with Mock PtySpawner', () => {
  let tmpDir: string
  let existingWorkDir: string
  let configStore: ConfigStore
  let sshManager: SshSessionManager
  let builtinEnvService: BuiltinEnvService
  let spawner: PtySpawner
  let spawns: SpawnRecord[]
  let terminalManager: TerminalManager
  let outputs: Map<string, string>

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-v104-mock-'))
    existingWorkDir = path.join(tmpDir, 'workspace')
    fs.mkdirSync(existingWorkDir, { recursive: true })

    configStore = new ConfigStore(path.join(tmpDir, 'config'))
    sshManager = new SshSessionManager(configStore)
    builtinEnvService = new BuiltinEnvService({
      platform: 'win32',
      fileExists: (p) =>
        p === 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' ||
        p === 'C:\\Program Files\\Git\\bin\\bash.exe',
      wslLister: async () => ['Ubuntu-22.04']
    })

    const mock = createMockPtySpawner()
    spawner = mock.spawner
    spawns = mock.spawns

    terminalManager = new TerminalManager(configStore, sshManager, builtinEnvService, spawner)
    outputs = new Map<string, string>()
    terminalManager.on('terminalData', (payload: { tabId: string; data: string }) => {
      outputs.set(payload.tabId, (outputs.get(payload.tabId) ?? '') + payload.data)
    })
  })

  afterEach(() => {
    terminalManager.disposeAll()
    sshManager.disposeAll()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('launches local shells and WSL with expected executables, args, and cwd', async () => {
    const psTab = await terminalManager.createTab({
      serverId: 'builtin:powershell',
      remotePath: existingWorkDir
    })
    expect(psTab.sourceKind).toBe('local')
    expect(spawns[0].file).toBe('powershell.exe')
    expect(spawns[0].args).toEqual(['-NoLogo'])
    expect(spawns[0].options.cwd).toBe(existingWorkDir)

    const cmdTab = await terminalManager.createTab({
      serverId: 'builtin:cmd',
      remotePath: existingWorkDir
    })
    expect(cmdTab.sourceKind).toBe('local')
    expect(spawns[1].file).toBe('cmd.exe')
    expect(spawns[1].args).toEqual([])
    expect(spawns[1].options.cwd).toBe(existingWorkDir)

    const bashTab = await terminalManager.createTab({
      serverId: 'builtin:git-bash',
      remotePath: existingWorkDir
    })
    expect(bashTab.sourceKind).toBe('local')
    expect(spawns[2].file).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
    expect(spawns[2].args).toEqual(['--login', '-i'])
    expect(spawns[2].options.cwd).toBe(existingWorkDir)

    const wslTab = await terminalManager.createTab({
      serverId: 'builtin:wsl:Ubuntu-22.04',
      remotePath: '/opt/app'
    })
    expect(wslTab.sourceKind).toBe('wsl')
    expect(spawns[3].file).toBe('wsl.exe')
    expect(spawns[3].args).toEqual(['-d', 'Ubuntu-22.04', '--cd', '/opt/app'])
    expect(wslTab.currentPath).toBe('/opt/app')
  })

  it('falls back to os.homedir() and emits amber [WARN] when local cwd does not exist', async () => {
    const missingDir = path.join(tmpDir, 'does-not-exist-dir')
    const tab = await terminalManager.createTab({
      serverId: 'builtin:powershell',
      remotePath: missingDir
    })

    expect(spawns).toHaveLength(1)
    expect(spawns[0].options.cwd).toBe(os.homedir())
    expect(tab.currentPath).toBe(os.homedir())

    const out = outputs.get(tab.id) ?? ''
    expect(out).toContain('\x1b[33m[WARN]')
    expect(out).toContain(missingDir)
  })

  it('auto-falls back to wsl.exe -d <distro> without --cd and emits amber [WARN] on WSL fast-fail', async () => {
    const tab = await terminalManager.createTab({
      serverId: 'builtin:wsl:Ubuntu-22.04',
      remotePath: '/nonexistent/wsl/dir'
    })

    expect(spawns).toHaveLength(1)
    expect(spawns[0].file).toBe('wsl.exe')
    expect(spawns[0].args).toEqual(['-d', 'Ubuntu-22.04', '--cd', '/nonexistent/wsl/dir'])

    // Simulate immediate exit with exitCode 1 before any user input
    spawns[0].pty.emitExit(1)

    expect(spawns).toHaveLength(2)
    expect(spawns[1].file).toBe('wsl.exe')
    expect(spawns[1].args).toEqual(['-d', 'Ubuntu-22.04'])

    const updated = terminalManager.getTabs('builtin:wsl:Ubuntu-22.04')[0]
    expect(updated.status).toBe('running')
    expect(updated.currentPath).toBe('~')

    const out = outputs.get(tab.id) ?? ''
    expect(out).toContain('\x1b[33m[WARN]')
    expect(out).toContain('/nonexistent/wsl/dir')
  })

  it('marks tab exited on PTY exit and respawns in-place via reconnectTab preserving id, title, and currentPath', async () => {
    const secondDir = path.join(tmpDir, 'second-dir')
    fs.mkdirSync(secondDir, { recursive: true })

    const tab = await terminalManager.createTab({
      serverId: 'builtin:powershell',
      title: 'My Custom PS',
      remotePath: existingWorkDir
    })

    // Simulate shell reporting a live CWD change via OSC 9;9
    spawns[0].pty.emitData(`\x1b]9;9;${secondDir}\x07`)
    expect(terminalManager.getTabs('builtin:powershell')[0].currentPath).toBe(secondDir)

    // Simulate user exiting shell
    spawns[0].pty.emitExit(0)

    const exitedTab = terminalManager.getTabs('builtin:powershell')[0]
    expect(exitedTab.status).toBe('exited')
    expect(outputs.get(tab.id) ?? '').toContain('[进程已退出，退出码 0]')

    // Reconnect in place
    const reconnected = await terminalManager.reconnectTab(tab.id)
    expect(reconnected.id).toBe(tab.id)
    expect(reconnected.title).toBe('My Custom PS')
    expect(reconnected.status).toBe('running')
    expect(reconnected.currentPath).toBe(secondDir)

    expect(spawns).toHaveLength(2)
    expect(spawns[1].options.cwd).toBe(secondDir)
  })

  it('updates live CWD from OSC 7 / OSC 9;9, inherits it in duplicateTab with (2) numbering, and falls back to remotePath when no OSC emitted', async () => {
    // 1) WSL tab with OSC 7 live CWD update
    const wslTab = await terminalManager.createTab({
      serverId: 'builtin:wsl:Ubuntu-22.04',
      title: 'Ubuntu Dev',
      remotePath: '/home/dev'
    })

    spawns[0].pty.emitData('\x1b]7;file://wsl/opt/project/live\x07')
    expect(terminalManager.getTabs('builtin:wsl:Ubuntu-22.04')[0].currentPath).toBe(
      '/opt/project/live'
    )

    const dup1 = await terminalManager.duplicateTab(wslTab.id)
    expect(dup1.id).not.toBe(wslTab.id)
    expect(dup1.title).toBe('Ubuntu Dev (2)')
    expect(dup1.currentPath).toBe('/opt/project/live')
    expect(spawns[1].args).toEqual(['-d', 'Ubuntu-22.04', '--cd', '/opt/project/live'])

    // Second duplicate increments numbering to (3)
    const dup2 = await terminalManager.duplicateTab(dup1.id)
    expect(dup2.title).toBe('Ubuntu Dev (3)')

    // 2) Local tab with OSC 9;9 live CWD update
    const subDir = path.join(existingWorkDir, 'sub')
    fs.mkdirSync(subDir, { recursive: true })
    const localTab = await terminalManager.createTab({
      serverId: 'builtin:cmd',
      title: 'Build CMD',
      remotePath: existingWorkDir
    })
    spawns[3].pty.emitData(`\x1b]9;9;${subDir}\x07`)
    const localDup = await terminalManager.duplicateTab(localTab.id)
    expect(localDup.title).toBe('Build CMD (2)')
    expect(localDup.currentPath).toBe(subDir)
    expect(spawns[4].options.cwd).toBe(subDir)

    // 3) Tab with NO OSC emitted falls back cleanly to initial remotePath
    const noOscTab = await terminalManager.createTab({
      serverId: 'builtin:wsl:Ubuntu-22.04',
      title: 'Static WSL',
      remotePath: '/var/log'
    })
    const noOscDup = await terminalManager.duplicateTab(noOscTab.id)
    expect(noOscDup.title).toBe('Static WSL (2)')
    expect(noOscDup.currentPath).toBe('/var/log')
    expect(spawns[6].args).toEqual(['-d', 'Ubuntu-22.04', '--cd', '/var/log'])
  })

  it('returns all tabs across SSH & built-in envs from getTabs() and kills PTYs on closeTab / disposeAll', async () => {
    const remoteRoot = path.join(tmpDir, 'ssh-remote')
    fs.mkdirSync(remoteRoot, { recursive: true })
    const mockServer = new MockSshServer({
      host: '127.0.0.1',
      username: 'tester',
      password: 'pw',
      rootDir: remoteRoot
    })
    const port = await mockServer.start()

    try {
      const srv = configStore.saveServer({
        name: 'SSH Node',
        primaryHost: '127.0.0.1',
        port,
        timeoutSec: 3,
        username: 'tester',
        rememberPassword: true,
        password: 'pw'
      })
      const conn = await sshManager.connect(srv.id)
      expect(conn.state).toBe('connected')

      const sshTab = await terminalManager.createTab({ serverId: srv.id, title: 'SSH Tab' })
      const psTab = await terminalManager.createTab({
        serverId: 'builtin:powershell',
        title: 'PS Tab'
      })
      const wslTab = await terminalManager.createTab({
        serverId: 'builtin:wsl:Ubuntu-22.04',
        title: 'WSL Tab'
      })

      const allTabs = terminalManager.getTabs()
      expect(allTabs).toHaveLength(3)
      expect(allTabs.map((t) => t.id)).toEqual(
        expect.arrayContaining([sshTab.id, psTab.id, wslTab.id])
      )
      expect(terminalManager.getTabs(srv.id)).toHaveLength(1)
      expect(terminalManager.getTabs('builtin:powershell')).toHaveLength(1)

      // closeTab calls pty.kill() on the closed local tab
      const psPty = spawns[0].pty
      const wslPty = spawns[1].pty
      expect(psPty.killed).toBe(false)
      terminalManager.closeTab(psTab.id)
      expect(psPty.killed).toBe(true)
      expect(psPty.killCalls).toBe(1)
      expect(terminalManager.getTabs()).toHaveLength(2)

      // disposeAll calls pty.kill() on remaining PTYs and clears all tabs
      expect(wslPty.killed).toBe(false)
      terminalManager.disposeAll()
      expect(wslPty.killed).toBe(true)
      expect(wslPty.killCalls).toBe(1)
      expect(terminalManager.getTabs()).toHaveLength(0)
    } finally {
      sshManager.disposeAll()
      await mockServer.stop()
    }
  })
})

describe('v1.0.4 Real Windows ConPTY smoke test (@lydell/node-pty)', () => {
  let tmpDir: string
  let configStore: ConfigStore
  let sshManager: SshSessionManager
  let terminalManager: TerminalManager
  let outputs: Map<string, string>

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-v104-conpty-'))
    configStore = new ConfigStore(path.join(tmpDir, 'config'))
    sshManager = new SshSessionManager(configStore)
    // Uses default @lydell/node-pty spawner (no mock!)
    terminalManager = new TerminalManager(configStore, sshManager)
    outputs = new Map<string, string>()
    terminalManager.on('terminalData', (payload: { tabId: string; data: string }) => {
      outputs.set(payload.tabId, (outputs.get(payload.tabId) ?? '') + payload.data)
    })
  })

  afterEach(() => {
    terminalManager.disposeAll()
    sshManager.disposeAll()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it.runIf(process.platform === 'win32')(
    'spawns real builtin:cmd via ConPTY, executes echo, resizes, and exits cleanly',
    async () => {
      const tab = await terminalManager.createTab({
        serverId: 'builtin:cmd',
        title: 'ConPTY Smoke',
        remotePath: tmpDir
      })
      expect(tab.sourceKind).toBe('local')
      expect(tab.status).toBe('running')

      terminalManager.write(tab.id, 'echo NEXTERM_CONPTY_OK\r')
      const out = await waitForOutput(outputs, terminalManager, tab.id, 'NEXTERM_CONPTY_OK', 10000)
      expect(out).toContain('NEXTERM_CONPTY_OK')

      expect(() => terminalManager.resize(tab.id, 120, 35)).not.toThrow()

      const exitWait = waitForTabStatus(terminalManager, tab.id, 'exited', 10000)
      terminalManager.write(tab.id, 'exit\r')
      const exited = await exitWait
      expect(exited.status).toBe('exited')
    },
    15000
  )
})

describe('v1.0.4 QuickCommands envType persistence & backward-compatible export/import', () => {
  let tmpDir: string
  let store: ConfigStore

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-v104-qcmd-env-'))
    store = new ConfigStore(tmpDir)
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('persists envType (local, wsl, ssh, all) in saveQuickCommandGroup across ConfigStore reload', () => {
    const envTypes: QuickCommandEnvType[] = ['local', 'wsl', 'ssh', 'all']
    const savedIds = new Map<QuickCommandEnvType, string>()

    for (const envType of envTypes) {
      const saved = store.saveQuickCommandGroup({
        name: `Group-${envType}`,
        scope: 'global',
        envType
      })
      expect(saved.envType).toBe(envType)
      savedIds.set(envType, saved.id)
    }

    // Renaming without passing envType preserves existing envType
    const localId = savedIds.get('local')!
    const renamed = store.saveQuickCommandGroup({
      id: localId,
      name: 'Group-local-renamed',
      scope: 'global'
    })
    expect(renamed.envType).toBe('local')

    // Reload from disk and verify all envTypes persisted
    const reloaded = new ConfigStore(tmpDir).getConfig()
    for (const envType of envTypes) {
      const found = reloaded.quickCommandGroups.find((g) => g.id === savedIds.get(envType))
      expect(found?.envType).toBe(envType)
    }
  })

  it('exports envType in buildQuickCommandsExport and defaults legacy v1.0.2/v1.0.3 JSON without envType to "all"', () => {
    const localGroup = store.saveQuickCommandGroup({
      name: 'Windows Tools',
      scope: 'global',
      envType: 'local'
    })
    const wslGroup = store.saveQuickCommandGroup({
      name: 'WSL Dev',
      scope: 'global',
      envType: 'wsl'
    })
    const sshGroup = store.saveQuickCommandGroup({
      name: 'Jetson Ops',
      scope: 'global',
      envType: 'ssh'
    })

    store.saveQuickCommandItem({
      groupId: localGroup.id,
      name: 'IP Config',
      command: 'ipconfig',
      confirmBeforeRun: false
    })
    store.saveQuickCommandItem({
      groupId: wslGroup.id,
      name: 'WSL Version',
      command: 'uname -a',
      confirmBeforeRun: false
    })
    store.saveQuickCommandItem({
      groupId: sshGroup.id,
      name: 'GPU Check',
      command: 'nvidia-smi',
      confirmBeforeRun: false
    })

    const exported = store.buildQuickCommandsExport(
      [localGroup.id, wslGroup.id, sshGroup.id],
      '1.0.4'
    )
    expect(exported.groups.map((g) => ({ name: g.name, envType: g.envType }))).toEqual([
      { name: 'Windows Tools', envType: 'local' },
      { name: 'WSL Dev', envType: 'wsl' },
      { name: 'Jetson Ops', envType: 'ssh' }
    ])

    // Round-trip through JSON validation & import into a fresh store
    const validatedModern = validateQuickCommandsExportFile(JSON.parse(JSON.stringify(exported)))
    expect(validatedModern.ok).toBe(true)
    if (!validatedModern.ok) return

    const importDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-v104-qcmd-imp-'))
    try {
      const targetStore = new ConfigStore(importDir)
      const modernImport = targetStore.importQuickCommandsData(validatedModern.data, {
        mapServerScopeTo: 'global'
      })
      expect(modernImport.groups.find((g) => g.name === 'Windows Tools')?.envType).toBe('local')
      expect(modernImport.groups.find((g) => g.name === 'WSL Dev')?.envType).toBe('wsl')
      expect(modernImport.groups.find((g) => g.name === 'Jetson Ops')?.envType).toBe('ssh')

      // Legacy v1.0.2 / v1.0.3 JSON without envType field
      const legacyRaw = {
        schemaVersion: 1,
        app: 'NexTerm',
        appVersion: '1.0.3',
        exportedAt: '2026-03-01T00:00:00.000Z',
        groups: [
          {
            name: 'Legacy Ops',
            scope: 'global',
            commands: [{ name: 'Disk', command: 'df -h', confirmBeforeRun: false }]
          }
        ]
      }

      const validatedLegacy = validateQuickCommandsExportFile(legacyRaw)
      expect(validatedLegacy.ok).toBe(true)
      if (!validatedLegacy.ok) return
      expect(validatedLegacy.data.groups[0].envType).toBe('all')

      const legacyImport = targetStore.importQuickCommandsData(validatedLegacy.data, {
        mapServerScopeTo: 'global'
      })
      const importedLegacyGroup = legacyImport.groups.find((g) => g.name === 'Legacy Ops')
      expect(importedLegacyGroup).toBeDefined()
      expect(importedLegacyGroup?.envType).toBe('all')
    } finally {
      fs.rmSync(importDir, { recursive: true, force: true })
    }
  })
})

describe('v1.0.4 FR-06 Integrated TitleBar Overlay Theme Sync', () => {
  it('resolves light, dark, and system titleBarOverlay colors matching Fluent tokens', () => {
    expect(resolveTitleBarOverlayOptions('light', true)).toEqual({
      color: '#f3f3f3',
      symbolColor: '#1a1a1a',
      height: TITLE_BAR_HEIGHT
    })
    expect(resolveTitleBarOverlayOptions('dark', false)).toEqual({
      color: '#202020',
      symbolColor: '#f3f3f3',
      height: TITLE_BAR_HEIGHT
    })
    expect(resolveTitleBarOverlayOptions('system', false)).toEqual({
      color: '#f3f3f3',
      symbolColor: '#1a1a1a',
      height: 38
    })
    expect(resolveTitleBarOverlayOptions('system', true)).toEqual({
      color: '#202020',
      symbolColor: '#f3f3f3',
      height: 38
    })
  })
})

describe('v1.0.4 FR-08 Multi-Language Support & Persistence', () => {
  it('defaults language to en on fresh or legacy config and persists setLanguage across reload', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-fr08-'))
    try {
      // Legacy config without language field
      fs.writeFileSync(
        path.join(tmpDir, 'nexterm-config.json'),
        JSON.stringify({ servers: [], syncItems: [], terminalPresets: [], theme: 'system' }),
        'utf8'
      )
      const store = new ConfigStore(tmpDir)
      expect(store.getConfig().language).toBe('en')

      store.setLanguage('zh-CN')
      expect(store.getConfig().language).toBe('zh-CN')

      const reloaded = new ConfigStore(tmpDir)
      expect(reloaded.getConfig().language).toBe('zh-CN')

      reloaded.setLanguage('en')
      expect(new ConfigStore(tmpDir).getConfig().language).toBe('en')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('maintains 100% key parity, non-empty values, and identical interpolation placeholders between en and zh-CN', () => {
    const enKeys = Object.keys(en).sort()
    const zhKeys = Object.keys(zhCN).sort()
    expect(zhKeys).toEqual(enKeys)

    const extractPlaceholders = (s: string): string[] =>
      Array.from(new Set(Array.from(s.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]))).sort()

    for (const key of enKeys as Array<keyof typeof en>) {
      expect(en[key].trim().length, `en["${key}"] should be non-empty`).toBeGreaterThan(0)
      expect(zhCN[key].trim().length, `zhCN["${key}"] should be non-empty`).toBeGreaterThan(0)
      expect(
        extractPlaceholders(zhCN[key]),
        `placeholder mismatch for key "${key}"`
      ).toEqual(extractPlaceholders(en[key]))
    }
  })
})
