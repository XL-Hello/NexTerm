import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Download, Globe, Server, X } from 'lucide-react'
import type {
  ActionResult,
  QuickCommandExportResult,
  QuickCommandGroup,
  QuickCommandItem
} from '@shared/types'
import { useI18n } from '../i18n'

interface QuickCommandExportModalProps {
  open: boolean
  groups: QuickCommandGroup[]
  items: QuickCommandItem[]
  onClose: () => void
  onExport: (groupIds: string[]) => Promise<ActionResult<QuickCommandExportResult>>
}

export function QuickCommandExportModal({
  open,
  groups,
  items,
  onClose,
  onExport
}: QuickCommandExportModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [exporting, setExporting] = useState(false)

  const countByGroup = useMemo(() => {
    const map = new Map<string, number>()
    for (const item of items) {
      map.set(item.groupId, (map.get(item.groupId) ?? 0) + 1)
    }
    return map
  }, [items])

  useEffect(() => {
    if (!open) return
    setSelectedIds(new Set(groups.map((g) => g.id)))
  }, [open, groups])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !exporting) {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, exporting, onClose])

  if (!open) return null

  const allSelected = groups.length > 0 && selectedIds.size === groups.length

  const toggleGroup = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAll = () => {
    if (allSelected) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(groups.map((g) => g.id)))
    }
  }

  const selectedCommandCount = groups.reduce((acc, g) => {
    return acc + (selectedIds.has(g.id) ? (countByGroup.get(g.id) ?? 0) : 0)
  }, 0)

  const handleExport = async () => {
    if (selectedIds.size === 0) return
    setExporting(true)
    try {
      const res = await onExport(Array.from(selectedIds))
      if (res.ok) {
        onClose()
      }
    } finally {
      setExporting(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !exporting) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-[460px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-stroke-default shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent border border-stroke-default">
              <Download className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">{t('qcmdExport.title')}</h2>
          </div>
          <button
            type="button"
            disabled={exporting}
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors disabled:opacity-40"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[12.5px] text-fg-secondary">{t('qcmdExport.desc')}</span>
            <button
              type="button"
              onClick={toggleAll}
              className="text-[12px] text-accent hover:underline shrink-0"
            >
              {allSelected ? t('qcmdExport.deselectAll') : t('qcmdExport.selectAll')}
            </button>
          </div>

          {groups.length === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-fg-muted border border-dashed border-stroke-strong rounded-md">
              {t('qcmd.emptyGroups')}
            </div>
          ) : (
            <div className="divide-y divide-stroke-default rounded-md border border-stroke-default overflow-hidden">
              {groups.map((group) => {
                const checked = selectedIds.has(group.id)
                const cmdCount = countByGroup.get(group.id) ?? 0
                return (
                  <label
                    key={group.id}
                    className="flex items-center gap-2.5 px-3 py-2 bg-surface-card hover:bg-surface-card-hover cursor-pointer transition-colors"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleGroup(group.id)}
                      className="h-3.5 w-3.5 accent-[var(--accent-primary)] rounded shrink-0"
                    />
                    <span className="flex-1 text-[13px] text-fg-primary truncate font-medium">
                      {group.name}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] border shrink-0 ${
                        group.scope === 'global'
                          ? 'bg-accent-soft text-accent border-stroke-default'
                          : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                      }`}
                    >
                      {group.scope === 'global' ? (
                        <>
                          <Globe className="h-2.5 w-2.5" strokeWidth={1.75} />
                          {t('qcmd.scopeGlobal')}
                        </>
                      ) : (
                        <>
                          <Server className="h-2.5 w-2.5" strokeWidth={1.75} />
                          {t('qcmd.scopeServer')}
                        </>
                      )}
                    </span>
                    <span className="font-mono-num text-[11.5px] text-fg-muted w-12 text-right shrink-0">
                      {cmdCount}
                    </span>
                  </label>
                )
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-5 py-3 bg-surface-base border-t border-stroke-default shrink-0">
          <span className="text-[12px] text-fg-secondary font-mono-num">
            {t('qcmdExport.summary', {
              groups: selectedIds.size,
              commands: selectedCommandCount
            })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={exporting}
              onClick={onClose}
              className="h-8 px-3.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[13px] font-medium text-fg-primary transition-colors disabled:opacity-40"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={exporting || selectedIds.size === 0}
              onClick={() => void handleExport()}
              className="h-8 px-4 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[13px] font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
              {exporting ? t('common.processing') : t('qcmdExport.exportBtn')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}
