import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  FolderOpen,
  FolderSync,
  Loader2,
  Pencil,
  Play,
  Plug,
  Plus,
  Repeat,
  Square,
  Trash2
} from 'lucide-react'
import type {
  AdbStatus,
  LogEntry,
  SyncEndpoint,
  ServerProfile,
  ServerRuntimeStatus,
  SyncItem,
  SyncTaskRuntime
} from '@shared/types'
import {
  getDestinationInfo,
  getSyncEndpoints,
  syncUsesSsh,
  getServerDisplayName,
  getSyncItemDisplayName
} from '@shared/pathSafety'
import { ConfirmDialog } from './ConfirmDialog'
import { useI18n, type TranslationKey } from '../i18n'

interface FileSyncViewProps {
  embedded?: boolean
  adb: AdbStatus
  servers: ServerProfile[]
  serverStatuses: Record<string, ServerRuntimeStatus>
  syncItems: SyncItem[]
  syncRuntimes: Record<string, SyncTaskRuntime>
  logs: LogEntry[]
  logPanelOpen: boolean
  onToggleLogPanel: () => void
  onOpenAddSync: (defaultServerId?: string) => void
  onOpenEditSync: (item: SyncItem) => void
  onDeleteSync: (itemId: string) => Promise<unknown>
  onFlipDirection: (itemId: string) => Promise<unknown>
  onStartSingleSync: (itemId: string) => Promise<unknown>
  onCancelSingleSync: (itemId: string) => Promise<unknown>
  onStartContinuousSync: (itemId: string) => Promise<unknown>
  onStopContinuousSync: (itemId: string) => Promise<unknown>
  onOpenLocalFolder: (localPath: string) => Promise<unknown>
  onClearLogs: (serverId?: string) => Promise<unknown>
  onConnectServer: (serverId: string) => void
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function formatRelativeTime(
  ts: number,
  now: number,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string
): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000))
  if (diffSec < 10) return t('sync.justNow')
  if (diffSec < 60) return t('sync.secAgo', { n: diffSec })
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return t('sync.minAgo', { n: diffMin })
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return t('sync.hrAgo', { n: diffHr })
  return formatTime(ts)
}

function formatInterval(sec: number): string {
  if (sec >= 60 && sec % 60 === 0) return `${sec / 60}m`
  return `${sec}s`
}

type PendingConfirm =
  | { type: 'single'; item: SyncItem }
  | { type: 'continuous'; item: SyncItem }
  | { type: 'delete'; item: SyncItem }

