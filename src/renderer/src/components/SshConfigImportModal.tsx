import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Download, LockKeyhole, Search, X } from 'lucide-react'
import type { ServerProfile, SshConfigHostEntry } from '@shared/types'
import { useI18n } from '../i18n'
import { getSshImportInput, matchesSshConfigEntry, sshErrorMessage } from './sshConfigForm'

interface SshConfigImportModalProps {
  servers: ServerProfile[]
  onClose: () => void
  onImported: (servers: ServerProfile[]) => Promise<void>
}

export function SshConfigImportModal({
  servers,
  onClose,
  onImported
}: SshConfigImportModalProps): React.JSX.Element {
  const { t } = useI18n()
  const [path, setPath] = useState('')
  const [entries, setEntries] = useState<SshConfigHostEntry[]>([])
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [loading, setLoading] = useState(true)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<{ key: 'localSsh.loadFailed' | 'sshSync.importFailed'; detail: string } | null>(null)

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const info = await window.api.getSshConfigPath()
        if (!active) return
        setPath(info.effectivePath)
        const configEntries = await window.api.listSshConfigEntries()
        if (active) setEntries(configEntries)
      } catch (err) {
        if (active) setError({ key: 'localSsh.loadFailed', detail: sshErrorMessage(err) })
      } finally {
        if (active) setLoading(false)
      }
    }
    void load()
    return () => { active = false }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (!importing) onClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose, importing])

  const normalizedQuery = query.trim().toLowerCase()
  const visible = entries.filter((entry) => !normalizedQuery || matchesSshConfigEntry(entry, normalizedQuery))
  const selectable = visible.filter((entry) => getSshImportInput(entry) !== null)
  const allVisibleSelected = selectable.length > 0 && selectable.every((entry) => selected.has(entry.rawLineStart))
  const existingHosts = new Set(servers.map((server) => server.name?.trim().toLowerCase()))
  const toggleVisible = () => {
    setSelected((previous) => {
      const next = new Set(previous)
      for (const { rawLineStart } of selectable) {
        if (allVisibleSelected) next.delete(rawLineStart)
        else next.add(rawLineStart)
      }
      return next
    })
  }

  const importSelected = async () => {
    const inputs = entries.flatMap((entry) => {
      if (!selected.has(entry.rawLineStart)) return []
      const input = getSshImportInput(entry)
      return input ? [input] : []
    })
    if (importing || inputs.length === 0) return
    setImporting(true)
    setError(null)
    try {
      const imported = await window.api.importServersFromSshConfig(inputs)
      await onImported(imported)
    } catch (err) {
      setError({ key: 'sshSync.importFailed', detail: sshErrorMessage(err) })
    } finally {
      setImporting(false)
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[55] flex items-center justify-center bg-surface-overlay p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !importing) onClose()
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="ssh-import-title"
        className="flex max-h-full w-full max-w-[720px] flex-col overflow-hidden rounded-lg border border-stroke-default bg-surface-card shadow-fluent-dialog"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-stroke-default px-5 py-3.5">
          <h2 id="ssh-import-title" className="flex items-center gap-2.5 text-[14px] font-semibold text-fg-primary">
            <Download className="h-4 w-4 text-accent" />
            {t('sshSync.fromUser')}
          </h2>
          <button type="button" onClick={onClose} disabled={importing} aria-label={t('common.close')}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fg-secondary hover:bg-surface-subtle disabled:opacity-50">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
          <div className="flex items-start gap-2.5 rounded-lg border border-stroke-default bg-surface-base px-3 py-2.5">
            <LockKeyhole className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <dl>
                <dt className="text-xs font-semibold text-fg-secondary">{t('localSsh.configPath')}</dt>
                <dd><code className="break-all text-fg-primary select-text">{path || '—'}</code></dd>
              </dl>
              <p className="text-xs text-fg-secondary">{t('sshSync.pathHint')}</p>
            </div>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute top-2 left-2.5 h-4 w-4 text-fg-secondary" />
            <input type="search" autoFocus value={query} onChange={(event) => setQuery(event.target.value)}
              disabled={importing} aria-label={t('sshSync.search')} placeholder={t('sshSync.search')}
              className="h-8 w-full rounded-md border border-stroke-strong bg-surface-card pr-2 pl-8 text-fg-primary placeholder:text-fg-muted" />
          </div>
          {error && (
            <p role="alert" className="rounded-md border border-status-danger-border bg-status-danger-bg p-2 text-status-danger-fg">
              {t(error.key, { error: error.detail })}
            </p>
          )}
          {loading && <p role="status" className="text-fg-secondary">{t('common.processing')}</p>}
          {!loading && !error && visible.length === 0 && (
            <p className="text-fg-secondary">{t('sshSync.noMatches')}</p>
          )}
          {visible.length > 0 && (
            <>
              <button type="button" onClick={toggleVisible} disabled={importing || selectable.length === 0}
                className="rounded-md border border-stroke-strong bg-surface-card px-2.5 py-1 text-fg-primary hover:bg-surface-card-hover disabled:opacity-50">
                {t(allVisibleSelected ? 'sshSync.deselectAll' : 'sshSync.selectAll')}
              </button>
              <ul className="space-y-2">
                {visible.map((entry) => {
                  const id = entry.rawLineStart
                  const canImport = getSshImportInput(entry) !== null
                  const checked = selected.has(id)
                  return (
                    <li key={id}>
                      <label className={`flex items-start gap-2.5 rounded-md border px-3 py-2 ${checked ? 'border-accent bg-accent-soft' : 'border-stroke-default bg-surface-card'}`}>
                        <input type="checkbox" checked={checked} disabled={!canImport || importing}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-accent" aria-label={`Host ${entry.host}`}
                          onChange={(event) => {
                            const isChecked = event.target.checked
                            setSelected((previous) => {
                              const next = new Set(previous)
                              if (isChecked) next.add(id)
                              else next.delete(id)
                              return next
                            })
                          }} />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                            <span className="text-fg-secondary">{t('serverModal.remark')}</span>
                            <code className="font-mono font-semibold break-all text-fg-primary">{entry.host}</code>
                            {existingHosts.has(entry.host.toLowerCase()) && (
                              <span className="rounded bg-surface-subtle px-1.5 text-[11px] text-fg-secondary">{t('sshSync.existing')}</span>
                            )}
                          </div>
                          <dl className="grid gap-x-3 gap-y-1 text-[12px] sm:grid-cols-3">
                            {([
                              ['serverModal.primaryHost', entry.hostName],
                              ['serverModal.username', entry.user],
                              ['serverModal.port', entry.port],
                              ['serverModal.privateKey', entry.identityFile]
                            ] as const).map(([label, value]) => (
                              <div key={label} className={label === 'serverModal.privateKey' ? 'sm:col-span-3' : undefined}>
                                <dt className="mr-1 inline text-fg-secondary">{t(label)}</dt>
                                <dd className="inline font-mono break-all text-fg-primary">{value ?? '—'}</dd>
                              </div>
                            ))}
                          </dl>
                          {!canImport && (
                            <p className="text-[12px] text-fg-secondary">
                              {t(entry.isManagedCompatible && !entry.user?.trim() ? 'sshSync.missingUser' : 'sshSync.unsupported')}
                            </p>
                          )}
                        </div>
                      </label>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
        </div>

        <footer className="flex shrink-0 items-center gap-2 border-t border-stroke-default bg-surface-base px-5 py-3">
          <span aria-live="polite" className="mr-auto text-fg-secondary">{t('sshSync.selected', { count: selected.size })}</span>
          <button type="button" onClick={onClose} disabled={importing}
            className="h-8 rounded-md border border-stroke-strong bg-surface-card px-3.5 text-fg-primary hover:bg-surface-card-hover disabled:opacity-50">
            {t('common.cancel')}
          </button>
          <button type="button" onClick={() => void importSelected()} disabled={importing || selected.size === 0}
            className="h-8 rounded-md bg-accent px-4 font-medium text-accent-fg hover:bg-accent-hover disabled:opacity-50">
            {t(importing ? 'common.processing' : 'sshSync.confirmImport')}
          </button>
        </footer>
      </section>
    </div>,
    document.body
  )
}
