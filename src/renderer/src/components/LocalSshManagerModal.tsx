import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft, Check, ChevronDown, FileCog, FolderCog, FolderOpen, KeyRound, Network,
  Pencil, Plus, RefreshCw, Search, Server, Terminal, Trash2, UserRound, X
} from 'lucide-react'
import type {
  ActionResult,
  LocalSshSessionStartInput,
  SaveSshConfigEntryInput,
  SshConfigHostEntry,
  SshConfigPathInfo
} from '@shared/types'
import { useI18n, type TranslationKey } from '../i18n'
import { ConfirmDialog } from './ConfirmDialog'
import { LocalSshTerminalModal } from './LocalSshTerminalModal'
import { isConcreteSshHost, isSshDestination, sshErrorMessage } from './sshConfigForm'

interface LocalSshManagerModalProps {
  fontSize: number
  onClose: () => void
  onNotify: (message: string, variant: 'success' | 'warning') => void
}

const entryFields = [
  ['host', 'serverModal.remark', Terminal],
  ['hostName', 'serverModal.primaryHost', Server],
  ['user', 'serverModal.username', UserRound],
  ['identityFile', 'serverModal.privateKey', KeyRound]
] as const

const entryDetails = [
  entryFields[1], entryFields[2], ['port', 'serverModal.port', Network], entryFields[3]
] as const

type EntryForm = Record<(typeof entryFields)[number][0], string> &
  Pick<SaveSshConfigEntryInput, 'originalHost' | 'blockIndex' | 'expectedFileVersion'>
type Confirmation =
  | { kind: 'overwrite'; input: SaveSshConfigEntryInput; path: string; fileVersion: string }
  | { kind: 'delete'; entry: SshConfigHostEntry; path: string }

const buttonClass = 'inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-md border border-stroke-strong bg-surface-card px-3 font-medium text-fg-primary hover:bg-surface-card-hover disabled:opacity-50'
const primaryClass = 'inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-md bg-accent px-3.5 font-medium text-accent-fg hover:bg-accent-hover disabled:opacity-50'
const quietButtonClass = 'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-fg-secondary hover:bg-surface-subtle hover:text-fg-primary disabled:opacity-50'
const inputClass = 'h-9 min-w-0 w-full rounded-md border border-stroke-strong bg-surface-card px-2.5 text-fg-primary placeholder:text-fg-muted disabled:opacity-50'
const badgeClass = 'inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold'

function quoteSshArgument(value: string): string {
  if (/^[\w.:/@+~\\-]+$/u.test(value)) return value
  return `"${value.replace(/(\\*)"/gu, '$1$1\\"').replace(/\\+$/u, '$&$&')}"`
}

function connectionPreview(form: EntryForm): string {
  const hostName = form.hostName.trim()
  const user = form.user.trim()
  const identityFile = form.identityFile.trim()
  const target = hostName ? quoteSshArgument(user ? `${user}@${hostName}` : hostName) : '<HostName>'
  return `ssh -F none -o StrictHostKeyChecking=ask${identityFile ? ` -i ${quoteSshArgument(identityFile)}` : ''} ${target}`
}

