import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  FolderPlus,
  Pencil,
  Play,
  Plus,
  Search,
  Trash2,
  Upload,
  X,
  Zap
} from 'lucide-react'
import type {
  ActionResult,
  DeleteQuickCommandGroupMode,
  QuickCommandEnvType,
  QuickCommandGroup,
  QuickCommandItem,
  TerminalSourceKind
} from '@shared/types'
import {
  canRunQuickCommandInAdbContext,
  countCommandLines,
  DEFAULT_QUICK_COMMAND_GROUP_ID,
  getCommandFirstLine
} from '@shared/quickCommandUtils'
import { ConfirmDialog } from './ConfirmDialog'
import { useI18n } from '../i18n'

const STORAGE_WIDTH_KEY = 'nexterm.quickCmdPanelWidth'
const DEFAULT_PANEL_WIDTH = 280
const MIN_PANEL_WIDTH = 220
const MAX_PANEL_WIDTH = 420

type ScopeFilter = 'all' | 'global' | 'server'

interface PendingExecution {
  item: QuickCommandItem
  mode: 'run' | 'new-tab'
}

const ENV_TYPE_KEYS: Record<
  Exclude<QuickCommandEnvType, 'all'>,
  'qcmd.envSsh' | 'qcmd.envLocal' | 'qcmd.envWsl' | 'qcmd.envAdb'
> = {
  ssh: 'qcmd.envSsh',
  local: 'qcmd.envLocal',
  wsl: 'qcmd.envWsl',
  adb: 'qcmd.envAdb'
}

function getGroupEnvMatchRank(
  groupEnvType: QuickCommandEnvType | undefined,
  activeSourceKind: TerminalSourceKind | undefined
): 0 | 1 | 2 {
  const env = groupEnvType ?? 'all'
  if (!activeSourceKind) return 1
  if (env !== 'all' && env === activeSourceKind) return 0
  if (env === 'all') return 1
  return 2
}

interface QuickCommandsPanelProps {
  activeTargetServerName?: string
  hasOnlineTarget: boolean
  activeTerminalSourceKind?: TerminalSourceKind
  activeTerminalTitle?: string
  groups: QuickCommandGroup[]
  items: QuickCommandItem[]
  onOpenAddCommand: (defaultGroupId?: string) => void
  onOpenEditCommand: (item: QuickCommandItem) => void
  onDeleteCommand: (itemId: string) => Promise<ActionResult>
  onOpenAddGroup: () => void
  onOpenEditGroup: (group: QuickCommandGroup) => void
  onDeleteGroup: (
    groupId: string,
    mode: DeleteQuickCommandGroupMode
  ) => Promise<ActionResult<unknown>>
  onToggleGroupCollapse: (groupId: string, collapsed: boolean) => Promise<void>
  onExecuteCommand: (item: QuickCommandItem, mode: 'run' | 'new-tab') => Promise<void>
  onOpenExportModal: () => void
  onStartImport: () => void
}

function readInitialWidth(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_WIDTH_KEY)
    const parsed = raw ? Number(raw) : NaN
    if (!Number.isNaN(parsed) && parsed >= MIN_PANEL_WIDTH && parsed <= MAX_PANEL_WIDTH) {
      return parsed
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_PANEL_WIDTH
}

