import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { stat } from 'node:fs/promises'
import { win32 as path } from 'node:path'
import type { AdbDevice, AdbSettings, AdbStatus } from '@shared/types'

export type AdbRunner = (
  executable: string,
  args: string[],
  signal: AbortSignal,
  timeout?: number
) => Promise<string>

const runAdb: AdbRunner = (executable, args, signal, timeout) =>
  new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let failure: unknown
    let bytes = 0
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const stop = (reason: unknown) => {
      failure ??= reason
      child.kill()
    }
    const onAbort = () => stop(signal.reason)
    const capture = (parts: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 8 * 1024 * 1024) stop(new Error('ADB output exceeded the buffer limit'))
      else parts.push(chunk)
    }
    const clock = timeout ? setTimeout(() => stop(new Error('ADB command timed out')), timeout) : undefined
    child.stdout.on('data', capture(stdout))
    child.stderr.on('data', capture(stderr))
    child.on('error', (error) => { failure ??= error })
    signal.addEventListener('abort', onAbort, { once: true })
    child.on('close', (code) => {
      clearTimeout(clock)
      signal.removeEventListener('abort', onAbort)
      if (failure) reject(failure)
      else if (code !== 0) reject(new Error(Buffer.concat(stderr).toString('utf8').trim() || 'ADB exited with code ' + code))
      else resolve(Buffer.concat(stdout).toString('utf8'))
    })
  })

export function parseAdbDevices(output: string): AdbDevice[] {
  const lines = output.split(/\r?\n/)
  const header = lines.findIndex((line) => line.trim() === 'List of devices attached')
  if (header < 0) throw new Error('Unexpected output from adb devices')
  return lines.slice(header + 1).flatMap((line) => {
    const [serial, state] = line.trim().split(/\s+/)
    if (!serial || !state || serial.startsWith('*')) return []
    return [{ serial, state: state === 'no' ? 'no permissions' : state }]
  })
}

