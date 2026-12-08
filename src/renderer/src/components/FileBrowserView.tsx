import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Clipboard,
  ClipboardCopy,
  Columns3,
  Copy,
  Download,
  File,
  FileCode2,
  FilePlus,
  Folder,
  FolderPlus,
  Home,
  Loader2,
  Pencil,
  Plug,
  RefreshCw,
  Scissors,
  Search,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import type {
  AdbStatus,
  FileBrowserEntry,
  FileBrowserTarget,
  FileBrowserTransferItem,
  ServerProfile,
  ServerRuntimeStatus
} from '@shared/types'
import { getServerDisplayName } from '@shared/pathSafety'
import { ConfirmDialog } from './ConfirmDialog'
import { FileTextEditorModal } from './FileTextEditorModal'
import {
  canPasteIntoTarget,
  formatBytes,
  formatMtime,
  getParentPath,
  getTargetKey,
  isQuickEditableEntry,
  MAX_FILE_BROWSER_PANES,
  splitBreadcrumbs
} from './fileBrowserUtils'
import { useI18n } from '../i18n'

interface FileBrowserPaneState {
  id: string
  path: string
  history: string[]
  historyIdx: number
  entries: FileBrowserEntry[]
  loading: boolean
  error: string | null
  editingPath: boolean
  pathDraft: string
  search: string
  showHidden: boolean
  sortBy: 'name' | 'size' | 'mtime'
  sortAsc: boolean
  selectedPaths: string[]
}

interface DevicePanesState {
  activePaneId: string
  panes: FileBrowserPaneState[]
}

interface ClipboardState {
  targetKey: string
  targetLabel: string
  sourcePath: string
  mode: 'copy' | 'cut'
  paths: string[]
}

interface ContextMenuState {
  kind: 'row' | 'blank'
  x: number
  y: number
  paneId: string
  entry?: FileBrowserEntry
}

interface InputDialogState {
  paneId: string
  mode: 'folder' | 'file' | 'rename'
  targetPath?: string
  originalName?: string
  value: string
  busy: boolean
}

interface DeleteDialogState {
  paneId: string
  paths: string[]
  names: string[]
  busy: boolean
}

interface EditorDialogState {
  paneId: string
  path: string
  name: string
}

interface FileBrowserViewProps {
  active: boolean
  adb: AdbStatus
  servers: ServerProfile[]
  serverStatuses: Record<string, ServerRuntimeStatus>
  transfers: FileBrowserTransferItem[]
  onConnectServer: (serverId: string) => void
  onToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'danger') => void
  onCancelTransfer: (transferId: string) => void
  onClearFinishedTransfers: () => void
  onModalStateChange?: (open: boolean) => void
}

let paneSeq = 1
function createPane(initialPath: string): FileBrowserPaneState {
  return {
    id: `fb-pane-${paneSeq++}`,
    path: initialPath,
    history: [initialPath],
    historyIdx: 0,
    entries: [],
    loading: false,
    error: null,
    editingPath: false,
    pathDraft: initialPath,
    search: '',
    showHidden: false,
    sortBy: 'name',
    sortAsc: true,
    selectedPaths: []
  }
}

interface DeviceOption {
  key: string
  target: FileBrowserTarget
  label: string
  subtitle: string
  online: boolean
  connecting: boolean
  proto: 'SFTP' | 'ADB'
}

