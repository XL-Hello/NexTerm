import { useMemo, useState } from 'react'
import {
  Cpu,
  FolderCog,
  Loader2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  Terminal,
  Trash2,
  Unplug,
  X,
  XCircle
} from 'lucide-react'
import type {
  AdbStatus,
  BuiltinEnvInfo,
  ServerProfile,
  ServerRuntimeStatus,
  TerminalPreset,
  TerminalTabInfo
} from '@shared/types'
import { getServerDisplayName } from '@shared/pathSafety'
import { useI18n } from '../i18n'

type DeviceTypeFilter = 'all' | 'builtin' | 'ssh' | 'adb'

interface DevicesViewProps {
  servers: ServerProfile[]
  builtinEnvs: BuiltinEnvInfo[]
  adb: AdbStatus
  onRefreshAdb: () => void
  serverStatuses: Record<string, ServerRuntimeStatus>
  terminalTabsByServer: Record<string, TerminalTabInfo[]>
  terminalPresets: TerminalPreset[]
  onConnectServer: (serverId: string) => void
  onCancelConnect: (serverId: string) => void
  onDisconnectServer: (serverId: string) => void
  onManageLocalSsh: () => void
  onOpenAddServer: () => void
  onOpenEditServer: (server: ServerProfile) => void
  onRequestDeleteServer: (server: ServerProfile) => void
  onOpenPresetsModal: (targetId: string) => void
  onToggleBuiltinVisibility: (envId: string, visible: boolean) => void
}

function StatusDot({ state }: { state?: ServerRuntimeStatus['state'] }): React.JSX.Element {
  const { t } = useI18n()
  if (state === 'connected') {
    return (
      <span
        className="inline-block h-2 w-2 rounded-full bg-status-success-fg shrink-0"
        title={t('devices.ready')}
      />
    )
  }
  if (state === 'connecting') {
    return (
      <span
        className="inline-block h-2 w-2 rounded-full bg-status-warning-fg animate-fluent-pulse shrink-0"
        title={t('devices.connecting')}
      />
    )
  }
  if (state === 'interrupted') {
    return (
      <span
        className="inline-block h-2 w-2 rounded-full bg-status-danger-fg shrink-0"
        title={t('devices.reconnect')}
      />
    )
  }
  return (
    <span
      className="inline-block h-2 w-2 rounded-full bg-fg-muted shrink-0"
      title={t('devices.connect')}
    />
  )
}

