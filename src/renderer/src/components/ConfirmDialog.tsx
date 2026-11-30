import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Info, ShieldAlert, X } from 'lucide-react'
import { useI18n } from '../i18n'

export interface ConfirmDialogProps {
  open: boolean
  title: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'default' | 'warning' | 'danger'
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
  children: React.ReactNode
}

export function ConfirmDialog({
  open,
  title,
  confirmLabel,
  cancelLabel,
  variant = 'default',
  busy = false,
  onConfirm,
  onCancel,
  children
}: ConfirmDialogProps): React.JSX.Element | null {
  const { t } = useI18n()
  const resolvedConfirmLabel = confirmLabel ?? t('common.confirm')
  const resolvedCancelLabel = cancelLabel ?? t('common.cancel')
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.stopPropagation()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, busy, onCancel])

  if (!open) return null

  const Icon =
    variant === 'danger' ? ShieldAlert : variant === 'warning' ? AlertTriangle : Info

  const iconClass =
    variant === 'danger'
      ? 'text-status-danger-fg bg-status-danger-bg border-status-danger-border'
      : variant === 'warning'
        ? 'text-status-warning-fg bg-status-warning-bg border-status-warning-border'
        : 'text-accent bg-accent-soft border-stroke-default'

  const confirmBtnClass =
    variant === 'danger'
      ? 'bg-status-danger-fg text-accent-fg hover:opacity-90'
      : variant === 'warning'
        ? 'bg-status-warning-fg text-accent-fg hover:opacity-90'
        : 'bg-accent text-accent-fg hover:bg-accent-hover'

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-[460px] max-w-[calc(100vw-32px)] rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 pt-4 pb-3 border-b border-stroke-default">
          <div className="flex items-center gap-2.5">
            <span
              className={`inline-flex h-7 w-7 items-center justify-center rounded-md border ${iconClass}`}
            >
              <Icon className="h-4 w-4" strokeWidth={1.75} />
            </span>
            <h2 className="text-[14px] font-semibold text-fg-primary">{title}</h2>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary transition-colors disabled:opacity-40"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="px-5 py-4 text-[13px] text-fg-primary space-y-3">{children}</div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 bg-surface-base border-t border-stroke-default">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="h-8 px-3.5 rounded-md border border-stroke-strong bg-surface-card text-[13px] font-medium text-fg-primary hover:bg-surface-card-hover transition-colors disabled:opacity-40"
          >
            {resolvedCancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`h-8 px-4 rounded-md text-[13px] font-medium transition-all disabled:opacity-40 ${confirmBtnClass}`}
          >
            {busy ? t('common.processing') : resolvedConfirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