export function FileBrowserView({
  active,
  adb,
  servers,
  serverStatuses,
  transfers,
  onConnectServer,
  onToast,
  onCancelTransfer,
  onClearFinishedTransfers,
  onModalStateChange
}: FileBrowserViewProps): React.JSX.Element {
  const { t } = useI18n()

  const deviceOptions = useMemo<DeviceOption[]>(() => {
    const sshOpts: DeviceOption[] = servers.map((srv) => {
      const st = serverStatuses[srv.id]?.state ?? 'disconnected'
      return {
        key: getTargetKey({ kind: 'ssh', serverId: srv.id }),
        target: { kind: 'ssh', serverId: srv.id },
        label: getServerDisplayName(srv),
        subtitle: `${srv.username}@${srv.primaryHost}`,
        online: st === 'connected',
        connecting: st === 'connecting',
        proto: 'SFTP'
      }
    })
    const adbOpts: DeviceOption[] = adb.enabled
      ? adb.devices
          .filter((d) => d.state === 'device')
          .map((d) => ({
            key: getTargetKey({ kind: 'adb', serial: d.serial }),
            target: { kind: 'adb', serial: d.serial },
            label: d.serial,
            subtitle: 'ADB',
            online: true,
            connecting: false,
            proto: 'ADB'
          }))
      : []
    return [...sshOpts, ...adbOpts]
  }, [servers, serverStatuses, adb])

  const [selectedKey, setSelectedKey] = useState<string>('')
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false)
  const [panesByDevice, setPanesByDevice] = useState<Record<string, DevicePanesState>>({})
  const [clipboard, setClipboard] = useState<ClipboardState | null>(null)
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null)
  const [inputDialog, setInputDialog] = useState<InputDialogState | null>(null)
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogState | null>(null)
  const [editorDialog, setEditorDialog] = useState<EditorDialogState | null>(null)
  const [queueOpen, setQueueOpen] = useState(true)
  const [dropHoverPaneId, setDropHoverPaneId] = useState<string | null>(null)

  const paneDomRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const loadedOnceRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    onModalStateChange?.(Boolean(inputDialog || deleteDialog || editorDialog))
  }, [inputDialog, deleteDialog, editorDialog, onModalStateChange])

  // Auto-select first online device (or first available) if none selected or disappeared
  useEffect(() => {
    if (deviceOptions.length === 0) {
      if (selectedKey !== '') setSelectedKey('')
      return
    }
    if (selectedKey && deviceOptions.some((d) => d.key === selectedKey)) {
      return
    }
    const preferred = deviceOptions.find((d) => d.online) ?? deviceOptions[0]
    setSelectedKey(preferred.key)
  }, [deviceOptions, selectedKey])

  const currentDevice = useMemo(
    () => deviceOptions.find((d) => d.key === selectedKey) ?? null,
    [deviceOptions, selectedKey]
  )

  const currentDevicePanes = useMemo<DevicePanesState | null>(() => {
    if (!currentDevice) return null
    return panesByDevice[currentDevice.key] ?? null
  }, [currentDevice, panesByDevice])

  const updatePane = useCallback(
    (deviceKey: string, paneId: string, updater: (p: FileBrowserPaneState) => FileBrowserPaneState) => {
      setPanesByDevice((prev) => {
        const ds = prev[deviceKey]
        if (!ds) return prev
        return {
          ...prev,
          [deviceKey]: {
            ...ds,
            panes: ds.panes.map((p) => (p.id === paneId ? updater(p) : p))
          }
        }
      })
    },
    []
  )

  const loadPaneDir = useCallback(
    async (
      device: DeviceOption,
      paneId: string,
      requestedPath: string,
      pushHistory: boolean
    ) => {
      updatePane(device.key, paneId, (p) => ({ ...p, loading: true, error: null, editingPath: false }))
      try {
        const res = await window.api.fbListDir(device.target, requestedPath)
        if (!res.ok || !res.data) {
          updatePane(device.key, paneId, (p) => ({
            ...p,
            loading: false,
            error: res.error ?? 'Failed to list directory'
          }))
          return
        }
        const resolved = res.data.resolvedPath
        const entries = res.data.entries
        updatePane(device.key, paneId, (p) => {
          let history = p.history
          let historyIdx = p.historyIdx
          if (pushHistory && resolved !== p.path) {
            history = [...p.history.slice(0, p.historyIdx + 1), resolved]
            historyIdx = history.length - 1
          } else if (history.length === 0) {
            history = [resolved]
            historyIdx = 0
          } else if (history[historyIdx] !== resolved) {
            history = history.map((h, i) => (i === historyIdx ? resolved : h))
          }
          return {
            ...p,
            path: resolved,
            pathDraft: resolved,
            history,
            historyIdx,
            entries,
            loading: false,
            error: null,
            selectedPaths: []
          }
        })
      } catch (err) {
        updatePane(device.key, paneId, (p) => ({
          ...p,
          loading: false,
          error: String(err)
        }))
      }
    },
    [updatePane]
  )

  // Initialize panes for a device when it becomes selected & online
  useEffect(() => {
    if (!currentDevice || !currentDevice.online) return
    const existing = panesByDevice[currentDevice.key]
    if (!existing) {
      const initialPath = currentDevice.proto === 'ADB' ? '/sdcard' : '~'
      const firstPane = createPane(initialPath)
      setPanesByDevice((prev) => {
        if (prev[currentDevice.key]) return prev
        return {
          ...prev,
          [currentDevice.key]: {
            activePaneId: firstPane.id,
            panes: [firstPane]
          }
        }
      })
      loadedOnceRef.current.add(firstPane.id)
      void loadPaneDir(currentDevice, firstPane.id, initialPath, false)
    } else {
      for (const pane of existing.panes) {
        if (!loadedOnceRef.current.has(pane.id) && pane.entries.length === 0 && !pane.loading) {
          loadedOnceRef.current.add(pane.id)
          void loadPaneDir(currentDevice, pane.id, pane.path, false)
        }
      }
    }
  }, [currentDevice, panesByDevice, loadPaneDir])

  // Refresh panes when uploads finish on current device
  const prevDoneIdsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const newlyDone = transfers.filter(
      (tr) => tr.status === 'done' && tr.direction === 'upload' && !prevDoneIdsRef.current.has(tr.id)
    )
    if (newlyDone.length === 0) return
    for (const tr of newlyDone) {
      prevDoneIdsRef.current.add(tr.id)
    }
    if (!currentDevice || !currentDevice.online || !currentDevicePanes) return
    for (const pane of currentDevicePanes.panes) {
      void loadPaneDir(currentDevice, pane.id, pane.path, false)
    }
  }, [transfers, currentDevice, currentDevicePanes, loadPaneDir])

  const activePane = useMemo(() => {
    if (!currentDevicePanes) return null
    return (
      currentDevicePanes.panes.find((p) => p.id === currentDevicePanes.activePaneId) ??
      currentDevicePanes.panes[0] ??
      null
    )
  }, [currentDevicePanes])

  const setActivePane = (paneId: string) => {
    if (!currentDevice) return
    setPanesByDevice((prev) => {
      const ds = prev[currentDevice.key]
      if (!ds || ds.activePaneId === paneId) return prev
      return { ...prev, [currentDevice.key]: { ...ds, activePaneId: paneId } }
    })
  }

  const handleAddPane = () => {
    if (!currentDevice || !currentDevice.online || !currentDevicePanes) return
    if (currentDevicePanes.panes.length >= MAX_FILE_BROWSER_PANES) {
      onToast(t('fileBrowser.maxPanesTip'), 'info')
      return
    }
    const basePath = activePane?.path ?? (currentDevice.proto === 'ADB' ? '/sdcard' : '~')
    const np = createPane(basePath)
    setPanesByDevice((prev) => {
      const ds = prev[currentDevice.key]
      if (!ds || ds.panes.length >= MAX_FILE_BROWSER_PANES) return prev
      return {
        ...prev,
        [currentDevice.key]: {
          activePaneId: np.id,
          panes: [...ds.panes, np]
        }
      }
    })
    loadedOnceRef.current.add(np.id)
    void loadPaneDir(currentDevice, np.id, basePath, false)
  }

  const handleClosePane = (paneId: string) => {
    if (!currentDevice || !currentDevicePanes || currentDevicePanes.panes.length <= 1) return
    setPanesByDevice((prev) => {
      const ds = prev[currentDevice.key]
      if (!ds || ds.panes.length <= 1) return prev
      const nextPanes = ds.panes.filter((p) => p.id !== paneId)
      const nextActive = ds.activePaneId === paneId ? nextPanes[0].id : ds.activePaneId
      return { ...prev, [currentDevice.key]: { activePaneId: nextActive, panes: nextPanes } }
    })
  }

  const handleRefreshAllVisibleForPath = useCallback(
    (device: DeviceOption, pathsToRefresh: string[]) => {
      const ds = panesByDevice[device.key]
      if (!ds) return
      const set = new Set(pathsToRefresh)
      for (const pane of ds.panes) {
        if (set.size === 0 || set.has(pane.path)) {
          void loadPaneDir(device, pane.id, pane.path, false)
        }
      }
    },
    [panesByDevice, loadPaneDir]
  )

  const handleCopyOrCut = useCallback(
    (pane: FileBrowserPaneState, mode: 'copy' | 'cut') => {
      if (!currentDevice || pane.selectedPaths.length === 0) return
      setClipboard({
        targetKey: currentDevice.key,
        targetLabel: currentDevice.label,
        sourcePath: pane.path,
        mode,
        paths: [...pane.selectedPaths]
      })
      onToast(
        t(mode === 'cut' ? 'fileBrowser.toastCut' : 'fileBrowser.toastCopied', {
          count: pane.selectedPaths.length
        }),
        'info'
      )
    },
    [currentDevice, onToast, t]
  )

  const handlePaste = useCallback(
    async (pane: FileBrowserPaneState) => {
      if (!currentDevice || !clipboard) return
      if (!canPasteIntoTarget(clipboard.targetKey, currentDevice.key)) {
        onToast(t('fileBrowser.ctxCrossDeviceHint'), 'warning')
        return
      }
      try {
        const res = await window.api.fbPaste(
          currentDevice.target,
          clipboard.paths,
          pane.path,
          clipboard.mode
        )
        if (!res.ok) {
          onToast(res.error ?? 'Paste failed', 'danger')
          return
        }
        const count = res.data ?? 0
        const srcDir = clipboard.sourcePath
        if (clipboard.mode === 'cut') {
          setClipboard(null)
        }
        if (count > 0) {
          onToast(t('fileBrowser.toastPasted', { count, path: pane.path }), 'success')
        }
        handleRefreshAllVisibleForPath(currentDevice, [pane.path, srcDir])
      } catch (err) {
        onToast(String(err), 'danger')
      }
    },
    [currentDevice, clipboard, onToast, t, handleRefreshAllVisibleForPath]
  )

  const handleUploadPick = async (pane: FileBrowserPaneState, mode: 'file' | 'directory') => {
    if (!currentDevice || !currentDevice.online) return
    try {
      const picked = await window.api.pickLocalPath({
        mode,
        title: t(mode === 'file' ? 'fileBrowser.pickUploadFile' : 'fileBrowser.pickUploadFolder')
      })
      if (!picked) return
      const res = await window.api.fbUpload(currentDevice.target, [picked], pane.path)
      if (!res.ok) {
        onToast(res.error ?? 'Upload failed', 'danger')
      } else {
        setQueueOpen(true)
      }
    } catch (err) {
      onToast(String(err), 'danger')
    }
  }

  const handleDownload = async (pane: FileBrowserPaneState, remotePaths: string[]) => {
    if (!currentDevice || !currentDevice.online || remotePaths.length === 0) return
    try {
      const pickedDir = await window.api.pickLocalPath({
        mode: 'directory',
        title: t('fileBrowser.pickDownloadDir')
      })
      if (!pickedDir) return
      const res = await window.api.fbDownload(currentDevice.target, remotePaths, pickedDir)
      if (!res.ok) {
        onToast(res.error ?? 'Download failed', 'danger')
      } else {
        setQueueOpen(true)
      }
    } catch (err) {
      onToast(String(err), 'danger')
    }
  }

  // Native Tauri drag-drop upload routed by drop coordinates to matching pane
  useEffect(() => {
    if (!active) return
    let unlisten: (() => void) | null = null
    let cancelled = false

    const hitTestPaneId = (physX: number, physY: number): string | null => {
      const dpr = window.devicePixelRatio || 1
      const cssX = physX / dpr
      const cssY = physY / dpr
      for (const [paneId, el] of Object.entries(paneDomRefs.current)) {
        if (!el) continue
        const rect = el.getBoundingClientRect()
        if (cssX >= rect.left && cssX <= rect.right && cssY >= rect.top && cssY <= rect.bottom) {
          return paneId
        }
      }
      return null
    }

    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          if (cancelled || !currentDevice || !currentDevice.online) return
          const payload = event.payload
          if (payload.type === 'enter' || payload.type === 'over') {
            setDropHoverPaneId(hitTestPaneId(payload.position.x, payload.position.y))
          } else if (payload.type === 'leave') {
            setDropHoverPaneId(null)
          } else if (payload.type === 'drop') {
            const targetPaneId =
              hitTestPaneId(payload.position.x, payload.position.y) ?? activePane?.id ?? null
            setDropHoverPaneId(null)
            const pane = currentDevicePanes?.panes.find((p) => p.id === targetPaneId)
            if (pane && payload.paths.length > 0) {
              void window.api
                .fbUpload(currentDevice.target, payload.paths, pane.path)
                .then((res) => {
                  if (!res.ok) {
                    onToast(res.error ?? 'Upload failed', 'danger')
                  } else {
                    setQueueOpen(true)
                  }
                })
                .catch((err) => onToast(String(err), 'danger'))
            }
          }
        })
        .then((fn) => {
          if (cancelled) fn()
          else unlisten = fn
        })
        .catch(() => {
          // Ignore outside Tauri runtime
        })
    } catch {
      // Ignore outside Tauri runtime
    }

    return () => {
      cancelled = true
      setDropHoverPaneId(null)
      unlisten?.()
    }
  }, [active, currentDevice, currentDevicePanes, activePane, onToast])

  // Global keyboard shortcuts for active pane
  useEffect(() => {
    if (!active || inputDialog || deleteDialog || editorDialog) return
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      if (!currentDevice?.online || !activePane) return

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && activePane.selectedPaths.length > 0) {
        e.preventDefault()
        handleCopyOrCut(activePane, 'copy')
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x' && activePane.selectedPaths.length > 0) {
        e.preventDefault()
        handleCopyOrCut(activePane, 'cut')
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && clipboard) {
        e.preventDefault()
        void handlePaste(activePane)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, inputDialog, deleteDialog, editorDialog, currentDevice, activePane, clipboard, handleCopyOrCut, handlePaste])

  // Close menus on outside click
  useEffect(() => {
    const closeAll = () => {
      setDeviceMenuOpen(false)
      setCtxMenu(null)
    }
    window.addEventListener('click', closeAll)
    return () => window.removeEventListener('click', closeAll)
  }, [])

  const handleConfirmInputDialog = async () => {
    if (!inputDialog || !currentDevice) return
    const val = inputDialog.value.trim()
    if (!val || val.includes('/') || val.includes('\\')) {
      onToast(t('fileBrowser.modalNamePlaceholder'), 'danger')
      return
    }
    const pane = currentDevicePanes?.panes.find((p) => p.id === inputDialog.paneId)
    if (!pane) return

    setInputDialog((prev) => (prev ? { ...prev, busy: true } : null))
    try {
      const res =
        inputDialog.mode === 'folder'
          ? await window.api.fbCreateDir(currentDevice.target, pane.path, val)
          : inputDialog.mode === 'file'
            ? await window.api.fbCreateFile(currentDevice.target, pane.path, val)
            : await window.api.fbRename(currentDevice.target, inputDialog.targetPath!, val)

      if (!res.ok) {
        onToast(res.error ?? 'Operation failed', 'danger')
        setInputDialog((prev) => (prev ? { ...prev, busy: false } : null))
        return
      }
      onToast(
        t(inputDialog.mode === 'rename' ? 'fileBrowser.toastRenamed' : 'fileBrowser.toastCreated', {
          name: val
        }),
        'success'
      )
      setInputDialog(null)
      handleRefreshAllVisibleForPath(currentDevice, [pane.path])
    } catch (err) {
      onToast(String(err), 'danger')
      setInputDialog((prev) => (prev ? { ...prev, busy: false } : null))
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteDialog || !currentDevice) return
    const pane = currentDevicePanes?.panes.find((p) => p.id === deleteDialog.paneId)
    if (!pane) return
    setDeleteDialog((prev) => (prev ? { ...prev, busy: true } : null))
    try {
      const res = await window.api.fbDelete(currentDevice.target, deleteDialog.paths)
      if (!res.ok) {
        onToast(res.error ?? 'Delete failed', 'danger')
        setDeleteDialog((prev) => (prev ? { ...prev, busy: false } : null))
        return
      }
      onToast(t('fileBrowser.toastDeleted', { count: deleteDialog.paths.length }), 'success')
      setDeleteDialog(null)
      handleRefreshAllVisibleForPath(currentDevice, [pane.path])
    } catch (err) {
      onToast(String(err), 'danger')
      setDeleteDialog((prev) => (prev ? { ...prev, busy: false } : null))
    }
  }

  const getFilteredSortedEntries = (pane: FileBrowserPaneState): FileBrowserEntry[] => {
    const q = pane.search.trim().toLowerCase()
    return pane.entries
      .filter((e) => (pane.showHidden || !e.isHidden) && (!q || e.name.toLowerCase().includes(q)))
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
        let cmp = 0
        if (pane.sortBy === 'name') cmp = a.name.localeCompare(b.name)
        else if (pane.sortBy === 'size') cmp = a.size - b.size
        else cmp = a.mtime - b.mtime
        return pane.sortAsc ? cmp : -cmp
      })
  }

  const panes = currentDevicePanes?.panes ?? []
  const paneCount = panes.length
  const runningTransfers = transfers.filter((tr) => tr.status === 'running').length
  const doneTransfers = transfers.filter((tr) => tr.status === 'done').length

  const sshOptions = deviceOptions.filter((d) => d.proto === 'SFTP')
  const adbOptions = deviceOptions.filter((d) => d.proto === 'ADB')

  const gridColsClass =
    paneCount >= 3 ? 'grid-cols-3' : paneCount === 2 ? 'grid-cols-2' : 'grid-cols-1'

  return (
    <div className="h-full flex flex-col min-h-0">
      {/* Global Device & Split Control Bar */}
      <div className="px-4 py-2 border-b border-stroke-default bg-surface-base flex items-center justify-between gap-2.5 flex-wrap shrink-0">
        <div className="flex items-center gap-2.5 flex-wrap">
          {/* Device Picker */}
          <div className="relative">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                setDeviceMenuOpen((v) => !v)
              }}
              className="h-8 min-w-[230px] max-w-[300px] px-2.5 rounded-md border border-stroke-default bg-surface-card hover:border-accent text-[12.5px] text-fg-primary flex items-center gap-2 transition-colors"
            >
              {currentDevice ? (
                <>
                  <span
                    className={`h-2 w-2 rounded-full shrink-0 ${
                      currentDevice.online
                        ? currentDevice.proto === 'ADB'
                          ? 'bg-status-success-fg'
                          : 'bg-status-success-fg'
                        : currentDevice.connecting
                          ? 'bg-status-warning-fg animate-fluent-pulse'
                          : 'bg-fg-muted'
                    }`}
                  />
                  <span
                    className={`font-mono text-[10.5px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                      currentDevice.proto === 'ADB'
                        ? 'bg-status-success-bg text-status-success-fg'
                        : 'bg-accent-soft text-accent'
                    }`}
                  >
                    {currentDevice.proto}
                  </span>
                  <span className="font-semibold truncate flex-1 text-left">
                    {currentDevice.label}
                  </span>
                </>
              ) : (
                <span className="text-fg-muted flex-1 text-left">
                  {t('fileBrowser.selectDevice')}
                </span>
              )}
              <ChevronDown className="h-3.5 w-3.5 text-fg-muted shrink-0" />
            </button>

            {deviceMenuOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute left-0 top-[calc(100%+4px)] z-40 min-w-[290px] max-h-[320px] overflow-y-auto rounded-lg border border-stroke-strong bg-surface-card shadow-fluent-dialog p-1.5"
              >
                {deviceOptions.length === 0 ? (
                  <div className="px-3 py-4 text-center text-[12px] text-fg-muted">
                    {t('fileBrowser.noDevices')}
                  </div>
                ) : (
                  <>
                    {sshOptions.length > 0 && (
                      <>
                        <div className="px-2 py-1 text-[11px] font-semibold text-fg-muted">
                          {t('fileBrowser.groupSsh')}
                        </div>
                        {sshOptions.map((d) => (
                          <button
                            key={d.key}
                            type="button"
                            onClick={() => {
                              setSelectedKey(d.key)
                              setDeviceMenuOpen(false)
                            }}
                            className={`w-full px-2 py-1.5 rounded-md text-[12.5px] flex items-center gap-2 text-left transition-colors ${
                              d.key === selectedKey
                                ? 'bg-accent-soft text-accent font-semibold'
                                : 'text-fg-primary hover:bg-surface-subtle'
                            }`}
                          >
                            <span
                              className={`h-2 w-2 rounded-full shrink-0 ${
                                d.online ? 'bg-status-success-fg' : 'bg-fg-muted'
                              }`}
                            />
                            <span className="truncate flex-1">{d.label}</span>
                            <span className="text-[11px] text-fg-muted shrink-0">
                              {d.online
                                ? `${panesByDevice[d.key]?.panes.length ?? 1}/${MAX_FILE_BROWSER_PANES}`
                                : t('adb.offline')}
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                    {adbOptions.length > 0 && (
                      <>
                        <div className="mt-1 pt-1.5 border-t border-stroke-default px-2 py-1 text-[11px] font-semibold text-fg-muted">
                          {t('fileBrowser.groupAdb')}
                        </div>
                        {adbOptions.map((d) => (
                          <button
                            key={d.key}
                            type="button"
                            onClick={() => {
                              setSelectedKey(d.key)
                              setDeviceMenuOpen(false)
                            }}
                            className={`w-full px-2 py-1.5 rounded-md text-[12.5px] flex items-center gap-2 text-left transition-colors ${
                              d.key === selectedKey
                                ? 'bg-accent-soft text-accent font-semibold'
                                : 'text-fg-primary hover:bg-surface-subtle'
                            }`}
                          >
                            <span className="h-2 w-2 rounded-full shrink-0 bg-status-success-fg" />
                            <span className="truncate flex-1">{d.label}</span>
                            <span className="text-[11px] text-fg-muted shrink-0">
                              {panesByDevice[d.key]?.panes.length ?? 1}/{MAX_FILE_BROWSER_PANES}
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {/* Add Split Pane Button (1..3) */}
          <button
            type="button"
            disabled={!currentDevice?.online || paneCount >= MAX_FILE_BROWSER_PANES}
            onClick={handleAddPane}
            title={t('fileBrowser.maxPanesTip')}
            className="h-8 px-2.5 rounded-md bg-accent hover:bg-accent-hover text-white text-[12px] font-medium inline-flex items-center gap-1.5 disabled:opacity-45 transition-colors"
          >
            <Columns3 className="h-3.5 w-3.5" />
            <span>+ {t('fileBrowser.addPane')}</span>
            <span className="font-mono text-[11px] opacity-90">
              ({Math.max(1, paneCount)}/{MAX_FILE_BROWSER_PANES})
            </span>
          </button>

          {/* Same-device Clipboard Pill */}
          {clipboard && (
            <span className="h-7 px-2.5 rounded-md bg-status-warning-bg text-status-warning-fg text-[11.5px] font-medium inline-flex items-center gap-1.5">
              {clipboard.mode === 'cut' ? (
                <Scissors className="h-3 w-3" />
              ) : (
                <Clipboard className="h-3 w-3" />
              )}
              <span>
                {t(
                  clipboard.mode === 'cut'
                    ? 'fileBrowser.clipboardCut'
                    : 'fileBrowser.clipboardCopied',
                  { count: clipboard.paths.length, device: clipboard.targetLabel }
                )}
                {currentDevice && !canPasteIntoTarget(clipboard.targetKey, currentDevice.key)
                  ? ` · ${t('fileBrowser.clipboardCrossHint')}`
                  : ''}
              </span>
              <button
                type="button"
                onClick={() => setClipboard(null)}
                className="ml-1 underline hover:opacity-80"
              >
                {t('common.clear')}
              </button>
            </span>
          )}
        </div>

        {/* Active Pane Quick Actions */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={!currentDevice?.online || !activePane}
            onClick={() => activePane && void handleUploadPick(activePane, 'file')}
            className="h-7 px-2.5 rounded-md border border-stroke-default bg-surface-card hover:bg-surface-subtle text-[12px] font-medium text-fg-primary inline-flex items-center gap-1.5 disabled:opacity-45"
          >
            <Upload className="h-3.5 w-3.5" />
            <span>{t('fileBrowser.uploadToActive')}</span>
          </button>
          <button
            type="button"
            disabled={!currentDevice?.online || !activePane}
            onClick={() =>
              activePane &&
              setInputDialog({
                paneId: activePane.id,
                mode: 'folder',
                value: '',
                busy: false
              })
            }
            className="h-7 px-2.5 rounded-md border border-stroke-default bg-surface-card hover:bg-surface-subtle text-[12px] font-medium text-fg-primary inline-flex items-center gap-1.5 disabled:opacity-45"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            <span>{t('fileBrowser.newFolder')}</span>
          </button>
          <button
            type="button"
            disabled={!currentDevice?.online || !activePane}
            onClick={() =>
              activePane &&
              setInputDialog({
                paneId: activePane.id,
                mode: 'file',
                value: '',
                busy: false
              })
            }
            className="h-7 px-2.5 rounded-md border border-stroke-default bg-surface-card hover:bg-surface-subtle text-[12px] font-medium text-fg-primary inline-flex items-center gap-1.5 disabled:opacity-45"
          >
            <FilePlus className="h-3.5 w-3.5" />
            <span>{t('fileBrowser.newFile')}</span>
          </button>
        </div>
      </div>

      {/* Main Content Area: Empty / Offline Gate / 1..3 Split Panes */}
      <div className="flex-1 min-h-0 flex flex-col p-3 overflow-hidden">
        {!currentDevice ? (
          <div className="flex-1 rounded-lg border border-dashed border-stroke-strong bg-surface-card/60 flex flex-col items-center justify-center text-center p-8 gap-2">
            <Folder className="h-10 w-10 text-fg-muted" strokeWidth={1.4} />
            <p className="text-[14px] font-semibold text-fg-primary">
              {t('fileBrowser.noOnlineDeviceTitle')}
            </p>
            <p className="text-[12.5px] text-fg-secondary max-w-md">
              {t('fileBrowser.noOnlineDeviceDesc')}
            </p>
          </div>
        ) : !currentDevice.online ? (
          <div className="flex-1 rounded-lg border border-stroke-default bg-surface-card flex flex-col items-center justify-center text-center p-8 gap-3">
            <Plug className="h-10 w-10 text-fg-muted" strokeWidth={1.5} />
            <p className="text-[14.5px] font-semibold text-fg-primary">
              {t('fileBrowser.offlineTitle', { name: currentDevice.label })}
            </p>
            <p className="text-[12.5px] text-fg-secondary max-w-md">
              {t('fileBrowser.offlineDesc')}
            </p>
            {currentDevice.target.kind === 'ssh' && (
              <button
                type="button"
                disabled={currentDevice.connecting}
                onClick={() =>
                  currentDevice.target.kind === 'ssh' &&
                  onConnectServer(currentDevice.target.serverId)
                }
                className="h-8 px-4 rounded-md bg-accent hover:bg-accent-hover text-white text-[12.5px] font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
              >
                {currentDevice.connecting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plug className="h-3.5 w-3.5" />
                )}
                <span>
                  {currentDevice.connecting
                    ? t('fileBrowser.connecting')
                    : t('fileBrowser.connectNow')}
                </span>
              </button>
            )}
          </div>
        ) : (
          <div className={`flex-1 min-h-0 grid ${gridColsClass} gap-2.5 overflow-hidden`}>
            {panes.map((pane, idx) => {
              const isActive = pane.id === activePane?.id
              const visibleEntries = getFilteredSortedEntries(pane)
              const allSelected =
                visibleEntries.length > 0 &&
                visibleEntries.every((e) => pane.selectedPaths.includes(e.path))
              const crumbs = splitBreadcrumbs(pane.path)
              const isDropHover = dropHoverPaneId === pane.id

              return (
                <div
                  key={pane.id}
                  ref={(el) => {
                    paneDomRefs.current[pane.id] = el
                  }}
                  onClick={() => setActivePane(pane.id)}
                  className={`min-w-0 min-h-0 rounded-lg border bg-surface-card shadow-fluent-card flex flex-col overflow-hidden relative transition-colors ${
                    isActive ? 'border-accent ring-1 ring-accent/25' : 'border-stroke-default'
                  }`}
                >
                  {/* Pane Header */}
                  <div className="px-2.5 py-2 bg-surface-subtle border-b border-stroke-default space-y-1.5 shrink-0">
                    <div className="flex items-center gap-1 min-w-0">
                      <span
                        className={`text-[11px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                          isActive
                            ? 'bg-accent text-white'
                            : 'bg-surface-card border border-stroke-default text-fg-secondary'
                        }`}
                      >
                        {t('fileBrowser.paneLabel', { n: idx + 1 })}
                      </span>

                      <button
                        type="button"
                        disabled={pane.historyIdx <= 0}
                        title={t('fileBrowser.back')}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (pane.historyIdx > 0) {
                            const nextIdx = pane.historyIdx - 1
                            updatePane(currentDevice.key, pane.id, (p) => ({
                              ...p,
                              historyIdx: nextIdx
                            }))
                            void loadPaneDir(currentDevice, pane.id, pane.history[nextIdx], false)
                          }
                        }}
                        className="h-6 w-6 rounded border border-stroke-default bg-surface-card hover:bg-surface-card-hover flex items-center justify-center text-fg-secondary disabled:opacity-35 shrink-0"
                      >
                        <ArrowLeft className="h-3 w-3" />
                      </button>

                      <button
                        type="button"
                        disabled={pane.historyIdx >= pane.history.length - 1}
                        title={t('fileBrowser.forward')}
                        onClick={(e) => {
                          e.stopPropagation()
                          if (pane.historyIdx < pane.history.length - 1) {
                            const nextIdx = pane.historyIdx + 1
                            updatePane(currentDevice.key, pane.id, (p) => ({
                              ...p,
                              historyIdx: nextIdx
                            }))
                            void loadPaneDir(currentDevice, pane.id, pane.history[nextIdx], false)
                          }
                        }}
                        className="h-6 w-6 rounded border border-stroke-default bg-surface-card hover:bg-surface-card-hover flex items-center justify-center text-fg-secondary disabled:opacity-35 shrink-0"
                      >
                        <ArrowRight className="h-3 w-3" />
                      </button>

                      <button
                        type="button"
                        disabled={pane.path === '/'}
                        title={t('fileBrowser.up')}
                        onClick={(e) => {
                          e.stopPropagation()
                          void loadPaneDir(currentDevice, pane.id, getParentPath(pane.path), true)
                        }}
                        className="h-6 w-6 rounded border border-stroke-default bg-surface-card hover:bg-surface-card-hover flex items-center justify-center text-fg-secondary disabled:opacity-35 shrink-0"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>

                      <button
                        type="button"
                        title={t('fileBrowser.home')}
                        onClick={(e) => {
                          e.stopPropagation()
                          void loadPaneDir(
                            currentDevice,
                            pane.id,
                            currentDevice.proto === 'ADB' ? '/sdcard' : '~',
                            true
                          )
                        }}
                        className="h-6 w-6 rounded border border-stroke-default bg-surface-card hover:bg-surface-card-hover flex items-center justify-center text-fg-secondary shrink-0"
                      >
                        <Home className="h-3 w-3" />
                      </button>

                      <button
                        type="button"
                        title={t('fileBrowser.refresh')}
                        onClick={(e) => {
                          e.stopPropagation()
                          void loadPaneDir(currentDevice, pane.id, pane.path, false)
                        }}
                        className="h-6 w-6 rounded border border-stroke-default bg-surface-card hover:bg-surface-card-hover flex items-center justify-center text-fg-secondary shrink-0"
                      >
                        <RefreshCw className={`h-3 w-3 ${pane.loading ? 'animate-spin' : ''}`} />
                      </button>

                      {/* Breadcrumb / Manual Path Input */}
                      <div className="flex-1 min-w-0 h-6 rounded border border-stroke-default bg-surface-card px-1.5 flex items-center gap-0.5 overflow-hidden focus-within:border-accent">
                        {pane.editingPath ? (
                          <input
                            autoFocus
                            value={pane.pathDraft}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) =>
                              updatePane(currentDevice.key, pane.id, (p) => ({
                                ...p,
                                pathDraft: e.target.value
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                void loadPaneDir(
                                  currentDevice,
                                  pane.id,
                                  pane.pathDraft.trim() || '/',
                                  true
                                )
                              } else if (e.key === 'Escape') {
                                updatePane(currentDevice.key, pane.id, (p) => ({
                                  ...p,
                                  editingPath: false,
                                  pathDraft: p.path
                                }))
                              }
                            }}
                            onBlur={() =>
                              updatePane(currentDevice.key, pane.id, (p) => ({
                                ...p,
                                editingPath: false,
                                pathDraft: p.path
                              }))
                            }
                            className="flex-1 min-w-0 bg-transparent outline-none font-mono text-[11.5px] text-fg-primary"
                          />
                        ) : (
                          <>
                            <div className="flex-1 min-w-0 flex items-center gap-0.5 overflow-x-auto no-scrollbar">
                              {crumbs.map((c, ci) => (
                                <span key={c.path} className="inline-flex items-center shrink-0">
                                  {ci > 0 && (
                                    <span className="text-[10px] text-fg-muted px-0.5">/</span>
                                  )}
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      void loadPaneDir(currentDevice, pane.id, c.path, true)
                                    }}
                                    className={`px-1 py-0.5 rounded font-mono text-[11.5px] hover:bg-surface-subtle ${
                                      ci === crumbs.length - 1
                                        ? 'text-fg-primary font-semibold'
                                        : 'text-fg-secondary'
                                    }`}
                                  >
                                    {c.label}
                                  </button>
                                </span>
                              ))}
                            </div>
                            <button
                              type="button"
                              title={t('fileBrowser.editPath')}
                              onClick={(e) => {
                                e.stopPropagation()
                                updatePane(currentDevice.key, pane.id, (p) => ({
                                  ...p,
                                  editingPath: true,
                                  pathDraft: p.path
                                }))
                              }}
                              className="h-5 w-5 rounded hover:bg-surface-subtle flex items-center justify-center text-fg-muted hover:text-fg-primary shrink-0"
                            >
                              <Pencil className="h-2.5 w-2.5" />
                            </button>
                          </>
                        )}
                      </div>

                      {paneCount > 1 && (
                        <button
                          type="button"
                          title={t('fileBrowser.closePane')}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleClosePane(pane.id)
                          }}
                          className="h-6 w-6 rounded border border-stroke-default bg-surface-card hover:bg-status-danger-bg hover:text-status-danger-fg flex items-center justify-center text-fg-secondary shrink-0"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>

                    {/* Filter + Hidden Toggle */}
                    <div className="flex items-center gap-1.5">
                      <div className="flex-1 min-w-0 h-6 rounded border border-stroke-default bg-surface-card px-2 flex items-center gap-1.5">
                        <Search className="h-3 w-3 text-fg-muted shrink-0" />
                        <input
                          type="text"
                          value={pane.search}
                          placeholder={t('fileBrowser.filterPlaceholder')}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) =>
                            updatePane(currentDevice.key, pane.id, (p) => ({
                              ...p,
                              search: e.target.value
                            }))
                          }
                          className="flex-1 min-w-0 bg-transparent outline-none text-[11.5px] text-fg-primary placeholder:text-fg-muted"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          updatePane(currentDevice.key, pane.id, (p) => ({
                            ...p,
                            showHidden: !p.showHidden
                          }))
                        }}
                        className={`h-6 px-2 rounded border text-[11px] font-medium shrink-0 transition-colors ${
                          pane.showHidden
                            ? 'bg-accent-soft text-accent border-accent/40'
                            : 'bg-surface-card text-fg-secondary border-stroke-default hover:text-fg-primary'
                        }`}
                      >
                        {t('fileBrowser.hiddenFiles')}
                      </button>
                    </div>
                  </div>

                  {/* Clean File Table (NO Row Action Buttons - Right-click Menu Only!) */}
                  <div
                    className="flex-1 min-h-0 overflow-y-auto"
                    onContextMenu={(e) => {
                      if ((e.target as HTMLElement).closest('tbody tr')) return
                      e.preventDefault()
                      e.stopPropagation()
                      setActivePane(pane.id)
                      setCtxMenu({ kind: 'blank', x: e.clientX, y: e.clientY, paneId: pane.id })
                    }}
                  >
                    {pane.error ? (
                      <div className="p-6 text-center text-[12px] text-status-danger-fg space-y-2">
                        <p>{pane.error}</p>
                        <button
                          type="button"
                          onClick={() => void loadPaneDir(currentDevice, pane.id, pane.path, false)}
                          className="h-7 px-3 rounded border border-stroke-default bg-surface-subtle text-fg-primary text-[12px]"
                        >
                          {t('fileBrowser.refresh')}
                        </button>
                      </div>
                    ) : (
                      <table className="w-full border-collapse table-fixed">
                        <thead>
                          <tr className="sticky top-0 z-10 bg-surface-card border-b border-stroke-default text-[11px] font-semibold text-fg-muted">
                            <th className="w-[30px] px-2 py-1.5 text-left">
                              <input
                                type="checkbox"
                                checked={allSelected}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => {
                                  const checked = e.target.checked
                                  updatePane(currentDevice.key, pane.id, (p) => ({
                                    ...p,
                                    selectedPaths: checked ? visibleEntries.map((x) => x.path) : []
                                  }))
                                }}
                              />
                            </th>
                            <th
                              className="px-2 py-1.5 text-left cursor-pointer hover:text-fg-primary"
                              onClick={(e) => {
                                e.stopPropagation()
                                updatePane(currentDevice.key, pane.id, (p) => ({
                                  ...p,
                                  sortBy: 'name',
                                  sortAsc: p.sortBy === 'name' ? !p.sortAsc : true
                                }))
                              }}
                            >
                              {t('fileBrowser.colName')}{' '}
                              {pane.sortBy === 'name' ? (pane.sortAsc ? '▲' : '▼') : ''}
                            </th>
                            <th
                              className="w-[74px] px-2 py-1.5 text-left cursor-pointer hover:text-fg-primary"
                              onClick={(e) => {
                                e.stopPropagation()
                                updatePane(currentDevice.key, pane.id, (p) => ({
                                  ...p,
                                  sortBy: 'size',
                                  sortAsc: p.sortBy === 'size' ? !p.sortAsc : true
                                }))
                              }}
                            >
                              {t('fileBrowser.colSize')}{' '}
                              {pane.sortBy === 'size' ? (pane.sortAsc ? '▲' : '▼') : ''}
                            </th>
                            {paneCount < 3 && (
                              <th
                                className="w-[126px] px-2 py-1.5 text-left cursor-pointer hover:text-fg-primary"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  updatePane(currentDevice.key, pane.id, (p) => ({
                                    ...p,
                                    sortBy: 'mtime',
                                    sortAsc: p.sortBy === 'mtime' ? !p.sortAsc : true
                                  }))
                                }}
                              >
                                {t('fileBrowser.colMtime')}{' '}
                                {pane.sortBy === 'mtime' ? (pane.sortAsc ? '▲' : '▼') : ''}
                              </th>
                            )}
                            {paneCount === 1 && (
                              <th className="w-[96px] px-2 py-1.5 text-left">
                                {t('fileBrowser.colPerm')}
                              </th>
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {visibleEntries.length === 0 ? (
                            <tr>
                              <td
                                colSpan={paneCount === 1 ? 5 : paneCount === 2 ? 4 : 3}
                                className="py-12 px-4 text-center text-fg-muted"
                              >
                                <p className="text-[12.5px] font-medium">
                                  {pane.loading ? t('fileBrowser.editorLoading') : t('fileBrowser.emptyDir')}
                                </p>
                                {!pane.loading && (
                                  <p className="mt-1 text-[11px]">{t('fileBrowser.emptyDirHint')}</p>
                                )}
                              </td>
                            </tr>
                          ) : (
                            visibleEntries.map((entry) => {
                              const selected = pane.selectedPaths.includes(entry.path)
                              const editable = isQuickEditableEntry(entry)
                              const isCut =
                                clipboard?.mode === 'cut' &&
                                clipboard.targetKey === currentDevice.key &&
                                clipboard.paths.includes(entry.path)

                              return (
                                <tr
                                  key={entry.path}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setActivePane(pane.id)
                                    updatePane(currentDevice.key, pane.id, (p) => {
                                      if (e.ctrlKey || e.metaKey) {
                                        const exists = p.selectedPaths.includes(entry.path)
                                        return {
                                          ...p,
                                          selectedPaths: exists
                                            ? p.selectedPaths.filter((x) => x !== entry.path)
                                            : [...p.selectedPaths, entry.path]
                                        }
                                      }
                                      return { ...p, selectedPaths: [entry.path] }
                                    })
                                  }}
                                  onDoubleClick={(e) => {
                                    e.stopPropagation()
                                    if (entry.isDir) {
                                      void loadPaneDir(currentDevice, pane.id, entry.path, true)
                                    } else if (editable) {
                                      setEditorDialog({
                                        paneId: pane.id,
                                        path: entry.path,
                                        name: entry.name
                                      })
                                    } else {
                                      onToast(
                                        t('fileBrowser.toastBinaryHint', { name: entry.name }),
                                        'info'
                                      )
                                    }
                                  }}
                                  onContextMenu={(e) => {
                                    e.preventDefault()
                                    e.stopPropagation()
                                    setActivePane(pane.id)
                                    if (!selected) {
                                      updatePane(currentDevice.key, pane.id, (p) => ({
                                        ...p,
                                        selectedPaths: [entry.path]
                                      }))
                                    }
                                    setCtxMenu({
                                      kind: 'row',
                                      x: e.clientX,
                                      y: e.clientY,
                                      paneId: pane.id,
                                      entry
                                    })
                                  }}
                                  className={`border-b border-stroke-default/70 text-[12px] select-none transition-colors ${
                                    selected
                                      ? 'bg-accent-soft'
                                      : 'hover:bg-surface-card-hover'
                                  } ${isCut ? 'opacity-45' : ''}`}
                                >
                                  <td className="px-2 py-1.5">
                                    <input
                                      type="checkbox"
                                      checked={selected}
                                      onClick={(e) => e.stopPropagation()}
                                      onChange={(e) => {
                                        const checked = e.target.checked
                                        setActivePane(pane.id)
                                        updatePane(currentDevice.key, pane.id, (p) => ({
                                          ...p,
                                          selectedPaths: checked
                                            ? [...new Set([...p.selectedPaths, entry.path])]
                                            : p.selectedPaths.filter((x) => x !== entry.path)
                                        }))
                                      }}
                                    />
                                  </td>
                                  <td className="px-2 py-1.5 truncate" title={entry.name}>
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      {entry.isDir ? (
                                        <Folder className="h-3.5 w-3.5 text-accent shrink-0" />
                                      ) : editable ? (
                                        <FileCode2 className="h-3.5 w-3.5 text-status-success-fg shrink-0" />
                                      ) : (
                                        <File className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                                      )}
                                      <span className="font-medium text-fg-primary truncate">
                                        {entry.name}
                                      </span>
                                      {editable && (
                                        <span className="text-[9.5px] font-semibold px-1 rounded bg-accent-soft text-accent shrink-0">
                                          {t('fileBrowser.editableTag')}
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td className="px-2 py-1.5 font-mono text-[11.5px] text-fg-secondary truncate">
                                    {formatBytes(entry.size, entry.isDir)}
                                  </td>
                                  {paneCount < 3 && (
                                    <td className="px-2 py-1.5 font-mono text-[11.5px] text-fg-secondary truncate">
                                      {formatMtime(entry.mtime)}
                                    </td>
                                  )}
                                  {paneCount === 1 && (
                                    <td className="px-2 py-1.5 font-mono text-[11.5px] text-fg-muted truncate">
                                      {entry.permissions}
                                    </td>
                                  )}
                                </tr>
                              )
                            })
                          )}
                        </tbody>
                      </table>
                    )}
                  </div>

                  {/* Pane Footer */}
                  <div className="h-6 px-2.5 bg-surface-subtle border-t border-stroke-default flex items-center justify-between text-[11px] text-fg-muted shrink-0">
                    <span>
                      {t('fileBrowser.itemsCount', { count: visibleEntries.length })}
                      {pane.selectedPaths.length > 0
                        ? ` · ${t('fileBrowser.selectedCount', { count: pane.selectedPaths.length })}`
                        : ''}
                    </span>
                    <span className="font-mono text-[10.5px]">{t('fileBrowser.rightClickHint')}</span>
                  </div>

                  {/* Dropzone Overlay */}
                  {isDropHover && (
                    <div className="absolute inset-1.5 rounded-lg border-2 border-dashed border-accent bg-accent-soft/80 backdrop-blur-[1px] z-20 flex flex-col items-center justify-center gap-1.5 pointer-events-none text-center px-3">
                      <Upload className="h-6 w-6 text-accent" />
                      <p className="text-[13px] font-semibold text-accent">
                        {t('fileBrowser.dropUpload', { n: idx + 1 })}
                      </p>
                      <p className="font-mono text-[11px] text-fg-primary truncate max-w-full">
                        {pane.path}
                      </p>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Collapsible Transfer Queue Drawer */}
      <div className="border-t border-stroke-default bg-surface-card shrink-0">
        <div
          onClick={() => setQueueOpen((v) => !v)}
          className="h-[34px] px-4 bg-surface-subtle flex items-center justify-between cursor-pointer select-none"
        >
          <div className="flex items-center gap-2 text-[12px] font-semibold text-fg-primary">
            {queueOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
            <span>{t('fileBrowser.queueTitle')}</span>
            <span className="font-mono text-[11px] font-normal px-1.5 py-0.5 rounded bg-surface-card border border-stroke-default text-fg-secondary">
              {t('fileBrowser.queueSummary', { running: runningTransfers, done: doneTransfers })}
            </span>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onClearFinishedTransfers()
            }}
            className="h-6 px-2 rounded border border-stroke-default bg-surface-card hover:bg-surface-card-hover text-[11.5px] text-fg-secondary hover:text-fg-primary"
          >
            {t('fileBrowser.queueClearDone')}
          </button>
        </div>

        {queueOpen && (
          <div className="max-h-[155px] overflow-y-auto border-t border-stroke-default divide-y divide-stroke-default">
            {transfers.length === 0 ? (
              <div className="px-4 py-3 text-[12px] text-fg-muted">{t('fileBrowser.queueEmpty')}</div>
            ) : (
              transfers.map((tr) => (
                <div
                  key={tr.id}
                  className="px-4 py-1.5 grid grid-cols-[20px_1.5fr_140px_1fr_76px_64px] items-center gap-2.5 text-[12px]"
                >
                  {tr.direction === 'upload' ? (
                    <ArrowUp className="h-3.5 w-3.5 text-accent" />
                  ) : (
                    <ArrowDown className="h-3.5 w-3.5 text-status-success-fg" />
                  )}
                  <span className="font-medium text-fg-primary truncate" title={tr.remotePath}>
                    {tr.name}
                  </span>
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`font-mono text-[10px] font-semibold px-1 py-0.5 rounded shrink-0 ${
                        tr.targetKind === 'adb'
                          ? 'bg-status-success-bg text-status-success-fg'
                          : 'bg-accent-soft text-accent'
                      }`}
                    >
                      {tr.targetKind === 'adb' ? 'ADB' : 'SFTP'}
                    </span>
                    <span className="truncate text-fg-secondary text-[11.5px]">{tr.targetLabel}</span>
                  </span>
                  <div className="h-1.5 rounded-full bg-surface-subtle overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-[width] duration-150 ${
                        tr.status === 'done'
                          ? 'bg-status-success-fg'
                          : tr.status === 'error' || tr.status === 'cancelled'
                            ? 'bg-status-danger-fg'
                            : 'bg-accent'
                      }`}
                      style={{ width: `${tr.progress}%` }}
                    />
                  </div>
                  <span
                    className={`font-mono text-[11px] truncate ${
                      tr.status === 'error' ? 'text-status-danger-fg' : 'text-fg-secondary'
                    }`}
                    title={tr.error}
                  >
                    {tr.status === 'running'
                      ? `${tr.progress}%`
                      : tr.status === 'done'
                        ? t('fileBrowser.statusDone')
                        : tr.status === 'cancelled'
                          ? t('fileBrowser.statusCancelled')
                          : t('fileBrowser.statusError')}
                  </span>
                  <div className="text-right">
                    {tr.status === 'running' && (
                      <button
                        type="button"
                        onClick={() => onCancelTransfer(tr.id)}
                        className="h-6 px-2 rounded border border-stroke-default bg-surface-card hover:bg-status-danger-bg hover:text-status-danger-fg text-[11px]"
                      >
                        {t('common.cancel')}
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* Context Menu (Portal) */}
      {ctxMenu &&
        currentDevice &&
        (() => {
          const pane = panes.find((p) => p.id === ctxMenu.paneId)
          if (!pane) return null
          const canPaste = canPasteIntoTarget(clipboard?.targetKey, currentDevice.key)
          const hasCrossClip = Boolean(clipboard && !canPaste)
          const selectedCount = pane.selectedPaths.length
          const singleEntry = selectedCount === 1 ? ctxMenu.entry : undefined
          const left = Math.min(ctxMenu.x, window.innerWidth - 230)
          const top = Math.min(ctxMenu.y, window.innerHeight - 310)

          return createPortal(
            <div
              onClick={(e) => e.stopPropagation()}
              style={{ left, top }}
              className="fixed z-50 min-w-[215px] rounded-lg border border-stroke-strong bg-surface-card shadow-fluent-dialog p-1.5 text-[12.5px]"
            >
              {ctxMenu.kind === 'row' && ctxMenu.entry ? (
                <>
                  {singleEntry?.isDir && (
                    <button
                      type="button"
                      onClick={() => {
                        setCtxMenu(null)
                        void loadPaneDir(currentDevice, pane.id, singleEntry.path, true)
                      }}
                      className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                    >
                      <Folder className="h-3.5 w-3.5 text-accent" />
                      <span>{t('fileBrowser.ctxOpenDir')}</span>
                    </button>
                  )}
                  {singleEntry && isQuickEditableEntry(singleEntry) && (
                    <button
                      type="button"
                      onClick={() => {
                        setCtxMenu(null)
                        setEditorDialog({
                          paneId: pane.id,
                          path: singleEntry.path,
                          name: singleEntry.name
                        })
                      }}
                      className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                    >
                      <FileCode2 className="h-3.5 w-3.5 text-status-success-fg" />
                      <span>{t('fileBrowser.ctxQuickEdit')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      handleCopyOrCut(pane, 'copy')
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center justify-between gap-2 text-left"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Copy className="h-3.5 w-3.5" />
                      {t('fileBrowser.ctxCopy')}
                      {selectedCount > 1 ? ` (${selectedCount})` : ''}
                    </span>
                    <span className="font-mono text-[10.5px] text-fg-muted">Ctrl+C</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      handleCopyOrCut(pane, 'cut')
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center justify-between gap-2 text-left"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Scissors className="h-3.5 w-3.5" />
                      {t('fileBrowser.ctxCut')}
                      {selectedCount > 1 ? ` (${selectedCount})` : ''}
                    </span>
                    <span className="font-mono text-[10.5px] text-fg-muted">Ctrl+X</span>
                  </button>
                  <button
                    type="button"
                    disabled={!canPaste}
                    onClick={() => {
                      setCtxMenu(null)
                      void handlePaste(pane)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center justify-between gap-2 text-left disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Clipboard className="h-3.5 w-3.5" />
                      {t('fileBrowser.ctxPaste')}
                      {canPaste && clipboard ? ` (${clipboard.paths.length})` : ''}
                    </span>
                    <span className="font-mono text-[10.5px] text-fg-muted">Ctrl+V</span>
                  </button>
                  {hasCrossClip && (
                    <div className="px-2.5 py-1 text-[11px] text-fg-muted">
                      {t('fileBrowser.ctxCrossDeviceHint')}
                    </div>
                  )}
                  <div className="my-1 border-t border-stroke-default" />
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      void handleDownload(pane, pane.selectedPaths)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>
                      {t('fileBrowser.ctxDownload')}
                      {selectedCount > 1 ? ` (${selectedCount})` : ''}
                    </span>
                  </button>
                  {singleEntry && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setCtxMenu(null)
                          void navigator.clipboard?.writeText(singleEntry.path)
                          onToast(
                            t('fileBrowser.toastPathCopied', { path: singleEntry.path }),
                            'success'
                          )
                        }}
                        className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                      >
                        <ClipboardCopy className="h-3.5 w-3.5" />
                        <span>{t('fileBrowser.ctxCopyPath')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCtxMenu(null)
                          setInputDialog({
                            paneId: pane.id,
                            mode: 'rename',
                            targetPath: singleEntry.path,
                            originalName: singleEntry.name,
                            value: singleEntry.name,
                            busy: false
                          })
                        }}
                        className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        <span>{t('fileBrowser.ctxRename')}</span>
                      </button>
                    </>
                  )}
                  <div className="my-1 border-t border-stroke-default" />
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      const names = pane.entries
                        .filter((e) => pane.selectedPaths.includes(e.path))
                        .map((e) => e.name)
                      setDeleteDialog({
                        paneId: pane.id,
                        paths: [...pane.selectedPaths],
                        names,
                        busy: false
                      })
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-status-danger-bg text-status-danger-fg flex items-center gap-2 text-left"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>
                      {t('fileBrowser.ctxDelete')}
                      {selectedCount > 1 ? ` (${selectedCount})` : ''}
                    </span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={!canPaste}
                    onClick={() => {
                      setCtxMenu(null)
                      void handlePaste(pane)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center justify-between gap-2 text-left disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Clipboard className="h-3.5 w-3.5" />
                      {t('fileBrowser.ctxPaste')}
                      {canPaste && clipboard ? ` (${clipboard.paths.length})` : ''}
                    </span>
                    <span className="font-mono text-[10.5px] text-fg-muted">Ctrl+V</span>
                  </button>
                  {hasCrossClip && (
                    <div className="px-2.5 py-1 text-[11px] text-fg-muted">
                      {t('fileBrowser.ctxCrossDeviceHint')}
                    </div>
                  )}
                  <div className="my-1 border-t border-stroke-default" />
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      setInputDialog({ paneId: pane.id, mode: 'folder', value: '', busy: false })
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    <span>{t('fileBrowser.newFolder')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      setInputDialog({ paneId: pane.id, mode: 'file', value: '', busy: false })
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                  >
                    <FilePlus className="h-3.5 w-3.5" />
                    <span>{t('fileBrowser.newFile')}</span>
                  </button>
                  <div className="my-1 border-t border-stroke-default" />
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      void handleUploadPick(pane, 'file')
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>{t('fileBrowser.ctxUploadFile')}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      void handleUploadPick(pane, 'directory')
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>{t('fileBrowser.ctxUploadFolder')}</span>
                  </button>
                  <div className="my-1 border-t border-stroke-default" />
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null)
                      void loadPaneDir(currentDevice, pane.id, pane.path, false)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-surface-subtle text-fg-primary flex items-center gap-2 text-left"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{t('fileBrowser.refresh')}</span>
                  </button>
                </>
              )}
            </div>,
            document.body
          )
        })()}

      {/* Create / Rename Input Modal */}
      {inputDialog &&
        createPortal(
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
            onClick={() => {
              if (!inputDialog.busy) setInputDialog(null)
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-lg border border-stroke-strong bg-surface-card shadow-fluent-dialog overflow-hidden"
            >
              <div className="px-4 py-3 border-b border-stroke-default flex items-center justify-between">
                <h3 className="text-[14px] font-semibold text-fg-primary">
                  {t(
                    inputDialog.mode === 'folder'
                      ? 'fileBrowser.modalCreateFolder'
                      : inputDialog.mode === 'file'
                        ? 'fileBrowser.modalCreateFile'
                        : 'fileBrowser.modalRename'
                  )}
                </h3>
                <button
                  type="button"
                  disabled={inputDialog.busy}
                  onClick={() => setInputDialog(null)}
                  className="h-7 w-7 rounded flex items-center justify-center text-fg-secondary hover:bg-surface-subtle"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="p-4 space-y-2.5">
                <p className="text-[12px] text-fg-secondary font-mono truncate">
                  {inputDialog.mode === 'rename'
                    ? t('fileBrowser.modalOriginalName', { name: inputDialog.originalName ?? '' })
                    : t('fileBrowser.modalTargetDir', {
                        path: panes.find((p) => p.id === inputDialog.paneId)?.path ?? '/'
                      })}
                </p>
                <input
                  autoFocus
                  value={inputDialog.value}
                  placeholder={t('fileBrowser.modalNamePlaceholder')}
                  onChange={(e) =>
                    setInputDialog((prev) => (prev ? { ...prev, value: e.target.value } : null))
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !inputDialog.busy) void handleConfirmInputDialog()
                    if (e.key === 'Escape' && !inputDialog.busy) setInputDialog(null)
                  }}
                  className="w-full h-9 px-3 rounded-md border border-stroke-default bg-surface-base text-[13px] text-fg-primary outline-none focus:border-accent"
                />
              </div>
              <div className="px-4 py-2.5 border-t border-stroke-default bg-surface-subtle flex justify-end gap-2">
                <button
                  type="button"
                  disabled={inputDialog.busy}
                  onClick={() => setInputDialog(null)}
                  className="h-8 px-3 rounded-md border border-stroke-default bg-surface-card text-[12.5px] text-fg-primary"
                >
                  {t('common.cancel')}
                </button>
                <button
                  type="button"
                  disabled={inputDialog.busy}
                  onClick={() => void handleConfirmInputDialog()}
                  className="h-8 px-3.5 rounded-md bg-accent hover:bg-accent-hover text-white text-[12.5px] font-medium inline-flex items-center gap-1.5 disabled:opacity-45"
                >
                  {inputDialog.busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {t('common.confirm')}
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Delete Confirm Dialog */}
      <ConfirmDialog
        open={Boolean(deleteDialog)}
        title={t('fileBrowser.confirmDeleteTitle')}
        variant="danger"
        busy={Boolean(deleteDialog?.busy)}
        confirmLabel={t('common.delete')}
        onCancel={() => !deleteDialog?.busy && setDeleteDialog(null)}
        onConfirm={() => void handleConfirmDelete()}
      >
        <p className="text-[13px] text-fg-secondary leading-relaxed">
          {t('fileBrowser.confirmDeleteDesc', {
            device: currentDevice?.label ?? '',
            names: deleteDialog?.names.map((n) => `「${n}」`).join('、') ?? ''
          })}
        </p>
      </ConfirmDialog>

      {/* Remote Quick Text Editor Modal */}
      <FileTextEditorModal
        open={Boolean(editorDialog)}
        target={currentDevice?.target ?? null}
        filePath={editorDialog?.path ?? ''}
        fileName={editorDialog?.name ?? ''}
        onClose={() => setEditorDialog(null)}
        onSaved={(name) => {
          onToast(t('fileBrowser.toastSaved', { name }), 'success')
          if (currentDevice && editorDialog) {
            const pane = panes.find((p) => p.id === editorDialog.paneId)
            if (pane) handleRefreshAllVisibleForPath(currentDevice, [pane.path])
          }
        }}
        onError={(msg) => onToast(msg, 'danger')}
      />
    </div>
  )
}
