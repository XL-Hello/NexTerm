import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SyncTaskRuntime } from '@shared/types'
import { ConfigStore } from '../src/main/services/configStore'
import { SshSessionManager } from '../src/main/services/sshSessionManager'
import { SyncEngine } from '../src/main/services/syncEngine'
import { MockSshServer } from './helpers/mockSshServer'

function waitForRuntime(
  syncEngine: SyncEngine,
  itemId: string,
  predicate: (rt: SyncTaskRuntime) => boolean,
  timeoutMs = 8000
): Promise<SyncTaskRuntime> {
  const current = syncEngine.getRuntimes()[itemId]
  if (current && predicate(current)) {
    return Promise.resolve(current)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      syncEngine.off('runtimeChanged', listener)
      reject(
        new Error(
          `Timed out waiting for runtime condition on ${itemId}; last=${JSON.stringify(
            syncEngine.getRuntimes()[itemId]
          )}`
        )
      )
    }, timeoutMs)
    const listener = (rt: SyncTaskRuntime) => {
      if (rt.itemId === itemId && predicate(rt)) {
        clearTimeout(timer)
        syncEngine.off('runtimeChanged', listener)
        resolve(rt)
      }
    }
    syncEngine.on('runtimeChanged', listener)
  })
}

function writeFileRecursive(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

describe('SyncEngine (unidirectional copy, mirror, high-risk, mutex, continuous, suspend/resume)', () => {
  let tmpDir: string
  let remoteRoot: string
  let localRoot: string
  let configStore: ConfigStore
  let sshManager: SshSessionManager
  let syncEngine: SyncEngine
  let mockServer: MockSshServer
  let serverId: string

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexterm-test-sync-'))
    remoteRoot = path.join(tmpDir, 'remote')
    localRoot = path.join(tmpDir, 'local')
    fs.mkdirSync(remoteRoot, { recursive: true })
    fs.mkdirSync(localRoot, { recursive: true })

    mockServer = new MockSshServer({
      host: '127.0.0.1',
      username: 'syncuser',
      password: 'syncpw',
      rootDir: remoteRoot
    })
    const port = await mockServer.start()

    configStore = new ConfigStore(path.join(tmpDir, 'config'))
    sshManager = new SshSessionManager(configStore)
    syncEngine = new SyncEngine(configStore, sshManager)

    const profile = configStore.saveServer({
      name: 'Sync Box',
      primaryHost: '127.0.0.1',
      port,
      timeoutSec: 3,
      username: 'syncuser',
      rememberPassword: true,
      password: 'syncpw'
    })
    serverId = profile.id
    const status = await sshManager.connect(serverId)
    expect(status.state).toBe('connected')
  })

  afterEach(async () => {
    syncEngine.disposeAll()
    sshManager.disposeAll()
    await mockServer.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('performs strict unidirectional remote-to-local copy without touching remote SRC', async () => {
    writeFileRecursive(path.join(remoteRoot, 'app/a.txt'), 'remote-v1')
    writeFileRecursive(path.join(remoteRoot, 'app/sub/b.txt'), 'remote-nested')

    const dstDir = path.join(localRoot, 'app-dst')
    writeFileRecursive(path.join(dstDir, 'a.txt'), 'local-old')
    writeFileRecursive(path.join(dstDir, 'keep-local.txt'), 'preserve-me')

    const item = configStore.saveSyncItem({
      serverId,
      name: 'Down Copy',
      remotePath: '/app',
      localPath: dstDir,
      direction: 'remote-to-local',
      mode: 'copy',
      intervalSec: 30
    })

    const res = syncEngine.startSingleSync(item.id)
    expect(res.ok).toBe(true)

    const done = await waitForRuntime(syncEngine, item.id, (rt) => rt.phase === 'idle')
    expect(done.lastResult?.status).toBe('success')
    expect(done.lastResult?.filesTransferred).toBe(2)

    expect(fs.readFileSync(path.join(dstDir, 'a.txt'), 'utf8')).toBe('remote-v1')
    expect(fs.readFileSync(path.join(dstDir, 'sub/b.txt'), 'utf8')).toBe('remote-nested')
    expect(fs.readFileSync(path.join(dstDir, 'keep-local.txt'), 'utf8')).toBe('preserve-me')

    // Modifying local DST never affects remote SRC
    fs.writeFileSync(path.join(dstDir, 'a.txt'), 'local-modified', 'utf8')
    expect(fs.readFileSync(path.join(remoteRoot, 'app/a.txt'), 'utf8')).toBe('remote-v1')
    expect(fs.existsSync(path.join(remoteRoot, 'app/keep-local.txt'))).toBe(false)
  })

  it('performs strict unidirectional local-to-remote copy without touching local SRC', async () => {
    const srcDir = path.join(localRoot, 'up-src')
    writeFileRecursive(path.join(srcDir, 'main.txt'), 'local-v1')
    writeFileRecursive(path.join(srcDir, 'deep/c.txt'), 'local-deep')

    writeFileRecursive(path.join(remoteRoot, 'up-dst/main.txt'), 'remote-old')
    writeFileRecursive(path.join(remoteRoot, 'up-dst/keep-remote.txt'), 'stay-here')

    const item = configStore.saveSyncItem({
      serverId,
      name: 'Up Copy',
      remotePath: '/up-dst',
      localPath: srcDir,
      direction: 'local-to-remote',
      mode: 'copy',
      intervalSec: 30
    })

    const res = syncEngine.startSingleSync(item.id)
    expect(res.ok).toBe(true)

    const done = await waitForRuntime(syncEngine, item.id, (rt) => rt.phase === 'idle')
    expect(done.lastResult?.status).toBe('success')

    expect(fs.readFileSync(path.join(remoteRoot, 'up-dst/main.txt'), 'utf8')).toBe('local-v1')
    expect(fs.readFileSync(path.join(remoteRoot, 'up-dst/deep/c.txt'), 'utf8')).toBe('local-deep')
    expect(fs.readFileSync(path.join(remoteRoot, 'up-dst/keep-remote.txt'), 'utf8')).toBe('stay-here')
    expect(fs.existsSync(path.join(srcDir, 'keep-remote.txt'))).toBe(false)
  })

  it('enforces exact mirror mode (DST === SRC) in both directions', async () => {
    // 1. remote-to-local mirror
    writeFileRecursive(path.join(remoteRoot, 'm-down/only.txt'), 'exact-down')
    const localMirror = path.join(localRoot, 'm-down-dst')
    writeFileRecursive(path.join(localMirror, 'stale.txt'), 'delete-me')
    writeFileRecursive(path.join(localMirror, 'stale-dir/old.txt'), 'delete-dir')

    const downItem = configStore.saveSyncItem({
      serverId,
      name: 'Mirror Down',
      remotePath: '/m-down',
      localPath: localMirror,
      direction: 'remote-to-local',
      mode: 'mirror',
      intervalSec: 30
    })
    expect(syncEngine.startSingleSync(downItem.id).ok).toBe(true)
    const downDone = await waitForRuntime(syncEngine, downItem.id, (rt) => rt.phase === 'idle')
    expect(downDone.lastResult?.status).toBe('success')
    expect(fs.readFileSync(path.join(localMirror, 'only.txt'), 'utf8')).toBe('exact-down')
    expect(fs.existsSync(path.join(localMirror, 'stale.txt'))).toBe(false)
    expect(fs.existsSync(path.join(localMirror, 'stale-dir'))).toBe(false)

    // 2. local-to-remote mirror
    const localSrc = path.join(localRoot, 'm-up-src')
    writeFileRecursive(path.join(localSrc, 'fresh.txt'), 'exact-up')
    writeFileRecursive(path.join(remoteRoot, 'm-up-dst/extra.txt'), 'remove-remote')
    writeFileRecursive(path.join(remoteRoot, 'm-up-dst/extra-sub/x.txt'), 'remove-sub')

    const upItem = configStore.saveSyncItem({
      serverId,
      name: 'Mirror Up',
      remotePath: '/m-up-dst',
      localPath: localSrc,
      direction: 'local-to-remote',
      mode: 'mirror',
      intervalSec: 30
    })
    expect(syncEngine.startSingleSync(upItem.id).ok).toBe(true)
    const upDone = await waitForRuntime(syncEngine, upItem.id, (rt) => rt.phase === 'idle')
    expect(upDone.lastResult?.status).toBe('success')
    expect(fs.readFileSync(path.join(remoteRoot, 'm-up-dst/fresh.txt'), 'utf8')).toBe('exact-up')
    expect(fs.existsSync(path.join(remoteRoot, 'm-up-dst/extra.txt'))).toBe(false)
    expect(fs.existsSync(path.join(remoteRoot, 'm-up-dst/extra-sub'))).toBe(false)
  })

  it('rejects high-risk mirror targets when saving or flipping direction', () => {
    expect(() =>
      configStore.saveSyncItem({
        serverId,
        name: 'Bad Win Mirror',
        remotePath: '/app',
        localPath: 'C:\\',
        direction: 'remote-to-local',
        mode: 'mirror',
        intervalSec: 30
      })
    ).toThrow(/高危/)

    expect(() =>
      configStore.saveSyncItem({
        serverId,
        name: 'Bad Linux Mirror',
        remotePath: '/home',
        localPath: path.join(localRoot, 'safe'),
        direction: 'local-to-remote',
        mode: 'mirror',
        intervalSec: 30
      })
    ).toThrow(/高危/)

    // Valid remote-to-local mirror where remotePath is '/home' -> flipping to local-to-remote must throw
    const safeNow = configStore.saveSyncItem({
      serverId,
      name: 'Flip Danger',
      remotePath: '/home',
      localPath: path.join(localRoot, 'safe-flip'),
      direction: 'remote-to-local',
      mode: 'mirror',
      intervalSec: 30
    })
    expect(() => configStore.flipSyncDirection(safeNow.id)).toThrow(/高危/)
  })

  it('allows concurrent disjoint tasks, enforces path conflict mutex, and locks active items', async () => {
    writeFileRecursive(path.join(remoteRoot, 'dirA/f1.txt'), 'A')
    writeFileRecursive(path.join(remoteRoot, 'dirB/f2.txt'), 'B')

    const dstA = path.join(localRoot, 'dstA')
    const dstB = path.join(localRoot, 'dstB')
    const dstAChild = path.join(localRoot, 'dstA', 'child')

    const itemA = configStore.saveSyncItem({
      serverId,
      name: 'Task A',
      remotePath: '/dirA',
      localPath: dstA,
      direction: 'remote-to-local',
      mode: 'copy',
      intervalSec: 10
    })
    const itemB = configStore.saveSyncItem({
      serverId,
      name: 'Task B',
      remotePath: '/dirB',
      localPath: dstB,
      direction: 'remote-to-local',
      mode: 'copy',
      intervalSec: 10
    })
    const itemConflictSame = configStore.saveSyncItem({
      serverId,
      name: 'Task Conflict Same',
      remotePath: '/dirB',
      localPath: dstA,
      direction: 'remote-to-local',
      mode: 'copy',
      intervalSec: 10
    })
    const itemConflictChild = configStore.saveSyncItem({
      serverId,
      name: 'Task Conflict Child',
      remotePath: '/dirB',
      localPath: dstAChild,
      direction: 'remote-to-local',
      mode: 'copy',
      intervalSec: 10
    })

    // Start Task A in continuous mode so it stays active (running -> polling-wait)
    expect(syncEngine.startContinuousSync(itemA.id).ok).toBe(true)
    expect(syncEngine.isItemLocked(itemA.id)).toBe(true)

    // Disjoint Task B can run concurrently
    expect(syncEngine.startSingleSync(itemB.id).ok).toBe(true)

    // Same DST and child DST must be rejected by path conflict mutex
    const sameRes = syncEngine.startSingleSync(itemConflictSame.id)
    expect(sameRes.ok).toBe(false)
    expect(sameRes.error).toMatch(/冲突/)

    const childRes = syncEngine.startSingleSync(itemConflictChild.id)
    expect(childRes.ok).toBe(false)
    expect(childRes.error).toMatch(/冲突/)

    // Wait for both Task B to finish and Task A to enter polling-wait
    await waitForRuntime(syncEngine, itemB.id, (rt) => rt.phase === 'idle')
    await waitForRuntime(syncEngine, itemA.id, (rt) => rt.phase === 'polling-wait')
    expect(syncEngine.isItemLocked(itemA.id)).toBe(true)
    expect(syncEngine.isItemLocked(itemB.id)).toBe(false)

    // Stop Task A -> unlocked
    expect(syncEngine.stopContinuousSync(itemA.id).ok).toBe(true)
    expect(syncEngine.isItemLocked(itemA.id)).toBe(false)
  })

  it('executes continuous sync immediately, polls again after intervalSec, and stops cleanly', async () => {
    const remoteFile = path.join(remoteRoot, 'cont/data.txt')
    writeFileRecursive(remoteFile, 'round-1')
    const dstDir = path.join(localRoot, 'cont-dst')

    const item = configStore.saveSyncItem({
      serverId,
      name: 'Continuous Poll',
      remotePath: '/cont',
      localPath: dstDir,
      direction: 'remote-to-local',
      mode: 'copy',
      intervalSec: 1
    })

    expect(syncEngine.startContinuousSync(item.id).ok).toBe(true)

    // First round completes and enters polling-wait
    const wait1 = await waitForRuntime(syncEngine, item.id, (rt) => rt.phase === 'polling-wait')
    expect(wait1.nextRunAt).toBeGreaterThan(Date.now() - 100)
    expect(fs.readFileSync(path.join(dstDir, 'data.txt'), 'utf8')).toBe('round-1')
    const firstFinishedAt = wait1.lastResult?.finishedAt ?? 0

    // Update remote file; wait for next round (~1s) to complete
    fs.writeFileSync(remoteFile, 'round-2', 'utf8')
    const wait2 = await waitForRuntime(
      syncEngine,
      item.id,
      (rt) => rt.phase === 'polling-wait' && (rt.lastResult?.finishedAt ?? 0) > firstFinishedAt,
      6000
    )
    expect(wait2.lastResult?.status).toBe('success')
    expect(fs.readFileSync(path.join(dstDir, 'data.txt'), 'utf8')).toBe('round-2')

    expect(syncEngine.stopContinuousSync(item.id).ok).toBe(true)
    expect(syncEngine.getRuntimes()[item.id].phase).toBe('idle')
    expect(syncEngine.isItemLocked(item.id)).toBe(false)
  })

  it('suspends active task on unexpected disconnect and auto-resumes upon reconnect', async () => {
    const remoteFile = path.join(remoteRoot, 'resume/info.txt')
    writeFileRecursive(remoteFile, 'before-drop')
    const dstDir = path.join(localRoot, 'resume-dst')

    const item = configStore.saveSyncItem({
      serverId,
      name: 'Resume Task',
      remotePath: '/resume',
      localPath: dstDir,
      direction: 'remote-to-local',
      mode: 'copy',
      intervalSec: 30
    })

    expect(syncEngine.startContinuousSync(item.id).ok).toBe(true)
    const firstWait = await waitForRuntime(syncEngine, item.id, (rt) => rt.phase === 'polling-wait')
    const firstFinishedAt = firstWait.lastResult?.finishedAt ?? 0
    expect(fs.readFileSync(path.join(dstDir, 'info.txt'), 'utf8')).toBe('before-drop')

    // Simulate unexpected server drop
    const suspendedPromise = waitForRuntime(syncEngine, item.id, (rt) => rt.phase === 'suspended')
    mockServer.forceDropConnections()
    await suspendedPromise

    expect(sshManager.getStatus(serverId).state).toBe('interrupted')
    expect(sshManager.getStatus(serverId).suspendedTaskCount).toBeGreaterThanOrEqual(1)

    // Change remote content while disconnected
    fs.writeFileSync(remoteFile, 'after-reconnect', 'utf8')

    // Reconnect server -> suspended task must auto-resume and sync fresh data
    const resumedPromise = waitForRuntime(
      syncEngine,
      item.id,
      (rt) => rt.phase === 'polling-wait' && (rt.lastResult?.finishedAt ?? 0) > firstFinishedAt,
      6000
    )
    const reconnected = await sshManager.connect(serverId)
    expect(reconnected.state).toBe('connected')

    const resumed = await resumedPromise
    expect(resumed.lastResult?.status).toBe('success')
    expect(fs.readFileSync(path.join(dstDir, 'info.txt'), 'utf8')).toBe('after-reconnect')
    expect(sshManager.getStatus(serverId).suspendedTaskCount).toBe(0)

    syncEngine.stopContinuousSync(item.id)
  })
})