export function QuickCommandsPanel({
  activeTargetServerName,
  hasOnlineTarget,
  activeTerminalSourceKind,
  activeTerminalTitle,
  groups,
  items,
  onOpenAddCommand,
  onOpenEditCommand,
  onDeleteCommand,
  onOpenAddGroup,
  onOpenEditGroup,
  onDeleteGroup,
  onToggleGroupCollapse,
  onExecuteCommand,
  onOpenExportModal,
  onStartImport
}: QuickCommandsPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const [width, setWidth] = useState<number>(readInitialWidth)
  const [isResizing, setIsResizing] = useState(false)
  const widthRef = useRef(width)
  widthRef.current = width

  const [searchQuery, setSearchQuery] = useState('')
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all')

  // Confirm dialogs state
  const [pendingExec, setPendingExec] = useState<PendingExecution | null>(null)
  const [deletingItem, setDeletingItem] = useState<QuickCommandItem | null>(null)
  const [deletingItemBusy, setDeletingItemBusy] = useState(false)

  const [deletingGroup, setDeletingGroup] = useState<QuickCommandGroup | null>(null)
  const [deleteGroupMode, setDeleteGroupMode] =
    useState<DeleteQuickCommandGroupMode>('move-to-default')
  const [deletingGroupBusy, setDeletingGroupBusy] = useState(false)

  // Drag-to-resize handler
  useEffect(() => {
    if (!isResizing) return
    const handleMouseMove = (e: MouseEvent) => {
      const panelEl = panelRef.current
      if (!panelEl) return
      const rect = panelEl.getBoundingClientRect()
      const nextWidth = Math.min(
        MAX_PANEL_WIDTH,
        Math.max(MIN_PANEL_WIDTH, Math.round(e.clientX - rect.left))
      )
      setWidth(nextWidth)
    }
    const handleMouseUp = () => {
      setIsResizing(false)
      try {
        window.localStorage.setItem(STORAGE_WIDTH_KEY, String(widthRef.current))
      } catch {
        // ignore
      }
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [isResizing])

  const panelRef = useRef<HTMLElement>(null)

  const itemsByGroup = useMemo(() => {
    const map = new Map<string, QuickCommandItem[]>()
    for (const item of items) {
      const list = map.get(item.groupId)
      if (list) list.push(item)
      else map.set(item.groupId, [item])
    }
    return map
  }, [items])

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const isSearching = trimmedQuery.length > 0

  const filteredSections = useMemo(() => {
    return groups
      .filter((g) => scopeFilter === 'all' || g.scope === scopeFilter)
      .map((group) => {
        const groupItems = itemsByGroup.get(group.id) ?? []
        const matchRank = getGroupEnvMatchRank(group.envType, activeTerminalSourceKind)
        if (!isSearching) {
          return { group, items: groupItems, totalCount: groupItems.length, matchRank }
        }
        const groupNameMatches = group.name.toLowerCase().includes(trimmedQuery)
        const matchedItems = groupNameMatches
          ? groupItems
          : groupItems.filter(
              (item) =>
                item.name.toLowerCase().includes(trimmedQuery) ||
                item.command.toLowerCase().includes(trimmedQuery) ||
                (item.description && item.description.toLowerCase().includes(trimmedQuery))
            )
        return { group, items: matchedItems, totalCount: groupItems.length, matchRank }
      })
      .filter((sec) => {
        if (!isSearching) return true
        return sec.group.name.toLowerCase().includes(trimmedQuery) || sec.items.length > 0
      })
      .sort((a, b) => a.matchRank - b.matchRank || a.group.order - b.group.order)
  }, [groups, itemsByGroup, scopeFilter, isSearching, trimmedQuery, activeTerminalSourceKind])

  const handleCardAction = (item: QuickCommandItem, mode: 'run' | 'new-tab') => {
    if (item.confirmBeforeRun) {
      setPendingExec({ item, mode })
      return
    }
    void onExecuteCommand(item, mode)
  }

  const handleConfirmExec = () => {
    if (!pendingExec) return
    const { item, mode } = pendingExec
    setPendingExec(null)
    void onExecuteCommand(item, mode)
  }

  const handleConfirmDeleteItem = async () => {
    if (!deletingItem) return
    setDeletingItemBusy(true)
    try {
      await onDeleteCommand(deletingItem.id)
      setDeletingItem(null)
    } finally {
      setDeletingItemBusy(false)
    }
  }

  const handleConfirmDeleteGroup = async () => {
    if (!deletingGroup) return
    setDeletingGroupBusy(true)
    try {
      await onDeleteGroup(deletingGroup.id, deleteGroupMode)
      setDeletingGroup(null)
    } finally {
      setDeletingGroupBusy(false)
    }
  }

  const deletingGroupItemCount = deletingGroup ? (itemsByGroup.get(deletingGroup.id)?.length ?? 0) : 0

  return (
    <aside
      ref={panelRef}
      style={{ width: `${width}px` }}
      className="relative shrink-0 h-full flex flex-col bg-surface-sidebar border-r border-stroke-default select-none"
    >
      {/* Content Wrapper (Always unlocked for viewing & editing) */}
      <div className="flex-1 min-h-0 flex flex-col">
        {/* Header Bar */}
        <div className="shrink-0 px-3 pt-2.5 pb-2 border-b border-stroke-default space-y-2">
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <Zap className="h-4 w-4 text-accent shrink-0" strokeWidth={1.75} />
              <h2 className="text-[13.5px] font-semibold text-fg-primary truncate">
                {t('qcmd.title')}
              </h2>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => onOpenAddCommand()}
                title={t('qcmd.addCmdTitle')}
                className="h-6.5 px-2 rounded bg-accent hover:bg-accent-hover text-accent-fg text-[11.5px] font-medium inline-flex items-center gap-1 transition-colors"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                <span>{t('qcmd.addCmd')}</span>
              </button>
              <button
                type="button"
                onClick={onOpenAddGroup}
                title={t('qcmd.addGroupTitle')}
                className="inline-flex h-6.5 w-6.5 items-center justify-center rounded border border-stroke-strong bg-surface-card text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
              >
                <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                onClick={onOpenExportModal}
                title={t('qcmd.exportTitle')}
                className="inline-flex h-6.5 w-6.5 items-center justify-center rounded border border-stroke-strong bg-surface-card text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
              >
                <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                onClick={onStartImport}
                title={t('qcmd.importTitle')}
                className="inline-flex h-6.5 w-6.5 items-center justify-center rounded border border-stroke-strong bg-surface-card text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
              >
                <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
            </div>
          </div>

          {/* Target Indicator */}
          <div className="flex items-center gap-1.5 px-2 py-1 rounded bg-surface-base border border-stroke-default text-[11px] text-fg-secondary">
            <span
              className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                hasOnlineTarget ? 'bg-status-success-fg' : 'bg-fg-muted'
              }`}
            />
            <span className="truncate">
              {hasOnlineTarget && activeTargetServerName
                ? `${t('qcmd.targetLabel')} ${activeTargetServerName}`
                : t('qcmd.noTarget')}
            </span>
          </div>

          {/* Search Input */}
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-fg-muted"
              strokeWidth={1.75}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('qcmd.searchPlaceholder')}
              className="w-full h-7.5 pl-8 pr-7 rounded-md border border-stroke-strong bg-surface-card text-[12px] text-fg-primary placeholder:text-fg-muted"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                title={t('common.clear')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded text-fg-muted hover:bg-surface-subtle hover:text-fg-primary"
              >
                <X className="h-3 w-3" strokeWidth={1.75} />
              </button>
            )}
          </div>

          {/* Scope Segmented Filter */}
          <div className="grid grid-cols-3 gap-1 p-0.5 rounded-md bg-surface-base border border-stroke-default">
            {(
              [
                { id: 'all', label: t('qcmd.scopeAll') },
                { id: 'global', label: t('qcmd.scopeGlobal') },
                { id: 'server', label: t('qcmd.scopeServer') }
              ] as const
            ).map((opt) => {
              const active = scopeFilter === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setScopeFilter(opt.id)}
                  className={`h-6 rounded text-[11.5px] font-medium transition-colors ${
                    active
                      ? 'bg-surface-card text-fg-primary shadow-fluent-card'
                      : 'text-fg-secondary hover:text-fg-primary'
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>

        {/* Collapsible Groups & Command Cards */}
        <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2 space-y-2">
          {filteredSections.length === 0 ? (
            <div className="py-10 px-3 text-center space-y-2">
              <p className="text-[12.5px] text-fg-muted">
                {isSearching ? t('qcmd.emptySearch') : t('qcmd.emptyGroups')}
              </p>
              {!isSearching && (
                <button
                  type="button"
                  onClick={onOpenAddGroup}
                  className="h-7 px-3 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[12px] text-fg-primary inline-flex items-center gap-1"
                >
                  <FolderPlus className="h-3.5 w-3.5" strokeWidth={1.75} />
                  {t('qcmd.newGroupBtn')}
                </button>
              )}
            </div>
          ) : (
            filteredSections.map(({ group, items: groupItems, matchRank }) => {
              const isExpanded = isSearching ? true : !group.collapsed
              const isDefaultGroup = group.id === DEFAULT_QUICK_COMMAND_GROUP_ID
              const isEnvExactMatch = matchRank === 0
              const isEnvMismatch = matchRank === 2
              const envLabel =
                group.envType && group.envType !== 'all' ? t(ENV_TYPE_KEYS[group.envType]) : null

              return (
                <div
                  key={group.id}
                  className={`rounded-md border bg-surface-base/60 overflow-hidden transition-opacity ${
                    isEnvExactMatch
                      ? 'border-accent'
                      : isEnvMismatch
                        ? 'border-stroke-default opacity-65 hover:opacity-100'
                        : 'border-stroke-default'
                  }`}
                >
                  {/* Group Header */}
                  <div
                    onClick={() => {
                      if (!isSearching) {
                        void onToggleGroupCollapse(group.id, !group.collapsed)
                      }
                    }}
                    className="group/header h-8 px-2 flex items-center gap-1.5 cursor-pointer hover:bg-surface-subtle transition-colors"
                  >
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 text-fg-muted shrink-0" strokeWidth={1.75} />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 text-fg-muted shrink-0" strokeWidth={1.75} />
                    )}
                    <span className="flex-1 min-w-0 text-[12.5px] font-semibold text-fg-primary truncate">
                      {group.name}
                    </span>

                    {envLabel && (
                      <span
                        className={`px-1 py-0.2 rounded text-[10px] font-medium shrink-0 border ${
                          isEnvExactMatch
                            ? 'bg-accent text-accent-fg border-accent'
                            : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                        }`}
                      >
                        {envLabel}
                      </span>
                    )}

                    <span
                      className={`px-1 py-0.2 rounded text-[10px] font-medium shrink-0 border ${
                        group.scope === 'global'
                          ? 'bg-accent-soft text-accent border-stroke-default'
                          : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                      }`}
                    >
                      {group.scope === 'global' ? t('qcmd.scopeGlobal') : t('qcmd.scopeServer')}
                    </span>

                    <span className="font-mono-num text-[10.5px] text-fg-muted shrink-0">
                      {groupItems.length}
                    </span>

                    {/* Hover group actions */}
                    <div
                      className="hidden group-hover/header:flex items-center gap-0.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() => onOpenAddCommand(group.id)}
                        title={t('qcmd.addInGroupTitle')}
                        className="inline-flex h-5.5 w-5.5 items-center justify-center rounded text-fg-secondary hover:bg-surface-card hover:text-accent"
                      >
                        <Plus className="h-3 w-3" strokeWidth={1.75} />
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenEditGroup(group)}
                        title={t('qcmd.editGroupTitle')}
                        className="inline-flex h-5.5 w-5.5 items-center justify-center rounded text-fg-secondary hover:bg-surface-card hover:text-fg-primary"
                      >
                        <Pencil className="h-3 w-3" strokeWidth={1.75} />
                      </button>
                      {!isDefaultGroup && (
                        <button
                          type="button"
                          onClick={() => {
                            setDeleteGroupMode('move-to-default')
                            setDeletingGroup(group)
                          }}
                          title={t('qcmd.deleteGroupTitle')}
                          className="inline-flex h-5.5 w-5.5 items-center justify-center rounded text-fg-secondary hover:bg-status-danger-bg hover:text-status-danger-fg"
                        >
                          <Trash2 className="h-3 w-3" strokeWidth={1.75} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Group Commands List */}
                  {isExpanded && (
                    <div className="px-1.5 pb-1.5 pt-0.5 space-y-1">
                      {groupItems.length === 0 ? (
                        <div className="py-2.5 px-2 text-center text-[11.5px] text-fg-muted">
                          {t('qcmd.emptyGroupHint')}
                        </div>
                      ) : (
                        groupItems.map((item) => {
                          const environment = item.envType ?? group.envType ?? 'all'
                          const blocked = !canRunQuickCommandInAdbContext(environment, activeTerminalSourceKind)
                          const lineCount = countCommandLines(item.command)
                          const firstLine = getCommandFirstLine(item.command)
                          const tooltip = item.description
                            ? `${item.description}\n\n${item.command}`
                            : item.command

                          return (
                            <div
                              key={item.id}
                              onClick={blocked ? undefined : () => handleCardAction(item, 'run')}
                              title={blocked ? t('adb.wrongEnv', { environment: environment.toUpperCase() }) : tooltip}
                              className="group/card rounded-md border border-stroke-default bg-surface-card hover:bg-surface-card-hover hover:border-stroke-strong px-2.5 py-2 cursor-pointer transition-colors shadow-fluent-card"
                            >
                              {/* Row 1: Name + badges */}
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="flex-1 min-w-0 text-[12.5px] font-medium text-fg-primary truncate">
                                  {item.name}
                                </span>
                                {item.envType === 'adb' && <span className="text-[10px] text-accent">ADB</span>}
                                {lineCount > 1 && (
                                  <span className="shrink-0 px-1 py-0.2 rounded bg-surface-subtle border border-stroke-default font-mono-num text-[10px] text-fg-secondary">
                                    {t('qcmd.linesCount', { count: lineCount })}
                                  </span>
                                )}
                                {item.confirmBeforeRun && (
                                  <span
                                    title={t('qcmd.confirmBadgeTitle')}
                                    className="shrink-0 inline-flex items-center justify-center h-4 w-4 rounded bg-status-warning-bg text-status-warning-fg border border-status-warning-border"
                                  >
                                    <AlertTriangle className="h-2.5 w-2.5" strokeWidth={2} />
                                  </span>
                                )}
                              </div>

                              {/* Row 2: First-line mono preview */}
                              <div className="mt-1 font-mono-num text-[11px] text-fg-secondary truncate">
                                {firstLine || ' '}
                              </div>

                              {/* Row 3: Compact action buttons */}
                              <div
                                className="mt-1.5 pt-1 border-t border-stroke-default/70 flex items-center justify-between gap-1"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={blocked}
                                    onClick={() => handleCardAction(item, 'run')}
                                    title={t('qcmd.runTitle')}
                                    className="h-5.5 px-1.5 rounded text-[11px] text-fg-secondary hover:bg-surface-subtle hover:text-accent inline-flex items-center gap-1 transition-colors disabled:opacity-40"
                                  >
                                    <Play className="h-3 w-3" strokeWidth={1.75} />
                                    <span>{t('qcmd.run')}</span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={blocked}
                                    onClick={() => handleCardAction(item, 'new-tab')}
                                    title={t('qcmd.runNewTabTitle')}
                                    className="h-5.5 px-1.5 rounded text-[11px] text-fg-secondary hover:bg-surface-subtle hover:text-accent inline-flex items-center gap-1 transition-colors disabled:opacity-40"
                                  >
                                    <span className="relative inline-flex items-center">
                                      <Play className="h-3 w-3" strokeWidth={1.75} />
                                      <Plus
                                        className="h-2.5 w-2.5 -ml-0.5 -mt-1.5"
                                        strokeWidth={2.25}
                                      />
                                    </span>
                                    <span>{t('qcmd.runNewTab')}</span>
                                  </button>
                                </div>

                                <div className="flex items-center gap-0.5 opacity-70 group-hover/card:opacity-100 transition-opacity">
                                  <button
                                    type="button"
                                    onClick={() => onOpenEditCommand(item)}
                                    title={t('qcmd.editCmdTitle')}
                                    className="inline-flex h-5.5 w-5.5 items-center justify-center rounded text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors"
                                  >
                                    <Pencil className="h-3 w-3" strokeWidth={1.75} />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setDeletingItem(item)}
                                    title={t('qcmd.deleteCmdTitle')}
                                    className="inline-flex h-5.5 w-5.5 items-center justify-center rounded text-fg-secondary hover:bg-status-danger-bg hover:text-status-danger-fg transition-colors"
                                  >
                                    <Trash2 className="h-3 w-3" strokeWidth={1.75} />
                                  </button>
                                </div>
                              </div>
                            </div>
                          )
                        })
                      )}
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>

      {/* Right-edge Resize Drag Handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        title={t('qcmd.resizeTitle')}
        onMouseDown={(e) => {
          e.preventDefault()
          setIsResizing(true)
        }}
        className={`absolute top-0 right-0 bottom-0 w-1 cursor-col-resize transition-colors z-10 ${
          isResizing ? 'bg-accent' : 'hover:bg-accent/50'
        }`}
      />

      {/* High-risk Command Execution Confirmation Dialog */}
      {pendingExec && (
        <ConfirmDialog
          open={true}
          title={
            pendingExec.mode === 'new-tab'
              ? t('qcmd.confirmRunNewTabTitle')
              : t('qcmd.confirmRunTitle')
          }
          confirmLabel={
            pendingExec.mode === 'new-tab'
              ? t('qcmd.confirmRunNewTabBtn')
              : t('qcmd.confirmRunBtn')
          }
          variant="warning"
          onConfirm={handleConfirmExec}
          onCancel={() => setPendingExec(null)}
        >
          <p>{t('qcmd.confirmRunLead', { name: pendingExec.item.name })}</p>
          {(activeTerminalTitle || activeTargetServerName) && (
            <p className="text-[12px] font-medium text-accent">
              {t('qcmd.confirmRunTarget', {
                target: activeTerminalTitle || activeTargetServerName || ''
              })}
            </p>
          )}
          <pre className="p-2.5 rounded-md border border-stroke-default bg-surface-console font-mono-num text-[12px] text-fg-primary max-h-[220px] overflow-auto whitespace-pre-wrap break-all">
            {pendingExec.item.command}
          </pre>
          {pendingExec.item.description && (
            <p className="text-[12px] text-fg-secondary">
              {t('qcmd.confirmRunNote', { desc: pendingExec.item.description })}
            </p>
          )}
        </ConfirmDialog>
      )}

      {/* Delete Command Confirm Dialog */}
      {deletingItem && (
        <ConfirmDialog
          open={true}
          busy={deletingItemBusy}
          title={t('qcmd.confirmDeleteCmdTitle')}
          confirmLabel={t('common.delete')}
          variant="danger"
          onConfirm={() => void handleConfirmDeleteItem()}
          onCancel={() => setDeletingItem(null)}
        >
          <p>{t('qcmd.confirmDeleteCmdBody', { name: deletingItem.name })}</p>
        </ConfirmDialog>
      )}

      {/* Delete Group Confirm Dialog */}
      {deletingGroup && (
        <ConfirmDialog
          open={true}
          busy={deletingGroupBusy}
          title={t('qcmd.confirmDeleteGroupTitle')}
          confirmLabel={t('common.delete')}
          variant="danger"
          onConfirm={() => void handleConfirmDeleteGroup()}
          onCancel={() => setDeletingGroup(null)}
        >
          <p>{t('qcmd.confirmDeleteGroupBody', { name: deletingGroup.name })}</p>
          {deletingGroupItemCount > 0 && (
            <div className="p-3 rounded-md border border-stroke-default bg-surface-base space-y-2">
              <div className="text-[12.5px] font-medium text-fg-primary">
                {t('qcmd.deleteGroupHasItems', { count: deletingGroupItemCount })}
              </div>
              <label className="flex items-center gap-2 text-[12.5px] text-fg-primary cursor-pointer">
                <input
                  type="radio"
                  name="deleteGroupMode"
                  value="move-to-default"
                  checked={deleteGroupMode === 'move-to-default'}
                  onChange={() => setDeleteGroupMode('move-to-default')}
                  className="accent-[var(--accent-primary)]"
                />
                <span>{t('qcmd.deleteGroupMove')}</span>
              </label>
              <label className="flex items-center gap-2 text-[12.5px] text-status-danger-fg cursor-pointer">
                <input
                  type="radio"
                  name="deleteGroupMode"
                  value="delete-commands"
                  checked={deleteGroupMode === 'delete-commands'}
                  onChange={() => setDeleteGroupMode('delete-commands')}
                  className="accent-[var(--accent-primary)]"
                />
                <span>{t('qcmd.deleteGroupPurge', { count: deletingGroupItemCount })}</span>
              </label>
            </div>
          )}
        </ConfirmDialog>
      )}
    </aside>
  )
}