export function DevicesView({
  servers,
  builtinEnvs,
  adb,
  onRefreshAdb,
  serverStatuses,
  terminalTabsByServer,
  terminalPresets,
  onConnectServer,
  onCancelConnect,
  onDisconnectServer,
  onManageLocalSsh,
  onOpenAddServer,
  onOpenEditServer,
  onRequestDeleteServer,
  onOpenPresetsModal,
  onToggleBuiltinVisibility
}: DevicesViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [typeFilter, setTypeFilter] = useState<DeviceTypeFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')

  const query = searchQuery.trim().toLowerCase()

  const filteredBuiltinEnvs = useMemo(() => {
    if (typeFilter === 'ssh') return []
    if (!query) return builtinEnvs
    return builtinEnvs.filter(
      (env) =>
        env.name.toLowerCase().includes(query) ||
        env.executable.toLowerCase().includes(query) ||
        env.kind.toLowerCase().includes(query)
    )
  }, [builtinEnvs, typeFilter, query])

  const filteredServers = useMemo(() => {
    if (typeFilter === 'builtin') return []
    if (!query) return servers
    return servers.filter(
      (srv) =>
        (srv.name && srv.name.toLowerCase().includes(query)) ||
        srv.primaryHost.toLowerCase().includes(query) ||
        (srv.backupHost && srv.backupHost.toLowerCase().includes(query)) ||
        (srv.macAddress && srv.macAddress.toLowerCase().includes(query)) ||
        srv.username.toLowerCase().includes(query)
    )
  }, [servers, typeFilter, query])

  const presetCountByTarget = useMemo(() => {
    const map = new Map<string, number>()
    for (const p of terminalPresets) {
      map.set(p.serverId, (map.get(p.serverId) ?? 0) + 1)
    }
    return map
  }, [terminalPresets])

  const hasAdb = adb.enabled && Boolean(adb.executable)
  const effectiveFilter = !hasAdb && typeFilter === 'adb' ? 'all' : typeFilter
  const showBuiltinSection = effectiveFilter === 'all' || effectiveFilter === 'builtin'
  const adbDevices = adb.devices.filter(({ serial }) => serial.toLowerCase().includes(query))
  const showSshSection = effectiveFilter === 'all' || effectiveFilter === 'ssh'

  return (
    <div className="h-full flex flex-col min-h-0 bg-surface-base">
      {/* Header Toolbar */}
      <div className="px-4 pt-3.5 pb-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0 border-b border-stroke-default/60">
        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-[16px] font-semibold text-fg-primary">{t('devices.title')}</h1>

          {/* Type Filter Pills */}
          <div className="inline-flex items-center gap-1 p-0.5 rounded-md bg-surface-sidebar border border-stroke-default">
            {(
              [
                { id: 'all', label: t('devices.filterAll') },
                { id: 'builtin', label: `${t('devices.filterBuiltin')} (${builtinEnvs.length})` },
                { id: 'ssh', label: `${t('devices.filterSsh')} (${servers.length})` },
                ...(hasAdb ? [{ id: 'adb' as const, label: `ADB (${adb.devices.length})` }] : [])
              ] as const
            ).map((opt) => {
              const active = typeFilter === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setTypeFilter(opt.id)}
                  className={`h-6.5 px-2.5 rounded text-[12px] font-medium transition-colors ${
                    active
                      ? 'bg-surface-card text-fg-primary shadow-fluent-card'
                      : 'text-fg-secondary hover:text-fg-primary'
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
            <span
              title={t('devices.filterSerial')}
              className="h-6.5 px-2.5 rounded text-[12px] text-fg-muted opacity-60 cursor-not-allowed inline-flex items-center"
            >
              {t('devices.filterSerial')}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {/* Real-time Search */}
          <div className="relative w-[220px]">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-fg-muted"
              strokeWidth={1.75}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('devices.searchPlaceholder')}
              className="w-full h-8 pl-8 pr-7 rounded-md border border-stroke-strong bg-surface-card text-[12.5px] text-fg-primary placeholder:text-fg-muted"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded text-fg-muted hover:bg-surface-subtle hover:text-fg-primary"
                aria-label={t('common.clear')}
              >
                <X className="h-3 w-3" strokeWidth={1.75} />
              </button>
            )}
          </div>


        </div>
      </div>

      {/* Scrollable Device Sections */}
      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3.5 space-y-5">
        {/* Section 1: Built-in Environments (Read-only, Always Ready) */}
        {showBuiltinSection && (
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-accent" strokeWidth={1.75} />
                <h2 className="text-[13.5px] font-semibold text-fg-primary">
                  {t('devices.sectionBuiltin')}
                </h2>
                <span className="font-mono-num text-[11px] px-1.5 py-0.2 rounded bg-surface-subtle text-fg-secondary">
                  {filteredBuiltinEnvs.length}
                </span>
              </div>
              <span className="text-[11.5px] text-fg-muted">
                {t('devices.sectionBuiltinNote')}
              </span>
            </div>

            {filteredBuiltinEnvs.length === 0 ? (
              <div className="py-5 px-4 rounded-md border border-dashed border-stroke-strong bg-surface-card/60 text-center text-[12.5px] text-fg-muted">
                {t('devices.noBuiltinMatch')}
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
                {filteredBuiltinEnvs.map((env) => {
                  const presetCount = presetCountByTarget.get(env.id) ?? 0
                  return (
                    <div
                      key={env.id}
                      className="rounded-md border border-stroke-default bg-surface-card hover:bg-surface-card-hover shadow-fluent-card px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10.5px] font-semibold border ${
                              env.kind === 'wsl'
                                ? 'bg-accent-soft text-accent border-stroke-default'
                                : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                            }`}
                          >
                            {env.kind === 'wsl' ? t('devices.wslBadge') : t('devices.localBadge')}
                          </span>
                          <span className="text-[13.5px] font-semibold text-fg-primary truncate">
                            {env.name}
                          </span>
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] font-medium bg-status-success-bg text-status-success-fg border border-status-success-border">
                            <span className="h-1.5 w-1.5 rounded-full bg-status-success-fg" />
                            {t('devices.ready')}
                          </span>
                        </div>
                        <div
                          className="font-mono-num text-[11.5px] text-fg-secondary truncate"
                          title={env.executable}
                        >
                          {env.executable}
                        </div>
                      </div>

                      <div className="flex items-center gap-2.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => onOpenPresetsModal(env.id)}
                          className="h-7 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-[12px] text-fg-primary inline-flex items-center gap-1.5 transition-colors"
                          title={t('devices.pathPresets')}
                        >
                          <FolderCog className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                          <span>{t('devices.pathPresets')}</span>
                          {presetCount > 0 && (
                            <span className="font-mono-num text-[10.5px] px-1 rounded bg-surface-subtle text-fg-secondary">
                              {presetCount}
                            </span>
                          )}
                        </button>

                        <label
                          className="inline-flex items-center gap-1.5 text-[12px] text-fg-secondary cursor-pointer select-none"
                          title={t('devices.showInTerminal')}
                        >
                          <span>{t('devices.showInTerminal')}</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={env.visibleInTerminal}
                            onClick={() =>
                              onToggleBuiltinVisibility(env.id, !env.visibleInTerminal)
                            }
                            className={`relative inline-flex h-4.5 w-8 items-center rounded-full transition-colors ${
                              env.visibleInTerminal ? 'bg-accent' : 'bg-stroke-strong'
                            }`}
                          >
                            <span
                              className={`inline-block h-3.5 w-3.5 rounded-full bg-surface-card shadow transition-transform ${
                                env.visibleInTerminal ? 'translate-x-[15px]' : 'translate-x-[2px]'
                              }`}
                            />
                          </button>
                        </label>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {/* Section 2: Managed Devices (SSH Servers) */}
        {showSshSection && (
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Server className="h-4 w-4 text-accent" strokeWidth={1.75} />
                <h2 className="text-[13.5px] font-semibold text-fg-primary">
                  {t('devices.sectionSsh')}
                </h2>
                <span className="font-mono-num text-[11px] px-1.5 py-0.2 rounded bg-surface-subtle text-fg-secondary">
                  {filteredServers.length}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button type="button" onClick={onManageLocalSsh}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-stroke-strong bg-surface-card px-3 text-[13px] font-medium text-fg-primary hover:bg-surface-card-hover">
                  <FolderCog className="h-4 w-4 text-fg-secondary" strokeWidth={1.75} />
                  {t('localSsh.manage')}
                </button>
                <button type="button" onClick={onOpenAddServer}
                  className="h-8 px-3 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[13px] font-medium inline-flex items-center gap-1.5">
                  <Plus className="h-4 w-4" strokeWidth={1.75} />
                  {t('devices.addSsh')}
                </button>
              </div>
            </div>

            {filteredServers.length === 0 ? (
              <div className="py-10 px-6 rounded-lg border border-dashed border-stroke-strong bg-surface-card/60 flex flex-col items-center justify-center text-center">
                <Server className="h-8 w-8 text-fg-muted mb-2" strokeWidth={1.5} />
                <p className="text-[13.5px] font-medium text-fg-primary">
                  {query ? t('devices.noSshMatch') : t('devices.noSshTitle')}
                </p>
                {!query && (
                  <p className="mt-1 text-[12px] text-fg-secondary max-w-sm">
                    {t('devices.noSshDesc')}
                  </p>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                {filteredServers.map((srv) => {
                  const st = serverStatuses[srv.id]
                  const state = st?.state ?? 'disconnected'
                  const tabCount = (terminalTabsByServer[srv.id] ?? []).length
                  const authLabel =
                    state === 'connected' && st?.authMethodUsed
                      ? st.authMethodUsed === 'privateKey'
                        ? t('devices.authKey')
                        : t('devices.authPassword')
                      : srv.privateKeyPath
                        ? t('devices.authKey')
                        : srv.hasSavedPassword
                          ? t('devices.authPassword')
                          : null

                  const activeHost = st?.activeHost || srv.primaryHost
                  const activeRoleLabel =
                    state === 'connected'
                      ? st?.activeHostRole === 'backup'
                        ? t('devices.backup')
                        : t('devices.primary')
                      : t('devices.primary')

                  return (
                    <div
                      key={srv.id}
                      className="rounded-md border border-stroke-default bg-surface-card hover:bg-surface-card-hover shadow-fluent-card transition-colors overflow-hidden"
                    >
                      <div className="px-3.5 py-2.5 flex items-center justify-between gap-3 min-h-[72px]">
                        {/* Left Info */}
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="px-1.5 py-0.5 rounded text-[10.5px] font-semibold bg-accent-soft text-accent border border-stroke-default">
                              {t('devices.sshBadge')}
                            </span>
                            <StatusDot state={state} />
                            <span className="text-[14px] font-semibold text-fg-primary truncate max-w-[220px]">
                              {getServerDisplayName(srv)}
                            </span>

                            {authLabel && (
                              <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-surface-subtle text-fg-secondary border border-stroke-default">
                                {authLabel}
                              </span>
                            )}

                            {st && st.activeTaskCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-status-success-bg text-status-success-fg border border-status-success-border font-mono-num">
                                {t('devices.syncRunning', { count: st.activeTaskCount })}
                              </span>
                            )}

                            {st && st.suspendedTaskCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-status-danger-bg text-status-danger-fg border border-status-danger-border font-mono-num">
                                {t('devices.syncSuspended', { count: st.suspendedTaskCount })}
                              </span>
                            )}

                            {tabCount > 0 && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-surface-subtle text-fg-secondary border border-stroke-default font-mono-num">
                                <Terminal className="h-3 w-3" strokeWidth={1.75} />
                                {t('devices.termCount', { count: tabCount })}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-2 flex-wrap font-mono-num text-[12px] text-fg-secondary">
                            <span>
                              {srv.username}@{activeHost}:{srv.port} ({activeRoleLabel})
                            </span>
                            {srv.backupHost && (
                              <span className="text-fg-muted">
                                · {t('devices.backup')} {srv.backupHost}:{srv.port}
                              </span>
                            )}
                            {srv.macAddress && (
                              <span className="text-fg-muted">· MAC {srv.macAddress}</span>
                            )}
                          </div>
                        </div>

                        {/* Right Controls (NO "Open Terminal" button per §3.3) */}
                        <div className="flex items-center gap-1.5 shrink-0">
                          {state === 'connecting' ? (
                            <>
                              <span className="inline-flex items-center gap-1.5 text-[12px] text-status-warning-fg font-medium mr-1">
                                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
                                <span className="max-w-[160px] truncate">
                                  {st?.connectingMessage || t('devices.connecting')}
                                </span>
                              </span>
                              <button
                                type="button"
                                onClick={() => onCancelConnect(srv.id)}
                                className="h-7.5 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-[12.5px] font-medium text-fg-primary inline-flex items-center gap-1 transition-colors"
                              >
                                <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                                {t('common.cancel')}
                              </button>
                            </>
                          ) : state === 'connected' ? (
                            <button
                              type="button"
                              onClick={() => onDisconnectServer(srv.id)}
                              className="h-7.5 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-status-danger-bg hover:border-status-danger-border hover:text-status-danger-fg text-[12.5px] font-medium text-fg-primary inline-flex items-center gap-1.5 transition-colors"
                            >
                              <Unplug className="h-3.5 w-3.5" strokeWidth={1.75} />
                              {t('devices.disconnect')}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onConnectServer(srv.id)}
                              className="h-7.5 px-3 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[12.5px] font-medium inline-flex items-center gap-1.5 transition-colors"
                            >
                              {state === 'interrupted' ? (
                                <>
                                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  {t('devices.reconnect')}
                                </>
                              ) : (
                                <>
                                  <Plug className="h-3.5 w-3.5" strokeWidth={1.75} />
                                  {t('devices.connect')}
                                </>
                              )}
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onOpenEditServer(srv)}
                            title={t('common.edit')}
                            className="h-7.5 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-[12.5px] font-medium text-fg-primary inline-flex items-center gap-1 transition-colors"
                          >
                            <Pencil className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                            <span>{t('common.edit')}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => onRequestDeleteServer(srv)}
                            title={t('common.delete')}
                            className="inline-flex h-7.5 w-7.5 items-center justify-center rounded-md border border-stroke-strong bg-surface-card hover:bg-status-danger-bg hover:border-status-danger-border hover:text-status-danger-fg text-fg-secondary transition-colors"
                          >
                            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                          </button>
                        </div>
                      </div>

                      {/* Inline Bottom Banner: Interrupted */}
                      {state === 'interrupted' && (
                        <div className="px-3.5 py-2 border-t border-status-danger-border bg-status-danger-bg text-[12px] text-status-danger-fg flex items-start gap-2">
                          <ShieldAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" strokeWidth={1.75} />
                          <span>
                            {t('devices.interruptedMsg', {
                              count: st?.suspendedTaskCount ?? 0
                            })}
                          </span>
                        </div>
                      )}

                      {/* Inline Bottom Banner: Connection Errors */}
                      {state === 'disconnected' && st?.errors && st.errors.length > 0 && (
                        <div className="px-3.5 py-2 border-t border-status-danger-border bg-status-danger-bg text-[12px] text-status-danger-fg space-y-1">
                          <div className="flex items-center gap-1.5 font-medium">
                            <XCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                            <span>{t('devices.connectFailedTitle')}</span>
                          </div>
                          <ul className="pl-5 list-disc space-y-0.5 font-mono-num text-[11.5px]">
                            {st.errors.map((err, idx) => (
                              <li key={`${err.role}-${err.host}-${idx}`}>
                                {err.role === 'primary'
                                  ? t('devices.primary')
                                  : t('devices.backup')}{' '}
                                ({err.host}): {err.reason}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </section>
        )}
        {hasAdb && (typeFilter === 'all' || typeFilter === 'adb') && (
          <section className="space-y-2">
            <div className="flex justify-between items-center">
              <h2 className="text-[13.5px] font-semibold text-fg-primary">{t('adb.devices')}</h2>
              <button type="button" disabled={adb.refreshing} onClick={onRefreshAdb}
                className="h-8 px-3 rounded-md border border-stroke-strong bg-surface-card text-[12px] disabled:opacity-50">
                {t(adb.refreshing ? 'adb.refreshing' : 'adb.refresh')}
              </button>
            </div>
            {adb.queryError && <p role="alert" className="text-[12px] text-status-danger-fg">{t('adb.queryError', { reason: adb.queryError })}</p>}
            {!adb.queryError && !adb.refreshing && adbDevices.length === 0 &&
              <p className="text-[12px] text-fg-secondary">{adb.devices.length ? t('adb.noMatch') : t('adb.empty')}</p>}
            {adbDevices.map(({ serial, state }) => (
              <div key={serial} className="rounded-md border border-stroke-default bg-surface-card px-3 py-2 flex justify-between gap-2 text-[13px]">
                <span className="font-mono-num">{serial}</span>
                <span className={state === 'device' ? 'text-status-success-fg' : 'text-fg-secondary'}>
                  {state === 'device' ? t('adb.online') : state === 'offline' ? t('adb.offline') : state === 'unauthorized' ? t('adb.unauthorized') : state}
                </span>
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  )
}
