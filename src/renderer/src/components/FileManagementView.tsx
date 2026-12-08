import { useState } from 'react'
import { FolderOpen, FolderSync } from 'lucide-react'
import type {
  AdbStatus,
  FileBrowserTransferItem,
  LogEntry,
  ServerProfile,
  ServerRuntimeStatus,
  SyncItem,
  SyncTaskRuntime
} from '@shared/types'
import { FileBrowserView } from './FileBrowserView'
import { FileSyncView } from './FileSyncView'
import { useI18n } from '../i18n'

export type FileManagerSubTab = 'browser' | 'sync'

interface FileManagementViewProps {
  active: boolean
  adb: AdbStatus
  servers: ServerProfile[]
  serverStatuses: Record<string, ServerRuntimeStatus>
  syncItems: SyncItem[]
  syncRuntimes: Record<string, SyncTaskRuntime>
  logs: LogEntry[]
  logPanelOpen: boolean
  transfers: FileBrowserTransferItem[]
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
  onToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'danger') => void
  onCancelTransfer: (transferId: string) => void
  onClearFinishedTransfers: () => void
  onBrowserModalChange?: (open: boolean) => void
}

export function FileManagementView({
  active,
  adb,
  servers,
  serverStatuses,
  syncItems,
  syncRuntimes,
  logs,
  logPanelOpen,
  transfers,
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
  onConnectServer,
  onToast,
  onCancelTransfer,
  onClearFinishedTransfers,
  onBrowserModalChange
}: FileManagementViewProps): React.JSX.Element {
  const { t } = useI18n()
  // Default to File Browser as approved
  const [subTab, setSubTab] = useState<FileManagerSubTab>('browser')

  const activeTransfersCount = transfers.filter((tr) => tr.status === 'running').length
  const runningSyncsCount = Object.values(syncRuntimes).filter(
    (rt) => rt.phase === 'running' || rt.continuous
  ).length

  return (
    <div className="h-full flex flex-col min-h-0 bg-surface-base">
      {/* Unified File Management Header with Segmented Tabs */}
      <div className="px-4 py-2.5 border-b border-stroke-default bg-surface-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3.5">
          <h1 className="text-[15.5px] font-semibold text-fg-primary tracking-tight">
            {t('fileManager.title')}
          </h1>

          <div
            role="tablist"
            className="inline-flex items-center p-0.5 rounded-lg bg-surface-subtle border border-stroke-default gap-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'browser'}
              onClick={() => setSubTab('browser')}
              className={`h-7 px-3 rounded-md text-[12.5px] inline-flex items-center gap-1.5 transition-all ${
                subTab === 'browser'
                  ? 'bg-surface-card text-fg-primary font-semibold shadow-fluent-card'
                  : 'text-fg-secondary hover:text-fg-primary font-medium'
              }`}
            >
              <FolderOpen className="h-3.5 w-3.5" />
              <span>{t('fileManager.tabBrowser')}</span>
              {activeTransfersCount > 0 && (
                <span className="font-mono text-[10.5px] px-1.5 py-0.2 rounded-full bg-accent-soft text-accent font-semibold">
                  {t('fileManager.activeTransfers', { count: activeTransfersCount })}
                </span>
              )}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'sync'}
              onClick={() => setSubTab('sync')}
              className={`h-7 px-3 rounded-md text-[12.5px] inline-flex items-center gap-1.5 transition-all ${
                subTab === 'sync'
                  ? 'bg-surface-card text-fg-primary font-semibold shadow-fluent-card'
                  : 'text-fg-secondary hover:text-fg-primary font-medium'
              }`}
            >
              <FolderSync className="h-3.5 w-3.5" />
              <span>{t('fileManager.tabSync')}</span>
              <span
                className={`font-mono text-[10.5px] px-1.5 py-0.2 rounded-full ${
                  runningSyncsCount > 0
                    ? 'bg-accent-soft text-accent font-semibold'
                    : 'bg-surface-subtle text-fg-secondary'
                }`}
              >
                {runningSyncsCount > 0
                  ? t('fileManager.runningSyncs', { count: runningSyncsCount })
                  : syncItems.length}
              </span>
            </button>
          </div>
        </div>

        {subTab === 'browser' && (
          <span className="text-[11.5px] text-fg-muted hidden lg:inline">
            {t('fileBrowser.hintRightClick')}
          </span>
        )}
      </div>

      {/* Subview 1: File Browser (kept mounted to preserve panes & queue) */}
      <div className={subTab === 'browser' ? 'flex-1 min-h-0' : 'hidden flex-1 min-h-0'}>
        <FileBrowserView
          active={active && subTab === 'browser'}
          adb={adb}
          servers={servers}
          serverStatuses={serverStatuses}
          transfers={transfers}
          onConnectServer={onConnectServer}
          onToast={onToast}
          onCancelTransfer={onCancelTransfer}
          onClearFinishedTransfers={onClearFinishedTransfers}
          onModalStateChange={onBrowserModalChange}
        />
      </div>

      {/* Subview 2: File Sync (original feature cleanly demoted, kept mounted) */}
      <div className={subTab === 'sync' ? 'flex-1 min-h-0' : 'hidden flex-1 min-h-0'}>
        <FileSyncView
          embedded
          adb={adb}
          servers={servers}
          serverStatuses={serverStatuses}
          syncItems={syncItems}
          syncRuntimes={syncRuntimes}
          logs={logs}
          logPanelOpen={logPanelOpen}
          onToggleLogPanel={onToggleLogPanel}
          onOpenAddSync={onOpenAddSync}
          onOpenEditSync={onOpenEditSync}
          onDeleteSync={onDeleteSync}
          onFlipDirection={onFlipDirection}
          onStartSingleSync={onStartSingleSync}
          onCancelSingleSync={onCancelSingleSync}
          onStartContinuousSync={onStartContinuousSync}
          onStopContinuousSync={onStopContinuousSync}
          onOpenLocalFolder={onOpenLocalFolder}
          onClearLogs={onClearLogs}
          onConnectServer={onConnectServer}
        />
      </div>
    </div>
  )
}
