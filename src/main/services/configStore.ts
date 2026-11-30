import { randomUUID } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type {
  AdbSettings,
  SyncEndpoint,
  SyncEndpoints,
  AppConfigData,
  AppLanguage,
  DeleteQuickCommandGroupMode,
  QuickCommandGroup,
  QuickCommandImportResult,
  QuickCommandItem,
  QuickCommandsExportFile,
  SaveQuickCommandGroupInput,
  SaveQuickCommandItemInput,
  SaveServerInput,
  SaveSyncItemInput,
  SaveTerminalPresetInput,
  ServerProfile,
  SyncItem,
  TerminalPreset,
  ThemeMode
} from '@shared/types'
import { syncUsesSsh, validateSyncItemSafety } from '@shared/pathSafety'
import {
  DEFAULT_QUICK_COMMAND_GROUP_ID,
  DEFAULT_QUICK_COMMAND_GROUP_NAME
} from '@shared/quickCommandUtils'

export interface SecretStoreAdapter {
  isAvailable(): boolean
  encrypt(plainText: string): string
  decrypt(cipherText: string): string
}

/**
 * Pure-Node fallback adapter used when running outside Electron (e.g., Vitest).
 * Uses base64 encoding; in the Electron main process, an Electron `safeStorage`
 * adapter is injected instead.
 */
export class Base64FallbackSecretStore implements SecretStoreAdapter {
  isAvailable(): boolean {
    return true
  }

  encrypt(plainText: string): string {
    return Buffer.from(plainText, 'utf8').toString('base64')
  }

  decrypt(cipherText: string): string {
    return Buffer.from(cipherText, 'base64').toString('utf8')
  }
}

const CONFIG_FILENAME = 'nexterm-config.json'
const SECRETS_FILENAME = 'nexterm-secrets.json'
const DEFAULT_TERMINAL_FONT_SIZE = 14
const MIN_TERMINAL_FONT_SIZE = 10
const MAX_TERMINAL_FONT_SIZE = 22

function clampTerminalFontSize(value: unknown, fallback = DEFAULT_TERMINAL_FONT_SIZE): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(MAX_TERMINAL_FONT_SIZE, Math.max(MIN_TERMINAL_FONT_SIZE, Math.round(value)))
}

function normalizeBuiltinEnvVisibility(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  const out: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean') {
      out[k] = v
    }
  }
  return out
}

function createDefaultQuickCommandGroup(): QuickCommandGroup {
  return {
    id: DEFAULT_QUICK_COMMAND_GROUP_ID,
    name: DEFAULT_QUICK_COMMAND_GROUP_NAME,
    scope: 'global',
    collapsed: false,
    order: 0
  }
}

function createDefaultConfig(): AppConfigData {
  return {
    servers: [],
    syncItems: [],
    terminalPresets: [],
    quickCommandGroups: [createDefaultQuickCommandGroup()],
    quickCommandItems: [],
    theme: 'system',
    language: 'en',
    lastSelectedServerId: undefined,
    alwaysOnTop: false,
    defaultTerminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
    builtinEnvVisibility: {}
  }
}

function safeWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify(data, null, 2)
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmpPath, payload, 'utf8')
    try {
      fs.renameSync(tmpPath, filePath)
    } catch {
      // Fallback on Windows if target is transiently locked by antivirus/indexer
      fs.writeFileSync(filePath, payload, 'utf8')
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // Ignore cleanup failure
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath)
      }
    } catch {
      // Ignore cleanup failure
    }
    throw err
  }
}

function safeReadJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback
    const raw = fs.readFileSync(filePath, 'utf8')
    if (!raw.trim()) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export class ConfigStore {
  private readonly baseDir: string
  private readonly configPath: string
  private readonly secretsPath: string
  private readonly secretStore: SecretStoreAdapter
  private data: AppConfigData
  private secrets: Record<string, string>

  constructor(baseDir: string, secretStore?: SecretStoreAdapter) {
    this.baseDir = baseDir
    this.configPath = path.join(baseDir, CONFIG_FILENAME)
    this.secretsPath = path.join(baseDir, SECRETS_FILENAME)
    this.secretStore = secretStore ?? new Base64FallbackSecretStore()
    this.data = this.loadConfig()
    this.ensureDefaultQuickCommandGroup()
    this.secrets = this.loadSecrets()
    this.reconcileSavedPasswordFlags()
  }

  getBaseDir(): string {
    return this.baseDir
  }

  private loadConfig(): AppConfigData {
    const parsed = safeReadJson<Partial<AppConfigData>>(this.configPath, {})
    return {
      servers: Array.isArray(parsed.servers) ? parsed.servers : [],
      syncItems: Array.isArray(parsed.syncItems) ? parsed.syncItems : [],
      terminalPresets: Array.isArray(parsed.terminalPresets) ? parsed.terminalPresets : [],
      quickCommandGroups: Array.isArray(parsed.quickCommandGroups)
        ? parsed.quickCommandGroups
        : [],
      quickCommandItems: Array.isArray(parsed.quickCommandItems) ? parsed.quickCommandItems : [],
      theme:
        parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system'
          ? parsed.theme
          : 'system',
      language: parsed.language === 'zh-CN' ? 'zh-CN' : 'en',
      lastSelectedServerId:
        typeof parsed.lastSelectedServerId === 'string' ? parsed.lastSelectedServerId : undefined,
      alwaysOnTop: Boolean(parsed.alwaysOnTop),
      defaultTerminalFontSize: clampTerminalFontSize(
        parsed.defaultTerminalFontSize,
        DEFAULT_TERMINAL_FONT_SIZE
      ),
      adb: {
        enabled: parsed.adb?.enabled === true,
        manualPath: typeof parsed.adb?.manualPath === 'string' ? parsed.adb.manualPath : ''
      },
      builtinEnvVisibility: normalizeBuiltinEnvVisibility(parsed.builtinEnvVisibility)
    }
  }

  private ensureDefaultQuickCommandGroup(): QuickCommandGroup {
    let defaultGroup = this.data.quickCommandGroups.find(
      (g) => g.id === DEFAULT_QUICK_COMMAND_GROUP_ID
    )
    if (!defaultGroup) {
      defaultGroup = createDefaultQuickCommandGroup()
      this.data.quickCommandGroups.unshift(defaultGroup)
    } else {
      defaultGroup.scope = 'global'
      defaultGroup.serverId = undefined
    }
    return defaultGroup
  }

  private loadSecrets(): Record<string, string> {
    const parsed = safeReadJson<unknown>(this.secretsPath, {})
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') {
          out[k] = v
        }
      }
      return out
    }
    return {}
  }

  private reconcileSavedPasswordFlags(): void {
    for (const server of this.data.servers) {
      server.hasSavedPassword = Boolean(this.secrets[server.id])
    }
  }

  private persistConfig(): void {
    safeWriteJson(this.configPath, this.data)
  }

  private persistSecrets(): void {
    safeWriteJson(this.secretsPath, this.secrets)
  }

  getConfig(): AppConfigData {
    return structuredClone(this.data)
  }

  setAdbSettings(settings: AdbSettings): void {
    const previous = this.data.adb
    this.data.adb = settings
    try {
      this.persistConfig()
    } catch (error) {
      this.data.adb = previous
      throw error
    }
  }

  setTheme(theme: ThemeMode): void {
    this.data.theme = theme
    this.persistConfig()
  }

  setLanguage(language: AppLanguage): void {
    this.data.language = language === 'zh-CN' ? 'zh-CN' : 'en'
    this.persistConfig()
  }

  setLastSelectedServer(serverId: string | undefined): void {
    this.data.lastSelectedServerId = serverId || undefined
    this.persistConfig()
  }

  setAlwaysOnTop(flag: boolean): void {
    this.data.alwaysOnTop = Boolean(flag)
    this.persistConfig()
  }

  setDefaultTerminalFontSize(size: number): void {
    this.data.defaultTerminalFontSize = clampTerminalFontSize(size, DEFAULT_TERMINAL_FONT_SIZE)
    this.persistConfig()
  }

  setBuiltinEnvVisibility(envId: string, visible: boolean): void {
    const id = envId.trim()
    if (!id) return
    if (!this.data.builtinEnvVisibility) {
      this.data.builtinEnvVisibility = {}
    }
    this.data.builtinEnvVisibility[id] = Boolean(visible)
    this.persistConfig()
  }

  getServer(serverId: string): ServerProfile | undefined {
    const found = this.data.servers.find((s) => s.id === serverId)
    return found ? { ...found } : undefined
  }

  saveServer(input: SaveServerInput): ServerProfile {
    const primaryHost = input.primaryHost.trim()
    const username = input.username.trim()
    if (!primaryHost) {
      throw new Error('主主机地址不能为空')
    }
    if (!username) {
      throw new Error('用户名不能为空')
    }

    const existingIndex = input.id
      ? this.data.servers.findIndex((s) => s.id === input.id)
      : -1
    const existing = existingIndex >= 0 ? this.data.servers[existingIndex] : undefined
    const id = existing?.id ?? input.id ?? randomUUID()

    const port =
      Number.isFinite(input.port) && input.port >= 1 && input.port <= 65535
        ? Math.floor(input.port)
        : 22
    const timeoutSec =
      Number.isFinite(input.timeoutSec) && input.timeoutSec >= 1
        ? Math.floor(input.timeoutSec)
        : 3

    let secretsDirty = false
    if (input.clearSavedPassword || !input.rememberPassword) {
      if (id in this.secrets) {
        delete this.secrets[id]
        secretsDirty = true
      }
    } else if (input.rememberPassword && input.password !== undefined && input.password !== '') {
      if (!this.secretStore.isAvailable()) {
        throw new Error('当前系统不支持密码安全加密存储')
      }
      this.secrets[id] = this.secretStore.encrypt(input.password)
      secretsDirty = true
    }

    const hasSavedPassword = Boolean(this.secrets[id])

    const profile: ServerProfile = {
      id,
      name: input.name?.trim() || undefined,
      primaryHost,
      backupHost: input.backupHost?.trim() || undefined,
      macAddress: input.macAddress?.trim() || undefined,
      port,
      timeoutSec,
      username,
      privateKeyPath: input.privateKeyPath?.trim() || undefined,
      rememberPassword: Boolean(input.rememberPassword),
      hasSavedPassword,
      lastConnectedAt: existing?.lastConnectedAt
    }

    if (existingIndex >= 0) {
      this.data.servers[existingIndex] = profile
    } else {
      this.data.servers.push(profile)
    }

    if (secretsDirty) {
      this.persistSecrets()
    }
    this.persistConfig()

    return { ...profile }
  }

  updateServerLastConnected(serverId: string, timestamp: number = Date.now()): void {
    const server = this.data.servers.find((s) => s.id === serverId)
    if (!server) return
    server.lastConnectedAt = timestamp
    this.persistConfig()
  }

  getServerPassword(serverId: string): string | undefined {
    const encrypted = this.secrets[serverId]
    if (!encrypted) return undefined
    try {
      if (!this.secretStore.isAvailable()) return undefined
      return this.secretStore.decrypt(encrypted)
    } catch {
      return undefined
    }
  }

  deleteServer(serverId: string): boolean {
    const before = this.data.servers.length
    this.data.servers = this.data.servers.filter((s) => s.id !== serverId)
    if (this.data.servers.length === before) {
      return false
    }

    this.data.syncItems = this.data.syncItems.filter((item) => !syncUsesSsh(item, serverId))
    this.data.terminalPresets = this.data.terminalPresets.filter(
      (preset) => preset.serverId !== serverId
    )
    const deletedQuickGroupIds = new Set(
      this.data.quickCommandGroups
        .filter((group) => group.scope === 'server' && group.serverId === serverId)
        .map((group) => group.id)
    )
    if (deletedQuickGroupIds.size > 0) {
      this.data.quickCommandGroups = this.data.quickCommandGroups.filter(
        (group) => !deletedQuickGroupIds.has(group.id)
      )
      this.data.quickCommandItems = this.data.quickCommandItems.filter(
        (item) => !deletedQuickGroupIds.has(item.groupId)
      )
    }
    if (this.data.lastSelectedServerId === serverId) {
      this.data.lastSelectedServerId = this.data.servers[0]?.id
    }

    if (serverId in this.secrets) {
      delete this.secrets[serverId]
      this.persistSecrets()
    }
    this.persistConfig()
    return true
  }

  getSyncItem(itemId: string): SyncItem | undefined {
    const found = this.data.syncItems.find((item) => item.id === itemId)
    return found ? { ...found } : undefined
  }

  getSyncItemsByServer(serverId: string): SyncItem[] {
    return this.data.syncItems
      .filter((item) => item.serverId === serverId)
      .map((item) => ({ ...item }))
  }

  private normalizeSyncEndpoint(endpoint: SyncEndpoint): SyncEndpoint {
    if (!endpoint || typeof endpoint.path !== 'string' || !endpoint.path.trim() || /[\x00\r\n]/.test(endpoint.path)) {
      throw new Error('Each endpoint needs a valid path')
    }
    const raw = endpoint.path.trim()
    if (endpoint.kind === 'local') {
      if (!/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(raw) || /^\\\\[.?]\\/.test(raw)) {
        throw new Error('Specify a full Windows path')
      }
      return { kind: 'local', path: path.win32.normalize(raw) }
    }
    if ((endpoint.kind !== 'ssh' && endpoint.kind !== 'adb') || typeof endpoint.deviceId !== 'string' || !endpoint.deviceId.trim()) {
      throw new Error('Select a device for each remote endpoint')
    }
    if (endpoint.kind === 'ssh' && !this.getServer(endpoint.deviceId)) throw new Error('SSH device was not found')
    if (!raw.startsWith('/')) throw new Error('Specify an absolute remote path')
    return { kind: endpoint.kind, deviceId: endpoint.deviceId, path: path.posix.normalize(raw).replace(/\/$/, '') || '/' }
  }

  private normalizeSyncEndpoints(endpoints: SyncEndpoints): SyncEndpoints {
    const source = this.normalizeSyncEndpoint(endpoints.source)
    const target = this.normalizeSyncEndpoint(endpoints.target)
    if (source.kind === 'adb' && target.kind === 'adb') throw new Error('ADB-to-ADB transfer is unavailable in this build')
    if (source.kind === 'local' && target.kind === 'local') {
      const relative = path.win32.relative(source.path, target.path)
      if (!relative || (!relative.startsWith('..\\') && relative !== '..' && !path.win32.isAbsolute(relative))) {
        throw new Error('The target must differ from the source and lie outside its directory')
      }
    }
    if (source.kind === 'ssh' && target.kind === 'ssh' && source.deviceId === target.deviceId &&
      (source.path === target.path || target.path.startsWith(source.path === '/' ? '/' : source.path + '/'))) {
      throw new Error('The target must differ from the source and lie outside its directory')
    }
    return { source, target }
  }

  saveSyncItem(input: SaveSyncItemInput): SyncItem {
    let endpoints = input.endpoints
    if (endpoints) {
      const { source, target } = endpoints
      const ssh = source.kind === 'ssh' && target.kind === 'local' ? source
        : target.kind === 'ssh' && source.kind === 'local' ? target : undefined
      const local = source.kind === 'local' ? source : target.kind === 'local' ? target : undefined
      if (ssh && local) {
        if (!this.getServer(ssh.deviceId)) throw new Error('SSH device was not found')
        input = { ...input, serverId: ssh.deviceId, remotePath: ssh.path, localPath: local.path,
          direction: source.kind === 'ssh' ? 'remote-to-local' : 'local-to-remote' }
        endpoints = undefined
      } else {
        endpoints = this.normalizeSyncEndpoints(endpoints)
        const devices = [endpoints.source, endpoints.target]
        const remote = devices.find((end) => end.kind !== 'local')
        const boundSsh = devices.find((end) => end.kind === 'ssh')
        input = { ...input, mode: 'copy', direction: endpoints.source.kind === 'local' ? 'local-to-remote' : 'remote-to-local',
          serverId: boundSsh?.deviceId ?? (remote ? `adb:${remote.deviceId}` : 'local'),
          remotePath: remote?.path ?? '', localPath: local?.path ?? '' }
      }
    }
    const remotePath = input.remotePath.trim()
    const localPath = input.localPath.trim()
    const safety = validateSyncItemSafety({
      direction: input.direction,
      mode: input.mode,
      remotePath,
      localPath
    })
    if (!endpoints && safety.blocked) {
      throw new Error(safety.reason ?? '同步路径校验未通过')
    }

    const now = Date.now()
    const intervalSec =
      Number.isFinite(input.intervalSec) && input.intervalSec >= 1
        ? Math.floor(input.intervalSec)
        : 30

    const existingIndex = input.id
      ? this.data.syncItems.findIndex((i) => i.id === input.id)
      : -1
    const existing = existingIndex >= 0 ? this.data.syncItems[existingIndex] : undefined

    const item: SyncItem = {
      ...(endpoints ? { endpoints } : {}),
      id: existing?.id ?? input.id ?? randomUUID(),
      serverId: input.serverId,
      name: input.name?.trim() || undefined,
      remotePath,
      localPath,
      direction: input.direction,
      mode: input.mode,
      intervalSec,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    }

    if (existingIndex >= 0) {
      this.data.syncItems[existingIndex] = item
    } else {
      this.data.syncItems.push(item)
    }

    this.persistConfig()
    return { ...item }
  }

  flipSyncDirection(itemId: string): SyncItem {
    const index = this.data.syncItems.findIndex((i) => i.id === itemId)
    if (index < 0) {
      throw new Error('未找到指定的同步项')
    }
    const existing = this.data.syncItems[index]
    if (existing.endpoints) {
      return this.saveSyncItem({ ...existing, endpoints: { source: existing.endpoints.target, target: existing.endpoints.source } })
    }
    const nextDirection =
      existing.direction === 'remote-to-local' ? 'local-to-remote' : 'remote-to-local'

    const safety = validateSyncItemSafety({
      direction: nextDirection,
      mode: existing.mode,
      remotePath: existing.remotePath,
      localPath: existing.localPath
    })
    if (safety.blocked) {
      throw new Error(safety.reason ?? '反转方向后的目标路径命中高危路径拦截')
    }

    const updated: SyncItem = {
      ...existing,
      direction: nextDirection,
      updatedAt: Date.now()
    }
    this.data.syncItems[index] = updated
    this.persistConfig()
    return { ...updated }
  }

  deleteSyncItem(itemId: string): boolean {
    const before = this.data.syncItems.length
    this.data.syncItems = this.data.syncItems.filter((i) => i.id !== itemId)
    if (this.data.syncItems.length === before) {
      return false
    }
    this.persistConfig()
    return true
  }

  getTerminalPreset(presetId: string): TerminalPreset | undefined {
    const found = this.data.terminalPresets.find((p) => p.id === presetId)
    return found ? { ...found } : undefined
  }

  getTerminalPresetsByServer(serverId: string): TerminalPreset[] {
    return this.data.terminalPresets
      .filter((p) => p.serverId === serverId)
      .map((p) => ({ ...p }))
  }

  saveTerminalPreset(input: SaveTerminalPresetInput): TerminalPreset {
    const name = input.name.trim()
    const remotePath = input.remotePath.trim()
    if (!name) {
      throw new Error('预设名称不能为空')
    }
    if (!remotePath) {
      throw new Error('远端工作路径不能为空')
    }

    const existingIndex = input.id
      ? this.data.terminalPresets.findIndex((p) => p.id === input.id)
      : -1
    const existing = existingIndex >= 0 ? this.data.terminalPresets[existingIndex] : undefined
    const id = existing?.id ?? input.id ?? randomUUID()

    if (input.isDefault) {
      for (const preset of this.data.terminalPresets) {
        if (preset.serverId === input.serverId) {
          preset.isDefault = false
        }
      }
    }

    const preset: TerminalPreset = {
      id,
      serverId: input.serverId,
      name,
      remotePath,
      isDefault: Boolean(input.isDefault)
    }

    if (existingIndex >= 0) {
      this.data.terminalPresets[existingIndex] = preset
    } else {
      this.data.terminalPresets.push(preset)
    }

    this.persistConfig()
    return { ...preset }
  }

  deleteTerminalPreset(presetId: string): boolean {
    const before = this.data.terminalPresets.length
    this.data.terminalPresets = this.data.terminalPresets.filter((p) => p.id !== presetId)
    if (this.data.terminalPresets.length === before) {
      return false
    }
    this.persistConfig()
    return true
  }

  setDefaultTerminalPreset(serverId: string, presetId: string | null): TerminalPreset[] {
    for (const preset of this.data.terminalPresets) {
      if (preset.serverId === serverId) {
        preset.isDefault = presetId !== null && preset.id === presetId
      }
    }
    this.persistConfig()
    return this.getTerminalPresetsByServer(serverId)
  }

  saveQuickCommandGroup(input: SaveQuickCommandGroupInput): QuickCommandGroup {
    const name = input.name.trim()
    if (!name) {
      throw new Error('分组名称不能为空')
    }

    const existingIndex = input.id
      ? this.data.quickCommandGroups.findIndex((g) => g.id === input.id)
      : -1
    const existing = existingIndex >= 0 ? this.data.quickCommandGroups[existingIndex] : undefined
    const id = existing?.id ?? input.id ?? randomUUID()

    const isDefaultGroup = id === DEFAULT_QUICK_COMMAND_GROUP_ID
    const scope = isDefaultGroup ? 'global' : input.scope === 'server' ? 'server' : 'global'
    const serverId =
      scope === 'server' ? input.serverId?.trim() || undefined : undefined

    if (scope === 'server' && !serverId) {
      throw new Error('服务器专属分组必须绑定服务器')
    }

    const lowerName = name.toLowerCase()
    const duplicate = this.data.quickCommandGroups.find(
      (g) =>
        g.id !== id &&
        g.scope === scope &&
        (g.serverId ?? undefined) === serverId &&
        g.name.trim().toLowerCase() === lowerName
    )
    if (duplicate) {
      throw new Error(`同一作用域下已存在同名分组「${name}」`)
    }

    const maxOrder = this.data.quickCommandGroups.reduce(
      (max, g) => Math.max(max, g.order),
      0
    )

    const envType = input.envType ?? existing?.envType ?? 'all'
    const group: QuickCommandGroup = {
      id,
      name,
      scope,
      ...(serverId ? { serverId } : {}),
      envType,
      collapsed: existing?.collapsed ?? false,
      order: existing ? existing.order : maxOrder + 1
    }

    if (existingIndex >= 0) {
      this.data.quickCommandGroups[existingIndex] = group
    } else {
      this.data.quickCommandGroups.push(group)
    }

    this.persistConfig()
    return { ...group }
  }

  deleteQuickCommandGroup(
    groupId: string,
    mode: DeleteQuickCommandGroupMode
  ): { groups: QuickCommandGroup[]; items: QuickCommandItem[] } {
    if (groupId === DEFAULT_QUICK_COMMAND_GROUP_ID) {
      throw new Error('内置默认分组不可删除')
    }

    const exists = this.data.quickCommandGroups.some((g) => g.id === groupId)
    if (!exists) {
      throw new Error('未找到指定的快捷命令分组')
    }

    if (mode === 'move-to-default') {
      this.ensureDefaultQuickCommandGroup()
      let nextOrder = this.data.quickCommandItems
        .filter((item) => item.groupId === DEFAULT_QUICK_COMMAND_GROUP_ID)
        .reduce((max, item) => Math.max(max, item.order), 0)
      for (const item of this.data.quickCommandItems) {
        if (item.groupId === groupId) {
          item.groupId = DEFAULT_QUICK_COMMAND_GROUP_ID
          nextOrder += 1
          item.order = nextOrder
        }
      }
    } else {
      this.data.quickCommandItems = this.data.quickCommandItems.filter(
        (item) => item.groupId !== groupId
      )
    }

    this.data.quickCommandGroups = this.data.quickCommandGroups.filter((g) => g.id !== groupId)
    this.persistConfig()

    return {
      groups: structuredClone(this.data.quickCommandGroups),
      items: structuredClone(this.data.quickCommandItems)
    }
  }

  toggleQuickCommandGroupCollapse(groupId: string, collapsed: boolean): void {
    const group = this.data.quickCommandGroups.find((g) => g.id === groupId)
    if (!group) return
    group.collapsed = Boolean(collapsed)
    this.persistConfig()
  }

  saveQuickCommandItem(input: SaveQuickCommandItemInput): QuickCommandItem {
    const name = input.name.trim()
    if (!name) {
      throw new Error('命令名称不能为空')
    }
    if (!input.command || !input.command.trim()) {
      throw new Error('命令内容不能为空')
    }

    const groupExists = this.data.quickCommandGroups.some((g) => g.id === input.groupId)
    if (!groupExists) {
      throw new Error('所属快捷命令分组不存在')
    }

    const existingIndex = input.id
      ? this.data.quickCommandItems.findIndex((item) => item.id === input.id)
      : -1
    const existing = existingIndex >= 0 ? this.data.quickCommandItems[existingIndex] : undefined
    const id = existing?.id ?? input.id ?? randomUUID()

    let order: number
    if (existing && existing.groupId === input.groupId) {
      order = existing.order
    } else {
      const maxOrder = this.data.quickCommandItems
        .filter((item) => item.groupId === input.groupId)
        .reduce((max, item) => Math.max(max, item.order), 0)
      order = maxOrder + 1
    }

    const envType = input.envType === null ? undefined : input.envType ?? existing?.envType
    const item: QuickCommandItem = {
      id,
      groupId: input.groupId,
      name,
      command: input.command,
      confirmBeforeRun: Boolean(input.confirmBeforeRun),
      description: input.description?.trim() || undefined,
      ...(envType ? { envType } : {}),
      order
    }

    if (existingIndex >= 0) {
      this.data.quickCommandItems[existingIndex] = item
    } else {
      this.data.quickCommandItems.push(item)
    }

    this.persistConfig()
    return { ...item }
  }

  deleteQuickCommandItem(itemId: string): boolean {
    const before = this.data.quickCommandItems.length
    this.data.quickCommandItems = this.data.quickCommandItems.filter((item) => item.id !== itemId)
    if (this.data.quickCommandItems.length === before) {
      return false
    }
    this.persistConfig()
    return true
  }

  buildQuickCommandsExport(groupIds: string[], appVersion?: string): QuickCommandsExportFile {
    const selectedIds = new Set(groupIds)
    const selectedGroups = this.data.quickCommandGroups
      .filter((g) => selectedIds.has(g.id))
      .sort((a, b) => a.order - b.order)

    if (selectedGroups.length === 0) {
      throw new Error('请至少选择一个要导出的分组')
    }

    return {
      schemaVersion: 1,
      app: 'NexTerm',
      ...(appVersion ? { appVersion } : {}),
      exportedAt: new Date().toISOString(),
      groups: selectedGroups.map((group) => ({
        name: group.name,
        scope: group.scope,
        envType: group.envType ?? 'all',
        commands: this.data.quickCommandItems
          .filter((item) => item.groupId === group.id)
          .sort((a, b) => a.order - b.order)
          .map((item) => ({
            name: item.name,
            command: item.command,
            confirmBeforeRun: Boolean(item.confirmBeforeRun),
            ...(item.envType ? { envType: item.envType } : {}),
            ...(item.description ? { description: item.description } : {})
          }))
      }))
    }
  }

  importQuickCommandsData(
    exportData: QuickCommandsExportFile,
    options: { serverId?: string; mapServerScopeTo: 'current' | 'global' }
  ): QuickCommandImportResult & { groups: QuickCommandGroup[]; items: QuickCommandItem[] } {
    this.ensureDefaultQuickCommandGroup()

    let addedGroups = 0
    let addedCommands = 0
    let skippedCommands = 0

    const normalizeForDedup = (cmd: string): string => cmd.replace(/\r\n/g, '\n').trim()
    let maxGroupOrder = this.data.quickCommandGroups.reduce(
      (max, g) => Math.max(max, g.order),
      0
    )

    for (const incomingGroup of exportData.groups) {
      const targetScope =
        incomingGroup.scope === 'server' &&
        options.mapServerScopeTo === 'current' &&
        options.serverId
          ? 'server'
          : 'global'
      const targetServerId = targetScope === 'server' ? options.serverId : undefined

      const groupName = incomingGroup.name.trim()
      const lowerGroupName = groupName.toLowerCase()

      let targetGroup = this.data.quickCommandGroups.find(
        (existing) =>
          existing.name.trim().toLowerCase() === lowerGroupName &&
          existing.scope === targetScope &&
          (existing.serverId ?? undefined) === targetServerId
      )

      const incomingEnvType = incomingGroup.envType ?? 'all'
      if (!targetGroup) {
        maxGroupOrder += 1
        targetGroup = {
          id: randomUUID(),
          name: groupName,
          scope: targetScope,
          ...(targetServerId ? { serverId: targetServerId } : {}),
          envType: incomingEnvType,
          collapsed: false,
          order: maxGroupOrder
        }
        this.data.quickCommandGroups.push(targetGroup)
        addedGroups += 1
      } else if (!targetGroup.envType) {
        targetGroup.envType = incomingEnvType
      }

      let maxItemOrder = this.data.quickCommandItems
        .filter((item) => item.groupId === targetGroup!.id)
        .reduce((max, item) => Math.max(max, item.order), 0)

      for (const incomingCmd of incomingGroup.commands) {
        const cmdName = incomingCmd.name.trim()
        const normalizedCmd = normalizeForDedup(incomingCmd.command)
        const isDuplicate = this.data.quickCommandItems.some(
          (item) =>
            item.groupId === targetGroup!.id &&
            item.name.trim() === cmdName &&
            normalizeForDedup(item.command) === normalizedCmd
        )
        if (isDuplicate) {
          skippedCommands += 1
          continue
        }

        const commandEnv = incomingCmd.envType ?? (incomingEnvType !== (targetGroup.envType ?? 'all') ? incomingEnvType : undefined)
        maxItemOrder += 1
        this.data.quickCommandItems.push({
          ...(commandEnv ? { envType: commandEnv } : {}),
          id: randomUUID(),
          groupId: targetGroup.id,
          name: cmdName,
          command: incomingCmd.command,
          confirmBeforeRun: Boolean(incomingCmd.confirmBeforeRun),
          description: incomingCmd.description?.trim() || undefined,
          order: maxItemOrder
        })
        addedCommands += 1
      }
    }

    this.persistConfig()

    return {
      addedGroups,
      addedCommands,
      skippedCommands,
      groups: structuredClone(this.data.quickCommandGroups),
      items: structuredClone(this.data.quickCommandItems)
    }
  }

  detectDefaultPrivateKey(): string | null {
    const sshDir = path.join(os.homedir(), '.ssh')
    const candidates = ['id_ed25519', 'id_rsa']
    for (const filename of candidates) {
      const candidatePath = path.join(sshDir, filename)
      try {
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
          return candidatePath
        }
      } catch {
        // Ignore permission/stat errors
      }
    }
    return null
  }
}

export { createDefaultConfig }
