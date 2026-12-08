import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react'
import { adbTargetId } from '@shared/terminalCwd'
import type { AdbSettings, AdbStatus, FileBrowserTransferItem } from '@shared/types'
import type {
  QuickCommandGroup,
  QuickCommandImportPreview,
  QuickCommandItem,
  ServerProfile,
  SyncItem
} from '@shared/types'
import { getServerDisplayName } from '@shared/pathSafety'
import { useWorkbench } from './hooks/useWorkbench'
import { I18nProvider, translate } from './i18n'
import { TopBar } from './components/TopBar'
import { Sidebar } from './components/Sidebar'
import { DevicesView } from './components/DevicesView'
import { FileManagementView } from './components/FileManagementView'
import { TerminalView } from './components/TerminalView'
import { QuickCommandsPanel } from './components/QuickCommandsPanel'
import { QuickCommandModal } from './components/QuickCommandModal'
import { QuickCommandGroupModal } from './components/QuickCommandGroupModal'
import { QuickCommandExportModal } from './components/QuickCommandExportModal'
import { QuickCommandImportModal } from './components/QuickCommandImportModal'
import { ServerModal } from './components/ServerModal'
import { LocalSshManagerModal } from './components/LocalSshManagerModal'
import { SyncItemModal } from './components/SyncItemModal'
import { TerminalPresetsModal, type PresetTarget } from './components/TerminalPresetsModal'
import {
  AboutModal,
  ChangelogModal,
  SettingsModal,
  ShortcutsModal
} from './components/AppInfoModals'
import { ConfirmDialog } from './components/ConfirmDialog'