export function LocalSshManagerModal({
  fontSize,
  onClose,
  onNotify
}: LocalSshManagerModalProps): React.JSX.Element {
  const { t } = useI18n()
  const [path, setPath] = useState<SshConfigPathInfo>()
  const [pathMenuOpen, setPathMenuOpen] = useState(false)
  const pathControl = useRef<HTMLDivElement>(null)
  const pathTrigger = useRef<HTMLButtonElement>(null)
  const [entries, setEntries] = useState<SshConfigHostEntry[]>([])
  const [query, setQuery] = useState('')
  const [form, setForm] = useState<EntryForm | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const [terminal, setTerminal] = useState<LocalSshSessionStartInput | null>(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<{ key: TranslationKey; detail?: string } | null>(null)

  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const info = await window.api.getSshConfigPath()
        if (!active) return
        setPath(info)
        const configEntries = await window.api.listSshConfigEntries()
        if (active) setEntries(configEntries)
      } catch (err) {
        if (active) setError({ key: 'localSsh.loadFailed', detail: sshErrorMessage(err) })
      } finally {
        if (active) setBusy(false)
      }
    }
    void load()
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!pathMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !pathControl.current?.contains(event.target)) {
        setPathMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [pathMenuOpen])

  useEffect(() => {
    if (pathMenuOpen && !busy) {
      pathControl.current?.querySelector<HTMLButtonElement>('button[aria-current="true"]')?.focus()
    }
  }, [pathMenuOpen, busy])

  useEffect(() => {
    if (terminal || confirmation) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      if (pathMenuOpen) {
        setPathMenuOpen(false)
        pathTrigger.current?.focus()
      } else if (!busy) onClose()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [busy, confirmation, onClose, pathMenuOpen, terminal])

  const run = async (operation: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await operation()
    } catch (err) {
      setError({ key: 'localSsh.actionFailed', detail: sshErrorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const loadPathEntries = async (info: SshConfigPathInfo) => {
    setPath(info)
    setEntries([])
    if (info.effectivePath !== path?.effectivePath) setQuery('')
    setEntries(await window.api.listSshConfigEntries())
  }

  const pathResult = (result: ActionResult<SshConfigPathInfo>) => {
    if (!result.ok || !result.data) throw new Error(result.error ?? t('common.unknown'))
    return result.data
  }

  const selectPath = (nextPath: string | null) => {
    setPathMenuOpen(false)
    pathTrigger.current?.focus()
    if (nextPath === (path?.isCustom ? path.effectivePath : null)) return
    void run(async () => loadPathEntries(await window.api.setSshConfigPath(nextPath)))
  }

  const browseConfig = () => {
    setPathMenuOpen(false)
    pathTrigger.current?.focus()
    void run(async () => {
      const picked = await window.api.pickLocalPath({
        mode: 'file',
        title: t('localSsh.pickConfig'),
        defaultPath: path?.effectivePath
      })
      if (picked) await loadPathEntries(pathResult(await window.api.addSshConfigPath(picked)))
    })
  }

  const removePath = (savedPath: string) => run(async () => {
    const info = pathResult(await window.api.removeSshConfigPath(savedPath))
    if (info.effectivePath === path?.effectivePath) setPath(info)
    else await loadPathEntries(info)
  })

  const browseIdentity = () => run(async () => {
    const picked = await window.api.pickLocalPath({
      mode: 'file',
      title: t('serverModal.pickKeyTitle'),
      defaultPath: form?.identityFile.trim() || undefined
    })
    if (picked) setForm((previous) => previous && { ...previous, identityFile: picked })
  })

  const editEntry = (entry?: SshConfigHostEntry) => {
    setPathMenuOpen(false)
    setError(null)
    setForm({
      originalHost: entry?.host,
      blockIndex: entry?.blockIndex,
      expectedFileVersion: entry?.fileVersion,
      host: entry?.host ?? '',
      hostName: entry?.hostName ?? '',
      user: entry?.user ?? '',
      identityFile: entry?.identityFile ?? ''
    })
  }

  const readForm = (forConnection: boolean): SaveSshConfigEntryInput | undefined => {
    if (!form) return
    const host = form.host.trim()
    const hostName = form.hostName.trim() || undefined
    const user = form.user.trim() || undefined
    if ((!forConnection || host) && !isConcreteSshHost(host)) {
      setError({ key: 'serverModal.errHost' })
      return
    }
    if ((forConnection || hostName) && (!hostName || !isSshDestination(hostName))) {
      setError({ key: 'serverModal.errPrimaryHost' })
      return
    }
    if (user && !isSshDestination(user)) {
      setError({ key: 'serverModal.errUsername' })
      return
    }
    setError(null)
    const { originalHost, blockIndex, expectedFileVersion } = form
    return {
      originalHost, blockIndex, expectedFileVersion, host, hostName, user,
      expectedPath: path?.effectivePath,
      identityFile: form.identityFile.trim() || undefined
    }
  }

  const refreshEntries = async () => {
    try {
      await loadPathEntries(await window.api.getSshConfigPath())
    } catch (err) {
      setError({ key: 'localSsh.loadFailed', detail: sshErrorMessage(err) })
    }
  }

  const saveEntry = (input: SaveSshConfigEntryInput) => run(async () => {
    const result = await window.api.upsertSshConfigEntry({ ...input, preservePort: true })
    if (result.status === 'conflict') {
      setConfirmation({ kind: 'overwrite', input, path: result.effectivePath, fileVersion: result.fileVersion })
      return
    }
    if (result.status === 'version_changed') {
      setConfirmation(null)
      if (input.blockIndex !== undefined) setForm(null)
      setError({ key: input.blockIndex === undefined ? 'sshSync.configChanged' : 'localSsh.entryChanged' })
      await refreshEntries()
      return
    }
    setConfirmation(null)
    setForm(null)
    await refreshEntries()
  })

  const confirmAction = (action: Confirmation) => {
    if (action.kind === 'overwrite') {
      return saveEntry({
        ...action.input,
        overwriteExisting: true,
        expectedPath: action.path,
        expectedFileVersion: action.fileVersion
      })
    }
    return run(async () => {
      const { host, blockIndex, fileVersion } = action.entry
      try {
        await window.api.deleteSshConfigEntry(host, blockIndex, fileVersion)
      } finally {
        setConfirmation(null)
        await refreshEntries()
      }
    })
  }

  const cancelConfirmation = () => {
    setConfirmation(null)
    setError(null)
  }

  const normalizedQuery = query.trim().toLowerCase()
  const visibleEntries = entries.filter((entry) => [entry.host, entry.hostName, entry.user]
    .some((value) => value?.toLowerCase().includes(normalizedQuery)))
  const preview = form && connectionPreview(form)
  const pathChoices = path ? [null, ...path.savedPaths] : []
  const hosts = new Set<string>()
  const duplicateHosts = new Set<string>()
  for (const { host } of entries) {
    if (hosts.has(host)) duplicateHosts.add(host)
    hosts.add(host)
  }

  const errorNotice = error && (
    <p role="alert" className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-status-danger-fg">
      {t(error.key, { error: error.detail ?? '' })}
    </p>
  )

  return (
    <>
      {createPortal(
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-surface-overlay p-4"
          inert={!!confirmation || !!terminal}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busy && !confirmation && !terminal) onClose()
          }}>
          <section role="dialog" aria-modal="true" aria-labelledby="local-ssh-manager-title"
            className="flex max-h-[86vh] w-full max-w-[880px] flex-col rounded-xl border border-stroke-default bg-surface-card shadow-fluent-dialog">
            <header className="flex shrink-0 items-start gap-3.5 px-4 py-4 sm:px-6 sm:py-5">
              <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent">
                <FolderCog className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                  <h2 id="local-ssh-manager-title" className="text-lg font-semibold text-fg-primary">{t('localSsh.manage')}</h2>
                  {path && !busy && !error && (
                    <span className={`${badgeClass} bg-accent-soft text-accent`}>
                      {t('localSsh.entryCount', { count: entries.length })}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-fg-secondary">{t('localSsh.subtitle')}</p>
              </div>
              <button type="button" onClick={onClose} disabled={busy} aria-label={t('common.close')}
                className={`${quietButtonClass} w-8`}>
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </header>

            <div className="relative z-10 shrink-0 border-y border-stroke-default bg-surface-base px-4 py-3 sm:px-6">
              <div id="local-ssh-path-label" className="mb-1.5 text-xs font-semibold text-fg-secondary">{t('localSsh.configPath')}</div>
              <div className="flex items-start gap-2">
                <div ref={pathControl} className="relative min-w-0 flex-1">
                  <button ref={pathTrigger} type="button" aria-expanded={pathMenuOpen}
                    aria-controls={pathMenuOpen ? 'local-ssh-path-options' : undefined}
                    aria-labelledby="local-ssh-path-label local-ssh-path-value" disabled={busy || !!form || !path}
                    onClick={() => setPathMenuOpen(!pathMenuOpen)}
                    className="flex min-h-10 w-full items-center gap-2 rounded-lg border border-stroke-strong bg-surface-card px-3 py-2 text-left text-fg-primary hover:border-accent/50 hover:bg-surface-card-hover disabled:opacity-60">
                    <FileCog className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 sm:flex-nowrap">
                      <code id="local-ssh-path-value" title={path?.effectivePath}
                        className="min-w-0 flex-[1_0_100%] truncate sm:flex-[1_1_0%]">{path?.effectivePath ?? '—'}</code>
                      {path && (
                        <>
                          <span className={`${badgeClass} ${path.isCustom ? 'bg-accent-soft text-accent' : 'bg-surface-subtle text-fg-secondary'}`}>
                            {t(path.isCustom ? 'localSsh.customPath' : 'common.default')}
                          </span>
                          <span className={`${badgeClass} ${path.exists ? 'bg-status-success-bg text-status-success-fg' : 'bg-status-warning-bg text-status-warning-fg'}`}>
                            {t(path.exists ? 'localSsh.fileExists' : 'localSsh.fileCreateOnSave')}
                          </span>
                        </>
                      )}
                    </span>
                    <ChevronDown className={`h-4 w-4 shrink-0 text-fg-secondary ${pathMenuOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                  </button>
                  {pathMenuOpen && path && (
                    <div id="local-ssh-path-options"
                      className="absolute inset-x-0 top-full z-10 mt-1.5 rounded-lg border border-stroke-strong bg-surface-card p-1.5 shadow-fluent-dialog">
                      <ul className="max-h-[min(40vh,300px)] space-y-0.5 overflow-y-auto p-0.5" aria-labelledby="local-ssh-path-label">
                        {pathChoices.map((savedPath) => {
                          const isDefault = savedPath === null
                          const displayPath = savedPath ?? path.defaultPath
                          const selected = isDefault ? !path.isCustom : path.isCustom && savedPath === path.effectivePath
                          return (
                            <li key={savedPath ?? ''}
                              className={`flex items-center gap-0.5 rounded-md p-0.5 ${selected ? 'bg-accent-soft' : 'hover:bg-surface-card-hover'}`}>
                              <button type="button" aria-current={selected ? 'true' : undefined} disabled={busy}
                                onClick={() => selectPath(savedPath)}
                                className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-fg-primary disabled:opacity-50">
                                <span className="grid h-4 w-4 shrink-0 place-items-center text-accent">
                                  {selected && <Check className="h-4 w-4" aria-hidden="true" />}
                                </span>
                                <code title={displayPath} className={`min-w-0 flex-1 ${isDefault ? 'break-all' : 'truncate'}`}>{displayPath}</code>
                                {isDefault && <span className={`${badgeClass} bg-surface-subtle text-fg-secondary`}>{t('common.default')}</span>}
                              </button>
                              {savedPath !== null && (
                                <button type="button" disabled={busy} aria-label={t('localSsh.removePath', { path: savedPath })}
                                  title={t('localSsh.removePath', { path: savedPath })}
                                  className={`${quietButtonClass} w-8 hover:bg-status-danger-bg hover:text-status-danger-fg`}
                                  onClick={(event) => { event.stopPropagation(); void removePath(savedPath) }}>
                                  <X className="h-4 w-4" aria-hidden="true" />
                                </button>
                              )}
                            </li>
                          )
                        })}
                      </ul>
                      <div className="mt-1 border-t border-stroke-default pt-1">
                        <button type="button" disabled={busy} onClick={browseConfig}
                          className="flex min-h-9 w-full items-center gap-2 rounded-md px-2.5 text-left font-semibold text-accent hover:bg-accent-soft disabled:opacity-50">
                          <Plus className="h-4 w-4" aria-hidden="true" />{t('localSsh.addPath')}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
                <button type="button" className={`${buttonClass} h-10`} disabled={busy || !!form}
                  title={t('localSsh.refresh')} aria-label={t('localSsh.refresh')}
                  onClick={() => { setPathMenuOpen(false); void run(refreshEntries) }}>
                  <RefreshCw className="h-4 w-4 text-fg-secondary" aria-hidden="true" />
                  <span className="hidden sm:inline">{t('localSsh.refresh')}</span>
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto rounded-b-xl bg-surface-base px-4 py-4 sm:px-6">
              {!confirmation && errorNotice}
              {busy && <p role="status" className="text-fg-secondary">{t('common.processing')}</p>}
              {form ? (
                <form noValidate className="rounded-lg border border-stroke-default bg-surface-card shadow-fluent-card"
                  onSubmit={(event) => {
                    event.preventDefault()
                    const input = readForm(false)
                    if (input) void saveEntry(input)
                  }}>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stroke-default px-4 py-2.5">
                    <h3 title={form.originalHost} className="min-w-0 flex-1 truncate text-sm font-semibold text-fg-primary">
                      {form.originalHost ? t('localSsh.editTitle', { host: form.originalHost }) : t('localSsh.addTitle')}
                    </h3>
                    <button type="button" className={quietButtonClass} disabled={busy} onClick={() => {
                      setForm(null)
                      setError(null)
                    }}>
                      <ArrowLeft className="h-4 w-4" aria-hidden="true" />{t('localSsh.backToList')}
                    </button>
                  </div>
                  <div className="space-y-3 p-4">
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      {entryFields.map(([field, label, Icon]) => (
                        <div key={field} className="min-w-0 rounded-lg border border-stroke-default bg-surface-base p-3">
                          <label htmlFor={`local-ssh-field-${field}`}
                            className="mb-1.5 flex items-center gap-1.5 font-mono text-xs font-semibold text-fg-primary">
                            <Icon className="h-4 w-4 text-accent" aria-hidden="true" />{t(label)}
                            {field === 'host' && <span className="text-status-danger-fg" aria-hidden="true">*</span>}
                          </label>
                          <div className="flex gap-1.5">
                            <input id={`local-ssh-field-${field}`} autoFocus={field === 'host'} required={field === 'host'}
                              disabled={busy} value={form[field]} className={`${inputClass} font-mono`}
                              onChange={(event) => setForm({ ...form, [field]: event.target.value })} />
                            {field === 'identityFile' && (
                              <>
                                <button type="button" className={`${buttonClass} w-9 px-0`} disabled={busy}
                                  title={t('common.browse')} aria-label={t('serverModal.pickKeyTitle')} onClick={() => void browseIdentity()}>
                                  <FolderOpen className="h-4 w-4 text-fg-secondary" aria-hidden="true" />
                                </button>
                                <button type="button" className={`${buttonClass} w-9 px-0`} disabled={busy || !form.identityFile}
                                  title={t('common.clear')} aria-label={t('localSsh.clearIdentity')}
                                  onClick={() => setForm({ ...form, identityFile: '' })}>
                                  <X className="h-4 w-4 text-fg-secondary" aria-hidden="true" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5 text-xs font-medium text-fg-secondary">
                        <Terminal className="h-3.5 w-3.5 text-accent" aria-hidden="true" />{t('localSsh.commandPreview')}
                      </div>
                      <div className="rounded-lg border border-stroke-default bg-surface-console px-3 py-2.5">
                        <code className="block font-mono text-xs break-all text-fg-primary">{preview}</code>
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5 rounded-b-lg border-t border-stroke-default bg-surface-base px-4 py-3">
                    <button type="button" className={buttonClass} disabled={busy} onClick={() => {
                      const input = readForm(true)
                      if (input) {
                        const { host, hostName, user, identityFile } = input
                        setTerminal({ mode: 'adhoc_form', host, hostName, user, identityFile })
                      }
                    }} aria-describedby="local-ssh-test-hint">
                      <Terminal className="h-4 w-4 text-accent" aria-hidden="true" />{t('localSsh.testConnection')}
                    </button>
                    <span id="local-ssh-test-hint" className="text-xs text-fg-secondary">{t('localSsh.testHint')}</span>
                    <button type="submit" className={`${primaryClass} ml-auto`} disabled={busy}>{t('localSsh.saveEntry')}</button>
                  </div>
                </form>
              ) : (
                <>
                  {(entries.length > 0 || (path && error)) && (
                    <div className="flex flex-wrap items-center gap-2.5">
                      <div className="relative min-w-44 flex-1">
                        <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-fg-secondary" aria-hidden="true" />
                        <input type="search" className={`${inputClass} pl-9`} value={query} disabled={busy}
                          aria-label={t('localSsh.search')} placeholder={t('localSsh.search')}
                          onChange={(event) => setQuery(event.target.value)} />
                      </div>
                      <button type="button" className={primaryClass} disabled={busy || !path} onClick={() => editEntry()}>
                        <Plus className="h-4 w-4" aria-hidden="true" />{t('localSsh.add')}
                      </button>
                    </div>
                  )}
                  {!busy && !error && entries.length === 0 && (
                    <div className="flex min-h-60 flex-col items-center justify-center rounded-xl border border-dashed border-stroke-strong bg-surface-card px-5 py-8 text-center">
                      <div className="mb-3 grid h-12 w-12 place-items-center rounded-xl bg-accent-soft text-accent">
                        <Terminal className="h-6 w-6" aria-hidden="true" />
                      </div>
                      <h3 className="text-base font-semibold text-fg-primary">{t('localSsh.empty')}</h3>
                      <p className="mt-1 mb-4 max-w-sm text-fg-secondary">
                        {t(path?.exists ? 'localSsh.emptyHint' : 'localSsh.missingFile')}
                      </p>
                      <button type="button" className={primaryClass} onClick={() => editEntry()}>
                        <Plus className="h-4 w-4" aria-hidden="true" />{t('localSsh.add')}
                      </button>
                    </div>
                  )}
                  {!busy && entries.length > 0 && visibleEntries.length === 0 && (
                    <p role="status" className="rounded-lg border border-stroke-default bg-surface-card px-4 py-6 text-center text-fg-secondary">
                      {t('localSsh.noMatches')}
                    </p>
                  )}
                  <ul className="space-y-2">
                    {visibleEntries.map((entry) => (
                      <li key={entry.blockIndex}
                        className="space-y-2.5 rounded-lg border border-stroke-default bg-surface-card p-3 shadow-fluent-card hover:border-accent/50">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent">
                            <Terminal className="h-4 w-4" aria-hidden="true" />
                          </div>
                          <div className="flex min-w-24 flex-1 items-center gap-2">
                            <h3 title={entry.host} className="min-w-0 truncate font-mono text-base font-semibold text-fg-primary">{entry.host}</h3>
                            {duplicateHosts.has(entry.host) && (
                              <span className={`${badgeClass} bg-surface-subtle text-fg-secondary`}>
                                {t('localSsh.sourceLine', { line: entry.rawLineStart })}
                              </span>
                            )}
                          </div>
                          <div className="ml-auto flex shrink-0 items-center gap-1">
                            <button type="button" disabled={busy}
                              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-accent/25 bg-accent-soft px-2.5 font-semibold text-accent hover:bg-accent hover:text-accent-fg disabled:opacity-50"
                              onClick={() => {
                                setPathMenuOpen(false)
                                setError(null)
                                setTerminal({ mode: 'saved_host', host: entry.host })
                              }}>
                              <Terminal className="h-3.5 w-3.5" aria-hidden="true" />{t('localSsh.connect')}
                            </button>
                            <button type="button" className={quietButtonClass} disabled={busy} onClick={() => editEntry(entry)}>
                              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />{t('common.edit')}
                            </button>
                            <button type="button" className={`${quietButtonClass} hover:bg-status-danger-bg hover:text-status-danger-fg`}
                              disabled={busy} onClick={() => {
                                setPathMenuOpen(false)
                                setError(null)
                                setConfirmation({ kind: 'delete', entry, path: path?.effectivePath ?? '' })
                              }}>
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />{t('common.delete')}
                            </button>
                          </div>
                        </div>
                        <dl className="grid grid-cols-2 gap-1.5 text-xs md:grid-cols-[1.4fr_1fr_auto_2fr]">
                          {entryDetails.map(([field, label, Icon]) => {
                            const value = entry[field]?.toString()
                            return (
                              <div key={field} className="flex min-w-0 items-center gap-1.5 rounded-md bg-surface-subtle px-2 py-1.5">
                                <dt className="flex shrink-0 items-center gap-1 font-medium text-fg-secondary">
                                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />{t(label)}
                                </dt>
                                <dd title={value} className={`min-w-0 truncate font-mono ${value ? 'text-fg-primary' : 'text-fg-secondary'}`}>
                                  {value ?? t('localSsh.unspecified')}
                                </dd>
                              </div>
                            )
                          })}
                        </dl>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          </section>
        </div>,
        document.body
      )}
      {confirmation && (
        <ConfirmDialog open busy={busy}
          title={t(confirmation.kind === 'delete' ? 'localSsh.deleteTitle' : 'sshSync.overwriteTitle')}
          confirmLabel={t(confirmation.kind === 'delete' ? 'common.delete' : 'sshSync.overwrite')}
          variant={confirmation.kind === 'delete' ? 'danger' : 'warning'}
          onConfirm={() => void confirmAction(confirmation)} onCancel={cancelConfirmation}>
          <p className="break-words">
            {confirmation.kind === 'delete'
              ? t('localSsh.deleteBody', { host: confirmation.entry.host, path: confirmation.path })
              : t('sshSync.overwriteBody', { host: confirmation.input.host, path: confirmation.path })}
          </p>
          {errorNotice}
        </ConfirmDialog>
      )}
      {terminal && (
        <LocalSshTerminalModal input={terminal} effectivePath={path?.effectivePath ?? ''}
          fontSize={fontSize} onClose={() => setTerminal(null)} onNotify={onNotify} />
      )}
    </>
  )
}
