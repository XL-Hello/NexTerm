import { spawn, type ChildProcess } from 'child_process'
import { EventEmitter } from 'events'
import type { ActionResult, MacLookupMatch, MacLookupProgress, MacLookupResult } from '@shared/types'

const MAC_DELIMITED_RE = /^(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}$/
const MAC_PLAIN_RE = /^[0-9a-fA-F]{12}$/

/**
 * Validates and normalizes a MAC address (supports `14:78:30:1e:46:86`,
 * `14-78-30-1e-46-86`, `1478301e4686`) into 12 uppercase hex characters.
 * Returns null if invalid.
 */
export function normalizeMacAddress(raw: string): string | null {
  const trimmed = raw.trim()
  if (!MAC_DELIMITED_RE.test(trimmed) && !MAC_PLAIN_RE.test(trimmed)) {
    return null
  }
  return trimmed.replace(/[:-]/g, '').toUpperCase()
}

export function formatMacColon(normalized12Hex: string): string {
  const clean = normalized12Hex.replace(/[:-]/g, '').toUpperCase()
  if (clean.length !== 12) return normalized12Hex
  return clean.match(/.{2}/g)!.join(':')
}

export function ipv4ToNumber(ip: string): number {
  const parts = ip.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`无效的 IPv4 地址：${ip}`)
  }
  return ((parts[0] * 16777216) + (parts[1] * 65536) + (parts[2] * 256) + parts[3]) >>> 0
}

export function numberToIpv4(num: number): string {
  return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`
}

/**
 * Expands CIDR subnets into sorted IPv4 target addresses, mirroring find_mac.ps1:
 * skips subnets with host count > maxHosts, excludes local IPs.
 */
export function expandCidrsToTargets(
  cidrs: string[],
  localIps: string[],
  maxHosts = 4096
): { targets: string[]; skippedCidrs: string[] } {
  const localSet = new Set(localIps)
  const addressSet = new Set<string>()
  const skippedCidrs: string[] = []

  for (const cidr of cidrs) {
    const match = cidr.trim().match(/^([^/]+)\/(\d{1,2})$/)
    if (!match) continue
    const prefix = Number(match[2])
    if (prefix < 0 || prefix > 32) continue

    const addrNum = ipv4ToNumber(match[1])
    const size = Math.pow(2, 32 - prefix)
    const network = Math.floor(addrNum / size) * size
    let first = network
    let last = network + size - 1
    if (prefix <= 30) {
      first += 1
      last -= 1
    }
    const hostCount = last - first + 1
    if (hostCount > maxHosts) {
      skippedCidrs.push(cidr)
      continue
    }

    for (let v = first; v <= last; v++) {
      const ip = numberToIpv4(v)
      if (!localSet.has(ip)) {
        addressSet.add(ip)
      }
      if (addressSet.size >= maxHosts) {
        break
      }
    }
  }

  const targets = Array.from(addressSet).sort((a, b) => ipv4ToNumber(a) - ipv4ToNumber(b))
  return { targets, skippedCidrs }
}

export interface MacLookupRunnerContext {
  normalizedMac: string
  displayMac: string
  concurrency: number
  timeoutMs: number
  maxHosts: number
  onProgress: (progress: MacLookupProgress) => void
  signal: AbortSignal
}

export type MacLookupRunner = (ctx: MacLookupRunnerContext) => Promise<ActionResult<MacLookupResult>>

function buildPowerShellScript(
  normalizedMac: string,
  displayMac: string,
  concurrency: number,
  timeoutMs: number,
  maxHosts: number
): string {
  return `
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

$targetMac = '${normalizedMac}'
$displayMac = '${displayMac}'
$Concurrency = ${concurrency}
$TimeoutMs = ${timeoutMs}
$MaxHosts = ${maxHosts}
$timer = [Diagnostics.Stopwatch]::StartNew()

function Emit-Json([string]$tag, $obj) {
  $json = ($obj | ConvertTo-Json -Compress -Depth 4)
  Write-Output ("__NEXTERM_" + $tag + "__" + $json)
}

function ConvertTo-IPv4Number([string]$Address) {
  $parsed = [Net.IPAddress]::Parse($Address)
  $bytes = $parsed.GetAddressBytes()
  return ([long]$bytes[0] * 16777216 + [long]$bytes[1] * 65536 + [long]$bytes[2] * 256 + $bytes[3])
}

function ConvertFrom-IPv4Number([long]$Value) {
  return '{0}.{1}.{2}.{3}' -f (($Value -shr 24) -band 255), (($Value -shr 16) -band 255), (($Value -shr 8) -band 255), ($Value -band 255)
}

function Query-Neighbors {
  $neighbors = @(Get-NetNeighbor -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
    ($_.LinkLayerAddress -replace '[:-]', '').ToUpperInvariant() -eq $targetMac -and
    $_.State -notin @('Unreachable', 'Incomplete')
  })
  $out = @()
  foreach ($n in $neighbors) {
    $out += [pscustomobject]@{
      ip = [string]$n.IPAddress
      mac = $displayMac
      interfaceIndex = [int]$n.InterfaceIndex
      interfaceAlias = [string]$n.InterfaceAlias
      state = [string]$n.State
    }
  }
  return ,$out
}

