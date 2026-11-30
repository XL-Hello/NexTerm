import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { FileJson, Globe, Server, Upload, X } from 'lucide-react'
import type {
  ActionResult,
  QuickCommandGroup,
  QuickCommandImportOptions,
  QuickCommandImportPreview,
  QuickCommandImportResult,
  QuickCommandItem
} from '@shared/types'
import { useI18n } from '../i18n'

interface QuickCommandImportModalProps {
  open: boolean
  preview: QuickCommandImportPreview | null
  selectedServerId?: string
  onClose: () => void
  onConfirmImport: (
    options: QuickCommandImportOptions
  ) => Promise<
    ActionResult<
      QuickCommandImportResult & { groups: QuickCommandGroup[]; items: QuickCommandItem[] }
    >
  >
}

export function QuickCommandImportModal({
  open,
  preview,
  selectedServerId,
  onClose,
  onConfirmImport
}: QuickCommandImportModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [mapServerScopeTo, setMapServerScopeTo] = useState<'current' | 'global'>('current')
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    if (!open) return
    setMapServerScopeTo(selectedServerId ? 'current' : 'global')
  }, [open, selectedServerId])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !importing) {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, importing, onClose])

  if (!open || !preview) return null

  const handleConfirm = async () => {
    setImporting(true)
    try {
      const res = await onConfirmImport({
        filePath: preview.filePath,
        serverId: selectedServerId,
        mapServerScopeTo: selectedServerId ? mapServerScopeTo : 'global'
      })
      if (res.ok) {
        onClose()
      }
    } finally {
      setImporting(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !importing) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-[480px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] flex flex-col rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-stroke-default shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-accent-soft text-accent border border-stroke-default">
              <Upload className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">{t('qcmdImport.title')}</h2>
          </div>
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors disabled:opacity-40"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5">
          <div className="flex items-start gap-2 p-2.5 rounded-md border border-stroke-default bg-surface-base">
            <FileJson className="h-4 w-4 text-accent shrink-0 mt-0.5" strokeWidth={1.75} />
            <div className="min-w-0 flex-1">
              <div
                className="font-mono-num text-[11.5px] text-fg-primary truncate"
                title={preview.filePath}
              >
                {preview.filePath}
              </div>
              <div className="text-[11.5px] text-fg-secondary mt-0.5 font-mono-num">
                {t('qcmdImport.summary', {
                  groups: preview.groupCount,
                  commands: preview.commandCount
                })}
              </div>
            </div>
          </div>

          <div className="divide-y divide-stroke-default rounded-md border border-stroke-default max-h-[200px] overflow-y-auto">
            {preview.groups.map((g, idx) => (
              <div
                key={`${g.name}-${g.scope}-${idx}`}
                className="flex items-center gap-2 px-3 py-2 bg-surface-card"
              >
                <span className="flex-1 text-[12.5px] font-medium text-fg-primary truncate">
                  {g.name}
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10.5px] border shrink-0 ${
                    g.scope === 'global'
                      ? 'bg-accent-soft text-accent border-stroke-default'
                      : 'bg-surface-subtle text-fg-secondary border-stroke-default'
                  }`}
                >
                  {g.scope === 'global' ? (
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
                  {g.commandCount}
                </span>
              </div>
            ))}
          </div>

          {preview.hasServerScopedGroups && (
            <div className="p-3 rounded-md border border-stroke-default bg-surface-base space-y-2">
              <div className="text-[12.5px] font-medium text-fg-primary">
                {t('qcmdImport.mapServerTitle')}
              </div>
              <div className="space-y-1.5">
                <label
                  className={`flex items-center gap-2 text-[12.5px] cursor-pointer ${
                    !selectedServerId ? 'opacity-50 cursor-not-allowed' : 'text-fg-primary'
                  }`}
                >
                  <input
                    type="radio"
                    name="mapServerScopeTo"
                    value="current"
                    disabled={!selectedServerId}
                    checked={mapServerScopeTo === 'current'}
                    onChange={() => setMapServerScopeTo('current')}
                    className="accent-[var(--accent-primary)]"
                  />
                  <span>{t('qcmdImport.mapCurrent')}</span>
                </label>
                <label className="flex items-center gap-2 text-[12.5px] text-fg-primary cursor-pointer">
                  <input
                    type="radio"
                    name="mapServerScopeTo"
                    value="global"
                    checked={mapServerScopeTo === 'global'}
                    onChange={() => setMapServerScopeTo('global')}
                    className="accent-[var(--accent-primary)]"
                  />
                  <span>{t('qcmdImport.mapGlobal')}</span>
                </label>
              </div>
            </div>
          )}

          <p className="text-[11.5px] text-fg-muted leading-relaxed">
            {t('qcmdImport.mergeNote')}
          </p>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3 bg-surface-base border-t border-stroke-default shrink-0">
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            className="h-8 px-3.5 rounded-md border border-stroke-strong bg-surface-card hover:bg-surface-card-hover text-[13px] font-medium text-fg-primary transition-colors disabled:opacity-40"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            disabled={importing}
            onClick={() => void handleConfirm()}
            className="h-8 px-4 rounded-md bg-accent hover:bg-accent-hover text-accent-fg text-[13px] font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-40"
          >
            <Upload className="h-3.5 w-3.5" strokeWidth={1.75} />
            {importing ? t('common.processing') : t('qcmdImport.importBtn')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