export default function App(): React.JSX.Element {
  const wb = useWorkbench()

  // Device & Sync modal states
  const [serverModalOpen, setServerModalOpen] = useState(false)
  const [localSshManagerOpen, setLocalSshManagerOpen] = useState(false)
  const [editingServer, setEditingServer] = useState<ServerProfile | null>(null)
  const [deletingServer, setDeletingServer] = useState<ServerProfile | null>(null)
  const [deletingServerBusy, setDeletingServerBusy] = useState(false)

  const [syncModalOpen, setSyncModalOpen] = useState(false)
  const [editingSyncItem, setEditingSyncItem] = useState<SyncItem | null>(null)
  const [syncDefaultServerId, setSyncDefaultServerId] = useState<string | undefined>(undefined)

  const [presetsModalOpen, setPresetsModalOpen] = useState(false)
  const [presetsInitialTargetId, setPresetsInitialTargetId] = useState<string | undefined>(
    undefined
  )

  // Quick Commands modal states
  const [quickCmdModalOpen, setQuickCmdModalOpen] = useState(false)
  const [editingQuickCmd, setEditingQuickCmd] = useState<QuickCommandItem | null>(null)
  const [quickCmdDefaultGroupId, setQuickCmdDefaultGroupId] = useState<string | undefined>(
    undefined
  )
  const [quickCmdInitialCommand, setQuickCmdInitialCommand] = useState<string | undefined>(
    undefined
  )

  const [quickGroupModalOpen, setQuickGroupModalOpen] = useState(false)
  const [editingQuickGroup, setEditingQuickGroup] = useState<QuickCommandGroup | null>(null)

  const [quickExportModalOpen, setQuickExportModalOpen] = useState(false)
  const [quickImportPreview, setQuickImportPreview] = useState<QuickCommandImportPreview | null>(
    null
  )

  // App Info modals
  const [aboutModalOpen, setAboutModalOpen] = useState(false)
  const [settingsModalOpen, setSettingsModalOpen] = useState(false)
  const [adb, setAdb] = useState<AdbStatus>({ enabled: false, manualPath: '', devices: [], refreshing: false })
  const [fbTransfers, setFbTransfers] = useState<FileBrowserTransferItem[]>([])
  const [fbModalOpen, setFbModalOpen] = useState(false)
  useEffect(() => {
    let active = true
    let observed = false
    const unsubscribe = window.api.onAdbStatusChanged((status) => {
      observed = true
      setAdb(status)
    })
    void window.api.getAdbStatus().then((status) => { if (active && !observed) setAdb(status) }).catch(console.error)
    return () => { active = false; unsubscribe() }
  }, [])
  useEffect(() => {
    let active = true
    void window.api
      .fbGetTransfers()
      .then((list) => {
        if (active) setFbTransfers(list)
      })
      .catch(console.error)
    const unsubscribe = window.api.onFbTransferChanged((item) => {
      setFbTransfers((prev) => {
        const idx = prev.findIndex((x) => x.id === item.id)
        if (idx >= 0) {
          const next = [...prev]
          next[idx] = item
          return next
        }
        return [item, ...prev].slice(0, 200)
      })
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [])
  useEffect(() => {
    if ((wb.activeView === 'devices' || wb.activeView === 'sync') && adb.executable) {
      void window.api.refreshAdbDevices().catch(console.error)
    }
  }, [wb.activeView, adb.executable])

  const saveAdbSettings = async (settings: AdbSettings) => {
    try { await window.api.setAdbSettings(settings) } catch (error) { wb.addToast(String(error), 'danger') }
  }
  const detectAdb = async () => {
    try { await window.api.detectAdb() } catch (error) { wb.addToast(String(error), 'danger') }
  }
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState(false)
  const [changelogModalOpen, setChangelogModalOpen] = useState(false)

  const anyModalOpen =
    serverModalOpen ||
    localSshManagerOpen ||
    Boolean(deletingServer) ||
    syncModalOpen ||
    presetsModalOpen ||
    quickCmdModalOpen ||
    quickGroupModalOpen ||
    quickExportModalOpen ||
    Boolean(quickImportPreview) ||
    aboutModalOpen ||
    settingsModalOpen ||
    shortcutsModalOpen ||
    changelogModalOpen ||
    fbModalOpen

  const activeFileTaskCount =
    wb.globalStats.activeTasks +
    fbTransfers.filter((tr) => tr.status === 'running').length

  const presetTargets = useMemo<PresetTarget[]>(() => {
    const sshTargets: PresetTarget[] = wb.servers.map((s) => ({
      id: s.id,
      name: getServerDisplayName(s),
      kind: 'ssh'
    }))
    const builtinTargets: PresetTarget[] = wb.builtinEnvs.map((e) => ({
      id: e.id,
      name: e.name,
      kind: e.kind
    }))
    const adbIds = new Set([
      ...adb.devices.map(({ serial }) => adbTargetId(serial)),
      ...wb.terminalPresets.map(({ serverId }) => serverId).filter((id) => id.startsWith('adb:')),
      ...wb.allTerminalTabs.filter(({ sourceKind }) => sourceKind === 'adb').map(({ serverId }) => serverId)
    ])
    const adbTargets = [...adbIds].map((id): PresetTarget => ({ id, name: id.slice(4), kind: 'adb' }))
    return [...sshTargets, ...builtinTargets, ...adbTargets]
  }, [wb.servers, wb.builtinEnvs, wb.terminalPresets, wb.allTerminalTabs, adb.devices])

  const activeTargetSummary = useMemo<{ name?: string; hasTarget: boolean }>(() => {
    if (wb.activeTerminalTab) {
      if (wb.activeTerminalTab.sourceKind !== 'ssh') {
        const env = wb.builtinEnvs.find((e) => e.id === wb.activeTerminalTab?.serverId)
        return {
          name: env ? `${env.name} · ${wb.activeTerminalTab.title}` : wb.activeTerminalTab.title,
          hasTarget: wb.activeTerminalTab.status === 'running'
        }
      }
      if (wb.serverStatuses[wb.activeTerminalTab.serverId]?.state === 'connected') {
        const srv = wb.servers.find((s) => s.id === wb.activeTerminalTab?.serverId)
        return {
          name: srv ? getServerDisplayName(srv) : wb.activeTerminalTab.title,
          hasTarget: true
        }
      }
    }
    if (wb.firstOnlineServerId) {
      const srv = wb.servers.find((s) => s.id === wb.firstOnlineServerId)
      return { name: srv ? getServerDisplayName(srv) : undefined, hasTarget: Boolean(srv) }
    }
    const fallbackEnv =
      wb.builtinEnvs.find((e) => e.visibleInTerminal && e.kind === 'local') ??
      wb.builtinEnvs.find((e) => e.visibleInTerminal)
    if (fallbackEnv) {
      return { name: fallbackEnv.name, hasTarget: true }
    }
    return { name: undefined, hasTarget: false }
  }, [
    wb.activeTerminalTab,
    wb.builtinEnvs,
    wb.serverStatuses,
    wb.firstOnlineServerId,
    wb.servers
  ])

  // Global keyboard shortcuts (Ctrl+N, Ctrl+Shift+T, Ctrl+L)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (anyModalOpen) return
      const target = e.target as HTMLElement | null
      const isInputFocused =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)

      // Ctrl + N: Add sync item when on sync view
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') {
        if (!isInputFocused && wb.activeView === 'sync') {
          e.preventDefault()
          setEditingSyncItem(null)
          setSyncDefaultServerId(undefined)
          setSyncModalOpen(true)
        }
        return
      }

      // Ctrl + Shift + T: New terminal tab on active target (built-in or online SSH)
      if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
        const activeTab = wb.activeTerminalTab
        if (activeTab?.sourceKind === 'adb') {
          e.preventDefault()
          wb.setActiveView('terminal')
          window.requestAnimationFrame(() => document.getElementById('nexterm-new-terminal')?.click())
          return
        }
        const targetId =
          activeTab &&
          (activeTab.sourceKind !== 'ssh' ||
            wb.serverStatuses[activeTab.serverId]?.state === 'connected')
            ? activeTab.serverId
            : wb.firstOnlineServerId ??
              wb.builtinEnvs.find((env) => env.visibleInTerminal && env.kind === 'local')?.id ??
              wb.builtinEnvs.find((env) => env.visibleInTerminal)?.id
        if (targetId) {
          e.preventDefault()
          wb.setActiveView('terminal')
          const defaultPreset = wb.terminalPresets.find(
            (p) => p.serverId === targetId && p.isDefault
          )
          const builtinEnv = wb.builtinEnvs.find((env) => env.id === targetId)
          void wb.createTerminalTab({
            serverId: targetId,
            sourceKind: builtinEnv ? builtinEnv.kind : 'ssh',
            presetId: defaultPreset?.id,
            title: defaultPreset?.name ?? builtinEnv?.name,
            remotePath: defaultPreset?.remotePath
          })
        } else {
          e.preventDefault()
          wb.addToast(translate(wb.language, 'toast.noTerminalTarget'), 'warning')
        }
        return
      }

      // Ctrl + L: Toggle log panel in FileSync, or clear terminal in Terminal
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        if (wb.activeView === 'sync' && !isInputFocused) {
          e.preventDefault()
          wb.setLogPanelOpen((v) => !v)
        } else if (wb.activeView === 'terminal' && wb.activeTerminalTab) {
          e.preventDefault()
          wb.clearTerminalTab(wb.activeTerminalTab.id)
        }
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [anyModalOpen, wb])

  const handleConfirmDeleteServer = async () => {
    if (!deletingServer) return
    setDeletingServerBusy(true)
    try {
      await wb.deleteServer(deletingServer.id)
      setDeletingServer(null)
    } finally {
      setDeletingServerBusy(false)
    }
  }

  const handleStartQuickCommandImport = async () => {
    const res = await wb.pickQuickCommandsImportFile()
    if (res.ok && res.data) {
      setQuickImportPreview(res.data)
    }
  }

  const handleOpenPresetsModal = (targetId?: string) => {
    setPresetsInitialTargetId(targetId ?? wb.activeTerminalServerId)
    setPresetsModalOpen(true)
  }

  return (
    <I18nProvider language={wb.language} setLanguage={wb.setLanguage}>
    <div className="h-screen w-screen flex flex-col overflow-hidden bg-surface-base text-fg-primary">
      {/* Top Global Menu Bar (38px integrated title bar) */}
      <TopBar
        globalStats={wb.globalStats}
        sidebarVisible={wb.sidebarVisible}
        sidebarCollapsed={wb.sidebarCollapsed}
        logPanelOpen={wb.logPanelOpen}
        alwaysOnTop={wb.alwaysOnTop}
        terminalFontSize={wb.terminalFontSize}
        onNavigateView={wb.setActiveView}
        onToggleSidebarVisible={() => wb.setSidebarVisible((v) => !v)}
        onToggleSidebarCollapsed={() => {
          wb.setSidebarVisible(true)
          wb.setSidebarCollapsed((v) => !v)
        }}
        onToggleLogPanel={() => {
          wb.setActiveView('sync')
          wb.setLogPanelOpen((v) => !v)
        }}
        onAdjustFontSize={wb.adjustTerminalFontSize}
        onResetFontSize={wb.resetTerminalFontSize}
        onToggleAlwaysOnTop={() => void wb.toggleAlwaysOnTop()}
        onOpenAbout={() => setAboutModalOpen(true)}
        onCheckUpdate={() => void window.api.getEnvInfo().then(({ appVersion }) =>
          wb.addToast(translate(wb.language, 'toast.currentVersion', { version: appVersion }), 'info')
        ).catch(console.error)}
        onOpenSettings={() => setSettingsModalOpen(true)}
        onOpenShortcuts={() => setShortcutsModalOpen(true)}
        onOpenChangelog={() => setChangelogModalOpen(true)}
        onQuitApp={() => void wb.quitApp()}
      />

      {/* Workbench Main Frame */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Permanently Unlocked Sidebar */}
        {wb.sidebarVisible && (
          <Sidebar
            activeView={wb.activeView}
            collapsed={wb.sidebarCollapsed}
            onlineCount={wb.globalStats.onlineCount}
            totalServers={wb.globalStats.totalServers}
            interruptedCount={wb.globalStats.interruptedCount}
            terminalTabCount={wb.globalStats.totalTerminalTabs}
            syncCount={activeFileTaskCount}
            onSelectView={wb.setActiveView}
            onToggleCollapse={() => wb.setSidebarCollapsed((v) => !v)}
          />
        )}

        {/* Workspace Area (views kept mounted for seamless switching & PTY preservation) */}
        <main className="flex-1 min-w-0 min-h-0 relative overflow-hidden">
          {/* 1. Devices View */}
          <div className={wb.activeView === 'devices' ? 'h-full' : 'hidden h-full'}>
            <DevicesView
              adb={adb}
              onRefreshAdb={() => void window.api.refreshAdbDevices().catch(console.error)}
              servers={wb.servers}
              builtinEnvs={wb.builtinEnvs}
              serverStatuses={wb.serverStatuses}
              terminalTabsByServer={wb.terminalTabsByServer}
              terminalPresets={wb.terminalPresets}
              onConnectServer={(id) => void wb.connectServer(id)}
              onCancelConnect={(id) => void wb.cancelConnect(id)}
              onDisconnectServer={(id) => void wb.disconnectServer(id)}
              onManageLocalSsh={() => setLocalSshManagerOpen(true)}
              onOpenAddServer={() => {
                setEditingServer(null)
                setServerModalOpen(true)
              }}
              onOpenEditServer={(srv) => {
                setEditingServer(srv)
                setServerModalOpen(true)
              }}
              onRequestDeleteServer={(srv) => setDeletingServer(srv)}
              onOpenPresetsModal={handleOpenPresetsModal}
              onToggleBuiltinVisibility={(envId, visible) =>
                void wb.setBuiltinEnvVisibility(envId, visible)
              }
            />
          </div>

          {/* 2. File Management View (File Browser + File Sync) */}
          <div className={wb.activeView === 'sync' ? 'h-full' : 'hidden h-full'}>
            <FileManagementView
              active={wb.activeView === 'sync'}
              adb={adb}
              servers={wb.servers}
              serverStatuses={wb.serverStatuses}
              syncItems={wb.syncItems}
              syncRuntimes={wb.syncRuntimes}
              logs={wb.logs}
              logPanelOpen={wb.logPanelOpen}
              transfers={fbTransfers}
              onToggleLogPanel={() => wb.setLogPanelOpen((v) => !v)}
              onOpenAddSync={(defaultServerId) => {
                setEditingSyncItem(null)
                setSyncDefaultServerId(defaultServerId)
                setSyncModalOpen(true)
              }}
              onOpenEditSync={(item) => {
                setEditingSyncItem(item)
                setSyncDefaultServerId(item.serverId)
                setSyncModalOpen(true)
              }}
              onDeleteSync={wb.deleteSyncItem}
              onFlipDirection={wb.flipSyncDirection}
              onStartSingleSync={wb.startSingleSync}
              onCancelSingleSync={wb.cancelSingleSync}
              onStartContinuousSync={wb.startContinuousSync}
              onStopContinuousSync={wb.stopContinuousSync}
              onOpenLocalFolder={wb.openLocalFolder}
              onClearLogs={wb.clearServerLogs}
              onConnectServer={(id) => void wb.connectServer(id)}
              onToast={wb.addToast}
              onCancelTransfer={(id) => void window.api.fbCancelTransfer(id)}
              onClearFinishedTransfers={() => {
                void window.api.fbClearFinishedTransfers()
                setFbTransfers((prev) => prev.filter((tr) => tr.status === 'running'))
              }}
              onBrowserModalChange={setFbModalOpen}
            />
          </div>

          {/* 3. Cross-Device Interactive Terminal + Slide-out Quick Commands Panel */}
          <div
            className={wb.activeView === 'terminal' ? 'h-full flex min-w-0' : 'hidden h-full'}
          >
            {wb.quickCmdPanelOpen && (
              <QuickCommandsPanel
                activeTargetServerName={activeTargetSummary.name}
                hasOnlineTarget={activeTargetSummary.hasTarget}
                activeTerminalSourceKind={wb.activeTerminalTab?.sourceKind}
                activeTerminalTitle={wb.activeTerminalTab?.title}
                groups={wb.currentQuickCommandGroups}
                items={wb.currentQuickCommandItems}
                onOpenAddCommand={(defaultGroupId) => {
                  setEditingQuickCmd(null)
                  setQuickCmdDefaultGroupId(defaultGroupId)
                  setQuickCmdInitialCommand(undefined)
                  setQuickCmdModalOpen(true)
                }}
                onOpenEditCommand={(item) => {
                  setEditingQuickCmd(item)
                  setQuickCmdDefaultGroupId(undefined)
                  setQuickCmdInitialCommand(undefined)
                  setQuickCmdModalOpen(true)
                }}
                onDeleteCommand={wb.deleteQuickCommandItem}
                onOpenAddGroup={() => {
                  setEditingQuickGroup(null)
                  setQuickGroupModalOpen(true)
                }}
                onOpenEditGroup={(group) => {
                  setEditingQuickGroup(group)
                  setQuickGroupModalOpen(true)
                }}
                onDeleteGroup={wb.deleteQuickCommandGroup}
                onToggleGroupCollapse={wb.toggleQuickCommandGroupCollapse}
                onExecuteCommand={wb.executeQuickCommand}
                onOpenExportModal={() => setQuickExportModalOpen(true)}
                onStartImport={() => void handleStartQuickCommandImport()}
              />
            )}

            <div className="flex-1 min-w-0 h-full">
              <TerminalView
                adb={adb}
                visible={wb.activeView === 'terminal'}
                servers={wb.servers}
                builtinEnvs={wb.builtinEnvs}
                serverStatuses={wb.serverStatuses}
                allTabs={wb.allTerminalTabs}
                visibleTabs={wb.visibleTerminalTabs}
                activeTab={wb.activeTerminalTab}
                filterIds={wb.terminalFilterIds}
                allPresets={wb.terminalPresets}
                fontSize={wb.terminalFontSize}
                quickCmdPanelOpen={wb.quickCmdPanelOpen}
                quickCmdCount={wb.currentQuickCommandItems.length}
                onToggleQuickCmdPanel={wb.toggleQuickCmdPanel}
                onAdjustFontSize={wb.adjustTerminalFontSize}
                onResetFontSize={wb.resetTerminalFontSize}
                onToggleFilter={wb.toggleTerminalFilter}
                onClearFilter={wb.clearTerminalFilter}
                onSelectTab={wb.setActiveTerminalTab}
                onCreateTab={wb.createTerminalTab}
                onDuplicateTab={wb.duplicateTerminalTab}
                onRenameTab={wb.renameTerminalTab}
                onReconnectTab={wb.reconnectTerminalTab}
                onCloseTab={wb.closeTerminalTab}
                onClearTab={wb.clearTerminalTab}
                onConnectServer={(id) => void wb.connectServer(id)}
                onNavigateDevices={() => wb.setActiveView('devices')}
                onOpenPresetsModal={handleOpenPresetsModal}
                onSaveSelectionAsQuickCommand={(commandText) => {
                  setEditingQuickCmd(null)
                  setQuickCmdDefaultGroupId(undefined)
                  setQuickCmdInitialCommand(commandText)
                  setQuickCmdModalOpen(true)
                }}
                onNotify={wb.addToast}
                subscribeOutput={wb.subscribeTerminalOutput}
                registerClear={wb.registerTerminalClear}
              />
            </div>
          </div>
        </main>
      </div>

      {/* Add / Edit Server Modal */}
      <ServerModal
        open={serverModalOpen}
        editingServer={editingServer}
        servers={wb.servers}
        onClose={() => setServerModalOpen(false)}
        onSave={wb.saveServer}
        onImported={wb.refreshServersAfterSshImport}
        onNotify={wb.addToast}
      />
      {localSshManagerOpen && (
        <LocalSshManagerModal fontSize={wb.defaultTerminalFontSize}
          onClose={() => setLocalSshManagerOpen(false)} onNotify={wb.addToast} />
      )}

      {/* Add / Edit Sync Item Modal */}
      <SyncItemModal
        adb={adb}
        open={syncModalOpen}
        servers={wb.servers}
        defaultServerId={syncDefaultServerId}
        editingItem={editingSyncItem}
        onClose={() => setSyncModalOpen(false)}
        onSave={wb.saveSyncItem}
      />

      {/* Terminal Workdir Presets Modal */}
      <TerminalPresetsModal
        open={presetsModalOpen}
        targets={presetTargets}
        initialTargetId={presetsInitialTargetId}
        allPresets={wb.terminalPresets}
        onClose={() => setPresetsModalOpen(false)}
        onSavePreset={wb.saveTerminalPreset}
        onDeletePreset={wb.deleteTerminalPreset}
        onSetDefaultPreset={wb.setDefaultTerminalPreset}
      />

      {/* Quick Command Add / Edit Modal */}
      <QuickCommandModal
        open={quickCmdModalOpen}
        editingItem={editingQuickCmd}
        groups={wb.currentQuickCommandGroups}
        defaultGroupId={quickCmdDefaultGroupId}
        initialCommand={quickCmdInitialCommand}
        onClose={() => {
          setQuickCmdModalOpen(false)
          setQuickCmdInitialCommand(undefined)
        }}
        onSave={wb.saveQuickCommandItem}
      />

      {/* Quick Command Group Add / Edit Modal */}
      <QuickCommandGroupModal
        open={quickGroupModalOpen}
        editingGroup={editingQuickGroup}
        selectedServerId={wb.activeTerminalServerId}
        onClose={() => setQuickGroupModalOpen(false)}
        onSave={wb.saveQuickCommandGroup}
      />

      {/* Quick Command Export Modal */}
      <QuickCommandExportModal
        open={quickExportModalOpen}
        groups={wb.currentQuickCommandGroups}
        items={wb.currentQuickCommandItems}
        onClose={() => setQuickExportModalOpen(false)}
        onExport={wb.exportQuickCommandsToFile}
      />

      {/* Quick Command Import Preview Modal */}
      <QuickCommandImportModal
        open={Boolean(quickImportPreview)}
        preview={quickImportPreview}
        selectedServerId={wb.activeTerminalServerId}
        onClose={() => setQuickImportPreview(null)}
        onConfirmImport={wb.importQuickCommandsFromFile}
      />

      {/* App Info Modals */}
      <AboutModal open={aboutModalOpen} onClose={() => setAboutModalOpen(false)} />
      <SettingsModal
        adb={adb}
        onSetAdb={saveAdbSettings}
        onDetectAdb={detectAdb}
        open={settingsModalOpen}
        theme={wb.theme}
        onSetTheme={(t) => void wb.setTheme(t)}
        onOpenConfigDir={() => void wb.openConfigDir()}
        onClose={() => setSettingsModalOpen(false)}
      />
      <ShortcutsModal open={shortcutsModalOpen} onClose={() => setShortcutsModalOpen(false)} />
      <ChangelogModal open={changelogModalOpen} onClose={() => setChangelogModalOpen(false)} />

      {/* Delete Server Confirm Dialog */}
      {deletingServer && (
        <ConfirmDialog
          open={true}
          busy={deletingServerBusy}
          title={translate(wb.language, 'devices.deleteTitle')}
          confirmLabel={translate(wb.language, 'common.delete')}
          variant="danger"
          onConfirm={() => void handleConfirmDeleteServer()}
          onCancel={() => setDeletingServer(null)}
        >
          <p>
            {translate(wb.language, 'devices.deleteConfirmLead', {
              name: getServerDisplayName(deletingServer)
            })}{' '}
            (
            <span className="font-mono-num text-[12.5px]">
              {deletingServer.username}@{deletingServer.primaryHost}:{deletingServer.port}
            </span>
            )?
          </p>
          <p className="text-[12px] text-fg-secondary">
            {translate(wb.language, 'devices.deleteConfirmNote')}
          </p>
        </ConfirmDialog>
      )}

      {/* Lightweight Toast Stack */}
      {wb.toasts.length > 0 && (
        <div className="fixed right-4 bottom-12 z-50 flex flex-col gap-2 max-w-[380px] pointer-events-none">
          {wb.toasts.map((toast) => {
            const styleClass =
              toast.variant === 'success'
                ? 'border-status-success-border bg-status-success-bg text-status-success-fg'
                : toast.variant === 'warning'
                  ? 'border-status-warning-border bg-status-warning-bg text-status-warning-fg'
                  : toast.variant === 'danger'
                    ? 'border-status-danger-border bg-status-danger-bg text-status-danger-fg'
                    : 'border-stroke-strong bg-surface-card text-fg-primary'
            const Icon =
              toast.variant === 'success'
                ? CheckCircle2
                : toast.variant === 'warning'
                  ? AlertTriangle
                  : toast.variant === 'danger'
                    ? XCircle
                    : Info

            return (
              <div
                key={toast.id}
                className={`pointer-events-auto flex items-start gap-2 px-3 py-2 rounded-md border shadow-fluent-dialog text-[12.5px] ${styleClass}`}
              >
                <Icon className="h-4 w-4 shrink-0 mt-0.5" strokeWidth={1.75} />
                <span className="flex-1 leading-snug">{toast.message}</span>
                <button
                  type="button"
                  onClick={() => wb.dismissToast(toast.id)}
                  className="opacity-70 hover:opacity-100 shrink-0"
                  aria-label={translate(wb.language, 'common.close')}
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
    </I18nProvider>
  )
}