try {
  Emit-Json 'PROGRESS' @{ stage = 'cache'; message = '正在查询本机 ARP 缓存...'; percent = 5 }
  $cacheMatches = Query-Neighbors
  if ($cacheMatches.Count -gt 0) {
    Emit-Json 'PROGRESS' @{ stage = 'done'; message = '已从本机 ARP 缓存命中'; percent = 100 }
    Emit-Json 'RESULT' @{
      mac = $displayMac
      matches = @($cacheMatches)
      fromCache = $true
      elapsedMs = [int]$timer.ElapsedMilliseconds
      scannedHosts = 0
    }
    exit 0
  }

  Emit-Json 'PROGRESS' @{ stage = 'discover'; message = '正在发现已连接的物理网卡网段...'; percent = 12 }
  $localAddresses = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
    $_.AddressState -eq 'Preferred' -and $_.IPAddress -ne '127.0.0.1'
  })
  $upInterfaces = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | Where-Object {
    $_.Status -eq 'Up' -and $_.InterfaceType -in @(6, 71)
  } | Select-Object -ExpandProperty ifIndex)

  $subnets = @($localAddresses | Where-Object { $_.InterfaceIndex -in $upInterfaces } | ForEach-Object {
    '{0}/{1}' -f $_.IPAddress, $_.PrefixLength
  })
  if ($subnets.Count -eq 0) {
    Emit-Json 'ERROR' @{ message = '未发现已连接的物理有线或 Wi-Fi IPv4 网段，请检查网络连接' }
    exit 1
  }

  $addresses = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($cidr in $subnets) {
    if ($cidr -notmatch '^([^/]+)/(\\d{1,2})$') { continue }
    $addr = ConvertTo-IPv4Number $Matches[1]
    $prefix = [int]$Matches[2]
    if ($prefix -gt 32) { continue }
    $size = [long][Math]::Pow(2, 32 - $prefix)
    $network = [long]([Math]::Floor($addr / $size) * $size)
    $first = $network
    $last = $network + $size - 1
    if ($prefix -le 30) { $first++; $last-- }
    if (($last - $first + 1) -gt $MaxHosts) { continue }
    for ($v = $first; $v -le $last; $v++) {
      [void]$addresses.Add((ConvertFrom-IPv4Number $v))
      if ($addresses.Count -ge $MaxHosts) { break }
    }
  }
  foreach ($local in $localAddresses) { [void]$addresses.Remove($local.IPAddress) }
  $targets = @($addresses | Sort-Object { ConvertTo-IPv4Number $_ })
  if ($targets.Count -eq 0) {
    Emit-Json 'ERROR' @{ message = '当前物理网卡网段超过扫描上限或无可扫描主机' }
    exit 1
  }

  $total = $targets.Count
  Emit-Json 'PROGRESS' @{
    stage = 'scan'
    message = ("正在扫描物理网卡网段 (0/{0})..." -f $total)
    percent = 15
    scanned = 0
    total = $total
  }

  for ($offset = 0; $offset -lt $total; $offset += $Concurrency) {
    $pending = New-Object System.Collections.Generic.List[object]
    $end = [Math]::Min($offset + $Concurrency, $total)
    try {
      for ($i = $offset; $i -lt $end; $i++) {
        $ping = New-Object Net.NetworkInformation.Ping
        try {
          $task = $ping.SendPingAsync([string]$targets[$i], $TimeoutMs)
          $pending.Add([pscustomobject]@{ Ping = $ping; Task = $task })
        } catch {
          $ping.Dispose()
        }
      }
      foreach ($item in $pending) {
        try { [void]$item.Task.GetAwaiter().GetResult() } catch { }
      }
    } finally {
      foreach ($item in $pending) { $item.Ping.Dispose() }
    }

    $found = Query-Neighbors
    if ($found.Count -gt 0) {
      Emit-Json 'PROGRESS' @{
        stage = 'done'
        message = ("已找到目标设备 ({0}/{1})" -f $end, $total)
        percent = 100
        scanned = $end
        total = $total
      }
      Emit-Json 'RESULT' @{
        mac = $displayMac
        matches = @($found)
        fromCache = $false
        elapsedMs = [int]$timer.ElapsedMilliseconds
        scannedHosts = $end
      }
      exit 0
    }

    $pct = [int](15 + [Math]::Floor(80 * ($end / [Math]::Max(1, $total))))
    Emit-Json 'PROGRESS' @{
      stage = 'scan'
      message = ("正在扫描物理网卡网段 ({0}/{1})..." -f $end, $total)
      percent = $pct
      scanned = $end
      total = $total
    }
  }

  Emit-Json 'PROGRESS' @{ stage = 'done'; message = '扫描完成，未命中目标 MAC'; percent = 100; scanned = $total; total = $total }
  Emit-Json 'RESULT' @{
    mac = $displayMac
    matches = @()
    fromCache = $false
    elapsedMs = [int]$timer.ElapsedMilliseconds
    scannedHosts = $total
  }
  exit 0
} catch {
  Emit-Json 'ERROR' @{ message = $_.Exception.Message }
  exit 2
}
`
}

function createWindowsPowerShellRunner(): MacLookupRunner {
  return (ctx: MacLookupRunnerContext): Promise<ActionResult<MacLookupResult>> => {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') {
        resolve({ ok: false, error: '当前系统不支持 Windows 局域网 MAC 反查' })
        return
      }

      const script = buildPowerShellScript(
        ctx.normalizedMac,
        ctx.displayMac,
        ctx.concurrency,
        ctx.timeoutMs,
        ctx.maxHosts
      )
      // Use UTF-16LE Base64 -EncodedCommand to avoid any shell escaping or encoding issues
      const encodedCommand = Buffer.from(script, 'utf16le').toString('base64')

      let settled = false
      let parsedResult: MacLookupResult | null = null
      let parsedError: string | null = null
      let stderrBuf = ''
      let stdoutRemainder = ''

      const child: ChildProcess = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCommand],
        { windowsHide: true }
      )

      const finish = (res: ActionResult<MacLookupResult>) => {
        if (settled) return
        settled = true
        ctx.signal.removeEventListener('abort', onAbort)
        resolve(res)
      }

      const onAbort = () => {
        try {
          child.kill()
        } catch {
          // Ignore kill failure
        }
        finish({ ok: false, error: '已取消查询' })
      }

      if (ctx.signal.aborted) {
        onAbort()
        return
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      const handleLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed) return
        if (trimmed.startsWith('__NEXTERM_PROGRESS__')) {
          try {
            const payload = JSON.parse(trimmed.slice('__NEXTERM_PROGRESS__'.length)) as MacLookupProgress
            ctx.onProgress(payload)
          } catch {
            // Ignore malformed progress line
          }
          return
        }
        if (trimmed.startsWith('__NEXTERM_RESULT__')) {
          try {
            const raw = JSON.parse(trimmed.slice('__NEXTERM_RESULT__'.length)) as {
              mac: string
              matches: MacLookupMatch | MacLookupMatch[]
              fromCache: boolean
              elapsedMs: number
              scannedHosts: number
            }
            const matches = Array.isArray(raw.matches)
              ? raw.matches
              : raw.matches
                ? [raw.matches]
                : []
            parsedResult = {
              mac: raw.mac,
              matches,
              fromCache: Boolean(raw.fromCache),
              elapsedMs: Number(raw.elapsedMs) || 0,
              scannedHosts: Number(raw.scannedHosts) || 0
            }
          } catch {
            // Ignore malformed result line
          }
          return
        }
        if (trimmed.startsWith('__NEXTERM_ERROR__')) {
          try {
            const raw = JSON.parse(trimmed.slice('__NEXTERM_ERROR__'.length)) as { message?: string }
            parsedError = raw.message || '局域网扫描失败'
          } catch {
            parsedError = '局域网扫描失败'
          }
        }
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutRemainder += chunk.toString('utf8')
        const lines = stdoutRemainder.split(/\r?\n/)
        stdoutRemainder = lines.pop() ?? ''
        for (const line of lines) {
          handleLine(line)
        }
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8')
      })

      child.on('error', (err) => {
        finish({ ok: false, error: `启动扫描进程失败：${err.message}` })
      })

      child.on('close', () => {
        if (stdoutRemainder) {
          handleLine(stdoutRemainder)
        }
        if (ctx.signal.aborted) {
          finish({ ok: false, error: '已取消查询' })
          return
        }
        if (parsedError) {
          finish({ ok: false, error: parsedError })
          return
        }
        if (parsedResult) {
          if (parsedResult.matches.length === 0) {
            const sec = (parsedResult.elapsedMs / 1000).toFixed(2)
            finish({
              ok: false,
              data: parsedResult,
              error: `未在当前局域网二层网段找到目标 MAC，耗时 ${sec}s，请确认设备在线且与本机处于同一局域网`
            })
            return
          }
          finish({ ok: true, data: parsedResult })
          return
        }
        finish({
          ok: false,
          error: stderrBuf.trim() || '局域网 MAC 反查未返回结果'
        })
      })
    })
  }
}

export class MacLookupService extends EventEmitter {
  private readonly runner: MacLookupRunner
  private activeController: AbortController | null = null

  constructor(runner?: MacLookupRunner) {
    super()
    this.runner = runner ?? createWindowsPowerShellRunner()
  }

  async findIpByMac(
    mac: string,
    options?: { concurrency?: number; timeoutMs?: number; maxHosts?: number }
  ): Promise<ActionResult<MacLookupResult>> {
    const normalized = normalizeMacAddress(mac)
    if (!normalized) {
      return {
        ok: false,
        error: 'MAC 地址格式无效，支持 14:78:30:1e:46:86、14-78-30-1e-46-86 或 1478301e4686'
      }
    }

    // Cancel any previous in-flight lookup before starting a new one
    this.cancel()

    const controller = new AbortController()
    this.activeController = controller
    const displayMac = formatMacColon(normalized)

    try {
      return await this.runner({
        normalizedMac: normalized,
        displayMac,
        concurrency: options?.concurrency ?? 64,
        timeoutMs: options?.timeoutMs ?? 300,
        maxHosts: options?.maxHosts ?? 4096,
        signal: controller.signal,
        onProgress: (progress) => {
          if (!controller.signal.aborted) {
            this.emit('progress', progress)
          }
        }
      })
    } finally {
      if (this.activeController === controller) {
        this.activeController = null
      }
    }
  }

  cancel(): void {
    if (this.activeController) {
      this.activeController.abort()
      this.activeController = null
    }
  }

  dispose(): void {
    this.cancel()
  }
}