export function quoteAndroidPath(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

function adbCandidates(env: NodeJS.ProcessEnv): string[] {
  const sdkDirectories = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT,
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Android', 'Sdk')]
  return [...new Set([
    ...(env.PATH ?? env.Path ?? '').split(';').map((dir) => path.join(dir.replace(/^"|"$/g, ''), 'adb.exe')),
    ...sdkDirectories.flatMap((dir) => dir ? [path.join(dir, 'platform-tools', 'adb.exe')] : [])
  ].filter((candidate) => path.isAbsolute(candidate)))]
}

export class AdbService extends EventEmitter {
  private status: AdbStatus
  private lifetime = new AbortController()
  private detection?: Promise<AdbStatus>
  private refresh?: Promise<AdbStatus>
  private timer?: ReturnType<typeof setInterval>

  constructor(
    settings: AdbSettings = { enabled: false, manualPath: '' },
    private readonly run: AdbRunner = runAdb,
    private readonly candidates = () => adbCandidates(process.env),
    private readonly exists = async (file: string) => (await stat(file).catch(() => null))?.isFile() === true
  ) {
    super()
    this.status = { ...settings, devices: [], refreshing: false }
  }

  getStatus(): AdbStatus {
    return { ...this.status, devices: this.status.devices.map((device) => ({ ...device })) }
  }

  private update(change: Partial<AdbStatus>): void {
    this.status = { ...this.status, ...change }
    this.emit('status', this.getStatus())
  }

  setSettings(settings: AdbSettings): Promise<AdbStatus> {
    const changed = settings.enabled !== this.status.enabled || settings.manualPath !== this.status.manualPath
    if (!changed) return this.detect()
    this.reset()
    this.update({ ...settings, executable: undefined, version: undefined, detectionError: undefined,
      queryError: undefined, devices: [], refreshing: false })
    return this.detect()
  }

  private reset(): void {
    this.lifetime.abort()
    this.lifetime = new AbortController()
    clearInterval(this.timer)
    this.timer = undefined
    this.detection = undefined
    this.refresh = undefined
    this.emit('reset')
  }

  detect(): Promise<AdbStatus> {
    if (!this.status.enabled) return Promise.resolve(this.getStatus())
    if (this.detection) return this.detection
    const signal = this.lifetime.signal
    const pending = this.findExecutable(signal).finally(() => {
      if (!signal.aborted) this.detection = undefined
    })
    this.detection = pending
    return pending
  }

  private async findExecutable(signal: AbortSignal): Promise<AdbStatus> {
    const manualPath = this.status.manualPath
    const candidates = manualPath ? [manualPath] : this.candidates()
    let detectionError = manualPath ? 'The specified adb.exe could not be found' : 'adb.exe was not found'
    for (const executable of candidates) {
      if (signal.aborted) return this.getStatus()
      if (!path.isAbsolute(executable) || path.parse(executable).root.length <= 1 || path.basename(executable).toLowerCase() !== 'adb.exe') {
        detectionError = 'Enter the full path to adb.exe'
        continue
      }
      if (!await this.exists(executable)) continue
      try {
        const stdout = await this.run(executable, ['version'], signal, 5000)
        if (signal.aborted) return this.getStatus()
        const version = stdout.match(/^Android Debug Bridge version (.+)$/m)?.[1]?.trim()
        if (!version) throw new Error('Unexpected version response')
        const platformToolsVersion = stdout.match(/^Version (.+)$/m)?.[1]?.trim()
        this.update({ executable, version: platformToolsVersion ? `${version} (${platformToolsVersion})` : version,
          detectionError: undefined })
        if (!this.timer) {
          this.timer = setInterval(() => void this.refreshDevices(false), 3000)
          this.timer.unref()
        }
        return this.refreshDevices()
      } catch (error) {
        detectionError = `Could not read the ADB version: ${String(error)}`
      }
    }
    if (!signal.aborted) {
      if (this.status.executable) {
        this.reset()
      }
      this.update({ executable: undefined, version: undefined, detectionError, refreshing: false })
    }
    return this.getStatus()
  }

  refreshDevices(showProgress = true): Promise<AdbStatus> {
    if (!this.status.executable) return Promise.resolve(this.getStatus())
    if (this.refresh) {
      if (showProgress && !this.status.refreshing) this.update({ refreshing: true })
      return this.refresh
    }
    const signal = this.lifetime.signal
    const executable = this.status.executable
    if (showProgress) this.update({ refreshing: true })
    this.refresh = this.run(executable, ['devices'], signal, 8000)
      .then((output) => {
        if (!signal.aborted) {
          const devices = parseAdbDevices(output)
          this.update({ devices, queryError: undefined })
          this.emit('devices', devices)
        }
      })
      .catch((error) => {
        if (!signal.aborted) this.update({ queryError: String(error) })
      })
      .then(() => {
        if (!signal.aborted) {
          this.refresh = undefined
          this.update({ refreshing: false })
        }
        return this.getStatus()
      })
    return this.refresh
  }

  getLifetimeSignal(): AbortSignal {
    return this.lifetime.signal
  }

  async requireDevice(serial: string, signal?: AbortSignal): Promise<string> {
    const executable = this.getExecutable()
    const taskSignal = this.taskSignal(signal)
    taskSignal.throwIfAborted()
    const state = (await this.run(executable, ['-s', serial, 'get-state'], taskSignal, 6000)).trim()
    taskSignal.throwIfAborted()
    if (state !== 'device') throw new Error(`ADB device ${serial}: ${state || 'offline'}`)
    return executable
  }

  private getExecutable(): string {
    if (!this.status.enabled || !this.status.executable) throw new Error('ADB is disabled or unavailable')
    return this.status.executable
  }

  private taskSignal(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([this.lifetime.signal, signal]) : this.lifetime.signal
  }

  runOnDevice(serial: string, args: string[], signal?: AbortSignal, timeout?: number): Promise<string> {
    return this.run(this.getExecutable(), ['-s', serial, ...args], this.taskSignal(signal), timeout)
  }

  dispose(): void {
    this.reset()
  }
}
