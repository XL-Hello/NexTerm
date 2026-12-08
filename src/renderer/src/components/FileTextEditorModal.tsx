import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, Save, X } from 'lucide-react'
import type { FileBrowserTarget } from '@shared/types'
import { useI18n } from '../i18n'

interface FileTextEditorModalProps {
  open: boolean
  target: FileBrowserTarget | null
  filePath: string
  fileName: string
  onClose: () => void
  onSaved: (fileName: string) => void
  onError: (msg: string) => void
}

export function FileTextEditorModal({
  open,
  target,
  filePath,
  fileName,
  onClose,
  onSaved,
  onError
}: FileTextEditorModalProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [content, setContent] = useState('')
  const [initialContent, setInitialContent] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)

  const isDirty = content !== initialContent

  useEffect(() => {
    if (!open || !target || !filePath) return
    let active = true
    setLoading(true)
    setLoadError(null)
    setContent('')
    setInitialContent('')

    void window.api
      .fbReadText(target, filePath)
      .then((res) => {
        if (!active) return
        if (res.ok && res.data) {
          setContent(res.data.content)
          setInitialContent(res.data.content)
        } else {
          setLoadError(res.error ?? 'Failed to read file')
        }
      })
      .catch((err) => {
        if (!active) return
        setLoadError(String(err))
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    return () => {
      active = false
    }
  }, [open, target, filePath])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        e.preventDefault()
        onClose()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (!loading && !saving && !loadError) {
          void handleSave()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  if (!open || !target) return null

  const handleSave = async () => {
    if (!target || saving || loading || loadError) return
    setSaving(true)
    try {
      const res = await window.api.fbWriteText(target, filePath, content)
      if (res.ok) {
        setInitialContent(content)
        onSaved(fileName)
        onClose()
      } else {
        onError(res.error ?? 'Save failed')
      }
    } catch (err) {
      onError(String(err))
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-5"
      onClick={() => {
        if (!saving) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-3xl max-h-[86vh] flex flex-col rounded-lg border border-stroke-strong bg-surface-card shadow-fluent-dialog overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-stroke-default flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className={`font-mono text-[10.5px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${
                target.kind === 'adb'
                  ? 'bg-status-success-bg text-status-success-fg'
                  : 'bg-accent-soft text-accent'
              }`}
            >
              {target.kind === 'adb' ? 'ADB' : 'SFTP'}
            </span>
            <span className="text-[13.5px] font-semibold text-fg-primary truncate">{fileName}</span>
            <span
              title={filePath}
              className="font-mono text-[11.5px] text-fg-muted truncate hidden sm:inline"
            >
              {filePath}
            </span>
            {isDirty && (
              <span className="text-[11px] font-medium px-1.5 py-0.5 rounded bg-status-warning-bg text-status-warning-fg shrink-0">
                {t('fileBrowser.editorDirty')}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="h-7 w-7 rounded flex items-center justify-center text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-4 flex-1 min-h-0 overflow-hidden flex flex-col">
          {loading ? (
            <div className="h-[360px] flex items-center justify-center gap-2 text-fg-secondary text-[13px]">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              <span>{t('fileBrowser.editorLoading')}</span>
            </div>
          ) : loadError ? (
            <div className="h-[220px] flex flex-col items-center justify-center gap-2 text-center px-4">
              <p className="text-[13px] font-medium text-status-danger-fg">{loadError}</p>
            </div>
          ) : (
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              spellCheck={false}
              className="w-full h-[380px] rounded-md border border-stroke-default bg-surface-base text-fg-primary font-mono text-[12.5px] leading-relaxed p-3 outline-none focus:border-accent resize-none"
            />
          )}
        </div>

        <div className="px-4 py-2.5 border-t border-stroke-default bg-surface-subtle flex items-center justify-between gap-3">
          <span className="text-[11.5px] text-fg-secondary truncate">
            {t('fileBrowser.editorHint')}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="h-8 px-3 rounded-md border border-stroke-default bg-surface-card hover:bg-surface-card-hover text-[12.5px] font-medium text-fg-primary disabled:opacity-40"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              disabled={loading || saving || Boolean(loadError)}
              onClick={() => void handleSave()}
              className="h-8 px-3.5 rounded-md bg-accent hover:bg-accent-hover text-white text-[12.5px] font-medium inline-flex items-center gap-1.5 disabled:opacity-45"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              {t('fileBrowser.editorSave')}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}