export function FileSyncView({
  embedded = false,
  adb,
  servers,
  serverStatuses,
  syncItems,
  syncRuntimes,
  logs,
  logPanelOpen,
  onToggleLogPanel,
  onOpenAddSync,
  onOpenEditSync,
  onDeleteSync,
  onFlipDirection,
  onStartSingleSync,
  onCancelSingleSync,
  onStartContinuousSync,
  onStopContinuousSync,
  onOpenLocalFolder,
  onClearLogs,
  onConnectServer
}: FileSyncViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [deviceFilter, setDeviceFilter] = useState<string>('all')
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [logDeviceFilter, setLogDeviceFilter] = useState<string>('all')
  const [logTaskFilter, setLogTaskFilter] = useState<string>('all')
  const [now, setNow] = useState(() => Date.now())
  const logEndRef = useRef<HTMLDivElement>(null)

  const serverMap = useMemo(() => {
    const map = new Map<string, ServerProfile>()
    for (const s of servers) {
      map.set(s.id, s)
    }
    return map
  }, [servers])

  // Reset filter if selected server was deleted
  useEffect(() => {
    if (deviceFilter !== 'all' && !serverMap.has(deviceFilter)) {
      setDeviceFilter('all')
    }
    if (logDeviceFilter !== 'all' && !serverMap.has(logDeviceFilter)) {
      setLogDeviceFilter('all')
    }
  }, [deviceFilter, logDeviceFilter, serverMap])

  const filteredSyncItems = useMemo(() => {
    if (deviceFilter === 'all') return syncItems
    return syncItems.filter((item) => syncUsesSsh(item, deviceFilter))
  }, [syncItems, deviceFilter])

  // Tick every second when any item is in polling-wait or has lastResult
  useEffect(() => {
    const hasCountdown = syncItems.some((item) => {
      const rt = syncRuntimes[item.id]
      return rt?.phase === 'polling-wait' || Boolean(rt?.lastResult)
    })
    if (!hasCountdown) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [syncItems, syncRuntimes])

  const logFilterTasks = useMemo(() => {
    if (logDeviceFilter === 'all') return syncItems
    return syncItems.filter((i) => i.serverId === logDeviceFilter)
  }, [syncItems, logDeviceFilter])

  const filteredLogs = useMemo(() => {
    return logs.filter((l) => {
      if (logDeviceFilter !== 'all' && l.serverId !== logDeviceFilter) return false
      if (logTaskFilter !== 'all' && l.taskId !== logTaskFilter && l.taskName !== logTaskFilter) {
        return false
      }
      return true
    })
  }, [logs, logDeviceFilter, logTaskFilter])

  useEffect(() => {
    if (logPanelOpen) {
      logEndRef.current?.scrollIntoView({ behavior: 'auto' })
    }
  }, [filteredLogs.length, logPanelOpen])

  const confirmationChanged = Boolean(pendingConfirm && pendingConfirm.type !== 'delete' &&
    !syncItems.some((item) => item.id === pendingConfirm.item.id && item.updatedAt === pendingConfirm.item.updatedAt))
  const handleConfirmAction = async () => {
    if (!pendingConfirm) return
    if (confirmationChanged) {
      setPendingConfirm(null)
      return
    }
    setConfirmBusy(true)
    try {
      if (pendingConfirm.type === 'single') {
        await onStartSingleSync(pendingConfirm.item.id)
      } else if (pendingConfirm.type === 'continuous') {
        await onStartContinuousSync(pendingConfirm.item.id)
      } else if (pendingConfirm.type === 'delete') {
        await onDeleteSync(pendingConfirm.item.id)
      }
      setPendingConfirm(null)
    } finally {
      setConfirmBusy(false)
    }
  }

  const endpointLabel = (end: SyncEndpoint): string => {
    if (end.kind === 'local') return t('sync.local')
    if (end.kind === 'adb') return 'ADB · ' + end.deviceId
    const server = serverMap.get(end.deviceId)
    return 'SSH · ' + (server ? getServerDisplayName(server) : end.deviceId)
  }
  const endpointReady = (end: SyncEndpoint): boolean => {
    if (end.kind === 'local') return true
    if (end.kind === 'ssh') return serverStatuses[end.deviceId]?.state === 'connected'
    return Boolean(adb.executable && adb.devices.some(({ serial, state }) => serial === end.deviceId && state === 'device'))
  }

  return (
    <div className="h-full flex flex-col min-h-0 bg-surface-base">
      {/* Header Toolbar */}
      <div
        className={`px-4 ${embedded ? 'pt-2.5 pb-2' : 'pt-3.5 pb-2.5'} flex items-center justify-between gap-3 shrink-0 flex-wrap`}
      >
        <div className="flex items-center gap-2.5 flex-wrap">
          {!embedded && (
            <h1 className="text-[16px] font-semibold text-fg-primary">{t('sync.title')}</h1>
          )}
          <span className="font-mono-num text-[12px] px-2 py-0.5 rounded bg-surface-subtle text-fg-secondary">
            {t('sync.count', { count: filteredSyncItems.length })}
          </span>

          {/* Device Filter Dropdown */}
          {servers.length > 0 && (
            <select
              value={deviceFilter}
              onChange={(e) => setDeviceFilter(e.target.value)}
              aria-label={t('sync.allDevices')}
              className="h-7.5 px-2.5 rounded-md border border-stroke-strong bg-surface-card text-[12.5px] text-fg-primary"
            >
              <option value="all">
                {t('sync.allDevices')} ({syncItems.length})
              </option>
              {servers.map((srv) => {
                const st = serverStatuses[srv.id]?.state ?? 'disconnected'
                const dot = st === 'connected' ? '●' : st === 'interrupted' ? '▲' : '○'
                const count = syncItems.filter((i) => syncUsesSsh(i, srv.id)).length
                return (
                  <option key={srv.id} value={srv.id}>
                    {dot} {getServerDisplayName(srv)} ({count})
                  </option>
                )
              })}
            </select>
          )}
        </div>

        <button
          type="button"
          onClick={() => onOpenAddSync(deviceFilter !== 'all' ? deviceFilter : undefined)}
          title={t('sync.addItemTitle')}
          className="h-8 px-3 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[13px] font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-45 disabled:pointer-events-none"
        >
          <Plus className="h-4 w-4" strokeWidth={1.75} />
          {t('sync.addItem')}
        </button>
      </div>

      {/* Global Sync Items List (NO global opacity/pointer-events lock!) */}
      <div className="flex-1 min-h-0 overflow-y-auto px-4 pb-3 space-y-2">
        {filteredSyncItems.length === 0 ? (
          <div className="h-full min-h-[200px] flex flex-col items-center justify-center rounded-lg border border-dashed border-stroke-strong bg-surface-card/60 text-center p-6">
            <FolderSync className="h-9 w-9 text-fg-muted mb-2.5" strokeWidth={1.5} />
            <p className="text-[13.5px] font-medium text-fg-primary">{t('sync.emptyTitle')}</p>
            <p className="mt-1 text-[12px] text-fg-secondary max-w-sm">{t('sync.emptyDesc')}</p>
          </div>
        ) : (
          filteredSyncItems.map((item) => {
            const rt = syncRuntimes[item.id]
            const phase = rt?.phase ?? 'idle'
            const isContinuous = Boolean(rt?.continuous)
            const isLocked = phase !== 'idle'
            const isRunning = phase === 'running'
            const { srcPath, dstPath } = getDestinationInfo(item)
            const displayName = getSyncItemDisplayName(item)
            const nextRunSec =
              phase === 'polling-wait' && rt?.nextRunAt
                ? Math.max(0, Math.ceil((rt.nextRunAt - now) / 1000))
                : null

            const endpoints = getSyncEndpoints(item)
            const ready = endpointReady(endpoints.source) && endpointReady(endpoints.target)
            const localEndpoint = endpoints.target.kind === 'local' ? endpoints.target : endpoints.source.kind === 'local' ? endpoints.source : undefined
            const boundServer = serverMap.get(item.serverId)
            const boundServerName = item.endpoints
              ? (ready ? t('adb.online') : t('adb.offline'))
              : boundServer ? getServerDisplayName(boundServer)
              : t('common.unknown')
            const srvState = serverStatuses[item.serverId]?.state ?? 'disconnected'
            const isSrvConnected = srvState === 'connected'
            const isSrvConnecting = srvState === 'connecting'
            const srvDotClass = item.endpoints ? (ready ? 'bg-status-success-fg' : 'bg-fg-muted') :
              srvState === 'connected'
                ? 'bg-status-success-fg'
                : srvState === 'connecting'
                  ? 'bg-status-warning-fg animate-fluent-pulse'
                  : srvState === 'interrupted'
                    ? 'bg-status-danger-fg'
                    : 'bg-fg-muted'

            return (
              <div
                key={item.id}
                className="rounded-md border border-stroke-default bg-surface-card hover:bg-surface-card-hover shadow-fluent-card transition-colors overflow-hidden"
              >
                <div className="px-3.5 py-2.5 flex items-center justify-between gap-3 min-h-[76px]">
                  {/* Left info */}
                  <div className="min-w-0 flex-1 space-y-1.5">
                    {/* Row 1: Bound Device Badge + Name + Direction + Flip + Mode + Interval + Runtime status */}
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        title={boundServerName}
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] font-medium bg-surface-subtle text-fg-primary border border-stroke-default max-w-[140px]"
                      >
                        <span className={`h-1.5 w-1.5 rounded-full shrink-0 ${srvDotClass}`} />
                        <span className="truncate">{boundServerName}</span>
                      </span>

                      <span className="text-[13.5px] font-semibold text-fg-primary truncate max-w-[200px]">
                        {displayName}
                      </span>

                      {/* Direction pill + quick flip */}
                      <div className="inline-flex items-center rounded border border-stroke-default bg-surface-subtle overflow-hidden">
                        <span className="px-2 py-0.5 text-[11.5px] font-medium text-fg-primary inline-flex items-center gap-1">
                          {item.endpoints ? (
                            <><span>{endpointLabel(endpoints.source)}</span><ArrowRight className="h-3 w-3 text-accent" /><span>{endpointLabel(endpoints.target)}</span></>
                          ) : item.direction === 'remote-to-local' ? (
                            <>
                              <span>{t('sync.remote')}</span>
                              <ArrowRight className="h-3 w-3 text-accent" strokeWidth={2} />
                              <span>{t('sync.local')}</span>
                            </>
                          ) : (
                            <>
                              <span>{t('sync.local')}</span>
                              <ArrowRight className="h-3 w-3 text-accent" strokeWidth={2} />
                              <span>{t('sync.remote')}</span>
                            </>
                          )}
                        </span>
                        <button
                          type="button"
                          disabled={isLocked}
                          onClick={() => void onFlipDirection(item.id)}
                          title={isLocked ? t('sync.flipLocked') : t('sync.flipTitle')}
                          className="h-full px-1.5 py-0.5 border-l border-stroke-default text-fg-secondary hover:bg-surface-card hover:text-accent transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <ArrowLeftRight className="h-3 w-3" strokeWidth={1.75} />
                        </button>
                      </div>

                      {/* Mode badge */}
                      {item.mode === 'mirror' ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-status-warning-bg text-status-warning-fg border border-status-warning-border">
                          <AlertTriangle className="h-3 w-3" strokeWidth={1.75} />
                          {t('sync.modeMirror')}
                        </span>
                      ) : (
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium bg-surface-subtle text-fg-secondary border border-stroke-default">
                          {t('sync.modeCopy')}
                        </span>
                      )}

                      {/* Interval tag */}
                      {!item.endpoints && <span className="font-mono-num text-[11px] px-1.5 py-0.5 rounded bg-surface-subtle text-fg-secondary">
                        {t('sync.interval', { val: formatInterval(item.intervalSec) })}
                      </span>}

                      {/* Runtime status badge */}
                      {phase === 'suspended' ? (
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] font-medium bg-status-danger-bg text-status-danger-fg border border-status-danger-border">
                          <span className="h-1.5 w-1.5 rounded-full bg-status-danger-fg" />
                          {t('sync.statusSuspended')}
                        </span>
                      ) : isContinuous ? (
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] font-medium bg-status-success-bg text-status-success-fg border border-status-success-border font-mono-num">
                          <span className="h-1.5 w-1.5 rounded-full bg-status-success-fg animate-fluent-pulse" />
                          {phase === 'running'
                            ? t('sync.statusContRunning')
                            : t('sync.statusContWait', { sec: nextRunSec ?? 0 })}
                        </span>
                      ) : phase === 'running' ? (
                        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] font-medium bg-accent-soft text-accent border border-stroke-default">
                          <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
                          {t('sync.statusSingleRunning')}
                        </span>
                      ) : rt?.lastResult ? (
                        <span
                          className={`text-[11.5px] font-mono-num ${
                            rt.lastResult.status === 'success'
                              ? 'text-status-success-fg'
                              : rt.lastResult.status === 'error'
                                ? 'text-status-danger-fg'
                                : 'text-fg-muted'
                          }`}
                          title={rt.lastResult.message}
                        >
                          {rt.lastResult.status === 'success'
                            ? `✓ ${formatRelativeTime(rt.lastResult.finishedAt, now, t)}`
                            : rt.lastResult.status === 'error'
                              ? `✕ ${t('sync.statusFailed')}${rt.lastResult.message ? `: ${rt.lastResult.message}` : ''}`
                              : `${t('sync.statusCancelled')}${item.endpoints && rt.lastResult.message ? ': ' + rt.lastResult.message : ''}`}
                        </span>
                      ) : null}
                    </div>

                    {/* Row 2: Mono SRC -> DST path */}
                    <div
                      className="flex items-center gap-1.5 font-mono-num text-[12px] text-fg-secondary min-w-0"
                      title={`SRC: ${srcPath}\nDST: ${dstPath}`}
                    >
                      <span className="truncate max-w-[44%]">{srcPath}</span>
                      <ArrowRight
                        className="h-3 w-3 text-fg-muted shrink-0"
                        strokeWidth={1.75}
                      />
                      <span className="truncate max-w-[44%] text-fg-primary">{dstPath}</span>
                    </div>
                  </div>

                  {/* Right Action Buttons (Card-level gatekeeping!) */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!item.endpoints && !isSrvConnected && (
                      <button
                        type="button"
                        disabled={isSrvConnecting}
                        onClick={() => onConnectServer(item.serverId)}
                        title={boundServerName}
                        className="h-7 px-2.5 rounded-md border border-accent/40 bg-accent-soft text-accent hover:opacity-90 text-[12px] font-medium inline-flex items-center gap-1 transition-opacity disabled:opacity-60 disabled:cursor-wait"
                      >
                        {isSrvConnecting ? (
                          <>
                            <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2} />
                            {t('devices.connecting')}
                          </>
                        ) : (
                          <>
                            <Plug className="h-3 w-3" strokeWidth={2} />
                            {t('sync.connectDevice')}
                          </>
                        )}
                      </button>
                    )}

                    {localEndpoint && <button
                      type="button"
                      onClick={() => void onOpenLocalFolder(localEndpoint.path)}
                      title={t('sync.openFolderTitle')}
                      className="h-7 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-[12px] text-fg-primary inline-flex items-center gap-1 transition-colors"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-fg-secondary" strokeWidth={1.75} />
                      <span className="hidden xl:inline">{t('sync.openFolder')}</span>
                    </button>}

                    {/* Single Sync / Cancel */}
                    {isRunning && !isContinuous ? (
                      <button
                        type="button"
                        onClick={() => void onCancelSingleSync(item.id)}
                        className="h-7 px-2.5 rounded-md border border-status-danger-border bg-status-danger-bg text-status-danger-fg text-[12px] font-medium inline-flex items-center gap-1 hover:opacity-90 transition-opacity"
                      >
                        <Square className="h-3 w-3" strokeWidth={2} />
                        {t('sync.cancelRun')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isLocked || (item.endpoints ? !ready : !isSrvConnected)}
                        onClick={() => setPendingConfirm({ type: 'single', item })}
                        title={t('sync.singleSync')}
                        className="h-7 px-2.5 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[12px] font-medium inline-flex items-center gap-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <Play className="h-3 w-3" strokeWidth={2} />
                        {t('sync.singleSync')}
                      </button>
                    )}

                    {/* Continuous Sync / Stop */}
                    {!item.endpoints && (isContinuous ? (
                      <button
                        type="button"
                        onClick={() => void onStopContinuousSync(item.id)}
                        className="h-7 px-2.5 rounded-md border border-status-warning-border bg-status-warning-bg text-status-warning-fg text-[12px] font-medium inline-flex items-center gap-1 hover:opacity-90 transition-opacity"
                      >
                        <Square className="h-3 w-3" strokeWidth={2} />
                        {t('sync.stopCont')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isLocked || !isSrvConnected}
                        onClick={() => setPendingConfirm({ type: 'continuous', item })}
                        title={t('sync.startCont')}
                        className="h-7 px-2.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-[12px] font-medium text-fg-primary inline-flex items-center gap-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <Repeat className="h-3 w-3 text-fg-secondary" strokeWidth={1.75} />
                        {t('sync.startCont')}
                      </button>
                    ))}

                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => onOpenEditSync(item)}
                      title={isLocked ? t('sync.editLocked') : t('sync.editTitle')}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-subtle text-fg-secondary hover:text-fg-primary transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </button>

                    <button
                      type="button"
                      disabled={isLocked}
                      onClick={() => setPendingConfirm({ type: 'delete', item })}
                      title={isLocked ? t('sync.deleteLocked') : t('sync.deleteTitle')}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-stroke-strong bg-surface-card hover:bg-status-danger-bg hover:border-status-danger-border hover:text-status-danger-fg text-fg-secondary transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </button>
                  </div>
                </div>

                {/* Inline Progress Bar when running */}
                {isRunning && rt?.progress && (
                  <div className="px-3.5 pb-2.5 pt-0.5 space-y-1">
                    <div className="flex items-center justify-between gap-2 font-mono-num text-[11.5px] text-fg-secondary">
                      <span className="truncate">
                        {rt.progress.currentFile
                          ? t('sync.transferring', { file: rt.progress.currentFile })
                          : t('sync.preparing')}
                      </span>
                      <span className="shrink-0">
                        {t('sync.filesProgress', {
                          done: rt.progress.filesDone,
                          total: rt.progress.filesTotal,
                          pct: Math.min(100, Math.round(rt.progress.percent))
                        })}
                      </span>
                    </div>
                    <div className="h-1 w-full rounded-full bg-surface-subtle overflow-hidden">
                      <div
                        className="h-full bg-accent transition-[width] duration-150"
                        style={{
                          width: `${Math.min(100, Math.max(2, rt.progress.percent))}%`
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* Bottom Collapsible Real-time Log Panel */}
      <div className="shrink-0 border-t border-stroke-default bg-surface-console">
        <div className="h-[34px] px-3.5 flex items-center justify-between gap-2 border-b border-stroke-default/60">
          <button
            type="button"
            onClick={onToggleLogPanel}
            className="inline-flex items-center gap-1.5 text-[12px] font-medium text-fg-primary hover:text-accent transition-colors"
            title={t('sync.logsToggleTitle')}
          >
            {logPanelOpen ? (
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.75} />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
            <span>{t('sync.logsTitle')}</span>
            <span className="font-mono-num text-[11px] px-1.5 py-0.2 rounded bg-surface-subtle text-fg-secondary">
              {filteredLogs.length}
            </span>
          </button>

          <div className="flex items-center gap-2">
            <select
              value={logDeviceFilter}
              onChange={(e) => {
                setLogDeviceFilter(e.target.value)
                setLogTaskFilter('all')
              }}
              className="h-6 px-2 rounded border border-stroke-strong bg-surface-card text-[11.5px] text-fg-primary"
              aria-label={t('sync.allDevices')}
            >
              <option value="all">{t('sync.allDevices')}</option>
              {servers.map((srv) => (
                <option key={srv.id} value={srv.id}>
                  {getServerDisplayName(srv)}
                </option>
              ))}
            </select>

            <select
              value={logTaskFilter}
              onChange={(e) => setLogTaskFilter(e.target.value)}
              className="h-6 px-2 rounded border border-stroke-strong bg-surface-card text-[11.5px] text-fg-primary"
              aria-label={t('sync.allTasks')}
            >
              <option value="all">{t('sync.allTasks')}</option>
              {logFilterTasks.map((item) => (
                <option key={item.id} value={item.id}>
                  {getSyncItemDisplayName(item)}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => void onClearLogs(logDeviceFilter === 'all' ? undefined : logDeviceFilter)}
              className="h-6 px-2 rounded text-[11.5px] text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
            >
              {t('common.clear')}
            </button>
          </div>
        </div>

        {logPanelOpen && (
          <div className="h-[180px] overflow-y-auto px-3.5 py-2 font-mono-num text-[12px] leading-relaxed selectable">
            {filteredLogs.length === 0 ? (
              <div className="h-full flex items-center justify-center text-fg-muted">
                {t('sync.noLogs')}
              </div>
            ) : (
              filteredLogs.map((entry) => {
                const srv = serverMap.get(entry.serverId)
                const srvName = srv ? getServerDisplayName(srv) : entry.serverId
                const levelClass =
                  entry.level === 'error'
                    ? 'text-status-danger-fg'
                    : entry.level === 'warn'
                      ? 'text-status-warning-fg'
                      : entry.level === 'success'
                        ? 'text-status-success-fg'
                        : 'text-fg-secondary'
                return (
                  <div key={entry.id} className="flex items-start gap-2 py-0.5">
                    <span className="text-fg-muted shrink-0">[{formatTime(entry.timestamp)}]</span>
                    <span className="text-accent shrink-0">
                      [{srvName} · {entry.taskName}]
                    </span>
                    <span className={`uppercase shrink-0 font-semibold ${levelClass}`}>
                      [{entry.level}]
                    </span>
                    <span className="text-fg-primary break-all">{entry.message}</span>
                  </div>
                )
              })
            )}
            <div ref={logEndRef} />
          </div>
        )}
      </div>

      {/* Confirmation Dialogs */}
      {pendingConfirm && (
        <ConfirmDialog
          open={true}
          busy={confirmBusy}
          title={
            pendingConfirm.type === 'delete'
              ? t('sync.confirmDeleteTitle')
              : pendingConfirm.type === 'single'
                ? t('sync.confirmSingleTitle')
                : t('sync.confirmContTitle')
          }
          variant={
            pendingConfirm.type === 'delete'
              ? 'danger'
              : pendingConfirm.item.mode === 'mirror'
                ? 'warning'
                : 'default'
          }
          confirmLabel={
            pendingConfirm.type === 'delete'
              ? t('common.delete')
              : pendingConfirm.type === 'single'
                ? t('sync.confirmSingleBtn')
                : t('sync.confirmContBtn')
          }
          onConfirm={() => void handleConfirmAction()}
          onCancel={() => setPendingConfirm(null)}
        >
          {confirmationChanged ? <p role="alert">{t('syncModal.endpointsChanged')}</p> : pendingConfirm.type === 'delete' ? (
            <div className="space-y-2">
              <p>
                {t('sync.confirmDeleteBody', {
                  name: getSyncItemDisplayName(pendingConfirm.item)
                })}
              </p>
              <p className="text-[12px] text-fg-secondary">{t('sync.confirmDeleteNote')}</p>
            </div>
          ) : (
            (() => {
              const { srcPath, dstPath } = getDestinationInfo(pendingConfirm.item)
              const isMirror = pendingConfirm.item.mode === 'mirror'
              const endpoints = getSyncEndpoints(pendingConfirm.item)
              return (
                <div className="space-y-3">
                  <div className="rounded-md border border-stroke-default bg-surface-base p-3 space-y-1.5 text-[12.5px]">
                    <div className="flex justify-between gap-2">
                      <span className="text-fg-secondary">{t('sync.confirmDevice')}</span>
                      <span className="font-medium text-fg-primary">
                        {endpointLabel(endpoints.source)} → {endpointLabel(endpoints.target)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-fg-secondary">{t('sync.confirmTaskName')}</span>
                      <span className="font-semibold text-fg-primary">
                        {getSyncItemDisplayName(pendingConfirm.item)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-fg-secondary">{t('sync.confirmDirection')}</span>
                      <span className="font-medium text-fg-primary">
                        {pendingConfirm.item.endpoints ? `${t('syncModal.source')} → ${t('syncModal.target')}` : pendingConfirm.item.direction === 'remote-to-local'
                          ? t('sync.dirR2L')
                          : t('sync.dirL2R')}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-fg-secondary">{t('sync.confirmMode')}</span>
                      <span
                        className={
                          isMirror
                            ? 'font-semibold text-status-warning-fg'
                            : 'font-medium text-fg-primary'
                        }
                      >
                        {isMirror ? t('sync.modeMirrorDesc') : t('sync.modeCopyDesc')}
                      </span>
                    </div>
                    {pendingConfirm.type === 'continuous' && (
                      <div className="flex justify-between gap-2">
                        <span className="text-fg-secondary">{t('sync.confirmInterval')}</span>
                        <span className="font-mono-num font-medium text-fg-primary">
                          {t('sync.confirmIntervalVal', { sec: pendingConfirm.item.intervalSec })}
                        </span>
                      </div>
                    )}
                    <div className="pt-1.5 border-t border-stroke-default space-y-1">
                      <div className="text-[11.5px] text-fg-secondary">{t('sync.srcPath')}</div>
                      <div className="font-mono-num text-[12px] text-fg-primary break-all">
                        {srcPath}
                      </div>
                      <div className="text-[11.5px] text-fg-secondary pt-1">
                        {t('sync.dstPath')}
                      </div>
                      <div
                        className={`font-mono-num text-[12px] font-semibold break-all ${
                          isMirror ? 'text-status-danger-fg' : 'text-fg-primary'
                        }`}
                      >
                        {dstPath}
                      </div>
                    </div>
                  </div>

                  {!isMirror && <p className="text-[12px] text-status-warning-fg">{t('syncModal.overwrite')}</p>}
                  {isMirror && (
                    <div className="flex items-start gap-2 px-3 py-2 rounded-md border border-status-warning-border bg-status-warning-bg text-[12px] text-status-warning-fg">
                      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" strokeWidth={1.75} />
                      <span>
                        {pendingConfirm.type === 'continuous'
                          ? t('sync.mirrorWarnCont')
                          : t('sync.mirrorWarnSingle')}
                      </span>
                    </div>
                  )}
                </div>
              )
            })()
          )}
        </ConfirmDialog>
      )}
    </div>
  )
}
