import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { TerminalSquare, X } from 'lucide-react'
import type {
  LocalSshExitedEvent,
  LocalSshSessionInfo,
  LocalSshSessionStartInput
} from '@shared/types'
import { useI18n, type TranslationKey } from '../i18n'
import { XtermCanvas } from './XtermCanvas'
import { startLocalSshWithEvents } from './localSshSession'
import { sshErrorMessage } from './sshConfigForm'

interface LocalSshTerminalModalProps {
  input: LocalSshSessionStartInput
  effectivePath: string
  fontSize: number
  onClose: () => void
  onNotify: (message: string, variant: 'success' | 'warning') => void
}

export function LocalSshTerminalModal({
  input,
  effectivePath,
  fontSize,
  onClose,
  onNotify
}: LocalSshTerminalModalProps): React.JSX.Element {
  const { t } = useI18n()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const sessionRef = useRef<LocalSshSessionInfo | undefined>(undefined)
  const startupRef = useRef<Promise<LocalSshSessionInfo | undefined> | null>(null)
  const exitedRef = useRef(false)
  const closingRef = useRef(false)
  const inputQueue = useRef({ pending: [] as string[], writing: false })
  const outputRef = useRef<((data: string) => void) | null>(null)
  const pendingOutput = useRef<string[]>([])
  const dimensions = useRef<{ cols: number; rows: number } | null>(null)
  const [session, setSession] = useState<LocalSshSessionInfo>()
  const [exit, setExit] = useState<LocalSshExitedEvent>()
  const [closing, setClosing] = useState(false)
  const [error, setError] = useState<{ key: TranslationKey; detail: string } | null>(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  const subscribeOutput = useCallback((write: (data: string) => void) => {
    outputRef.current = write
    for (const data of pendingOutput.current.splice(0)) write(data)
    return () => { outputRef.current = null }
  }, [])

  const resize = (cols: number, rows: number) => {
    if (dimensions.current?.cols === cols && dimensions.current.rows === rows) return
    dimensions.current = { cols, rows }
    const active = sessionRef.current
    if (active && !exitedRef.current) {
      void window.api.resizeLocalSsh(active.sessionId, cols, rows).catch((err) => {
        if (!exitedRef.current) setError({ key: 'localSsh.terminalError', detail: sshErrorMessage(err) })
      })
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    let initialSize: typeof dimensions.current = null
    startupRef.current = startLocalSshWithEvents(
      window.api,
      () => {
        initialSize = dimensions.current
        return { ...input, ...initialSize }
      },
      (data) => {
        if (outputRef.current) outputRef.current(data)
        else pendingOutput.current.push(data)
      },
      (event) => {
        exitedRef.current = true
        setExit(event)
        if (event.error) setError({ key: 'localSsh.terminalError', detail: event.error })
      },
      controller.signal
    ).then(async (started) => {
      if (!started) return
      if (controller.signal.aborted) {
        await window.api.closeLocalSshSession(started.sessionId)
        return
      }
      sessionRef.current = started
      setSession(started)
      const latestSize = dimensions.current
      if (!exitedRef.current && latestSize && latestSize !== initialSize) {
        void window.api.resizeLocalSsh(started.sessionId, latestSize.cols, latestSize.rows).catch((err) => {
          if (!controller.signal.aborted && !exitedRef.current) {
            setError({ key: 'localSsh.terminalError', detail: sshErrorMessage(err) })
          }
        })
      }
      return started
    }).catch((err) => {
      if (!controller.signal.aborted) {
        setError({ key: 'localSsh.startFailed', detail: sshErrorMessage(err) })
      } else {
        console.error('Could not clean up cancelled local SSH startup', err)
      }
      return undefined
    })
    return () => {
      controller.abort()
      inputQueue.current = { pending: [], writing: false }
      const active = sessionRef.current
      sessionRef.current = undefined
      if (active) {
        void window.api.closeLocalSshSession(active.sessionId).catch((err) => {
          console.error('Could not clean up local SSH terminal', err)
        })
      }
    }
  }, [input])

  const write = async (data: string) => {
    const active = sessionRef.current
    if (!active || exitedRef.current || closingRef.current) return
    const queue = inputQueue.current
    if (queue.pending.length >= 32) {
      setError({ key: 'localSsh.inputQueueFull', detail: '' })
      return
    }
    queue.pending.push(data)
    if (queue.writing) return
    queue.writing = true
    try {
      // Tauri schedules async commands independently. Send keystrokes and pastes in order.
      while (queue.pending.length && sessionRef.current === active && !exitedRef.current && !closingRef.current) {
        await window.api.writeLocalSsh(active.sessionId, queue.pending.shift()!)
      }
    } catch (err) {
      if (sessionRef.current === active && !exitedRef.current && !closingRef.current) {
        setError({ key: 'localSsh.terminalError', detail: sshErrorMessage(err) })
      }
    } finally {
      queue.pending.length = 0
      queue.writing = false
    }
  }

  const close = async () => {
    if (closingRef.current) return
    closingRef.current = true
    setClosing(true)
    try {
      const active = await startupRef.current
      if (active) await window.api.closeLocalSshSession(active.sessionId)
      sessionRef.current = undefined
      onClose()
    } catch (err) {
      setError({ key: 'localSsh.closeFailed', detail: sshErrorMessage(err) })
      closingRef.current = false
      setClosing(false)
    }
  }

  const preview = input.mode === 'saved_host'
    ? `ssh -F "${effectivePath}" ${input.host}`
    : `ssh -F none -o StrictHostKeyChecking=ask ${input.identityFile ? `-i "${input.identityFile}" ` : ''}${input.user ? `${input.user}@` : ''}${input.hostName}`
  const command = session?.commandDisplay ?? preview
  let status = t('localSsh.starting')
  if (exit) {
    status = exit.exitCode === undefined ? t('localSsh.exited') : t('localSsh.exitedCode', { code: exit.exitCode })
  } else if (session) {
    status = t('localSsh.running')
  } else if (error?.key === 'localSsh.startFailed') {
    status = t('localSsh.startFailedStatus')
  }

  return createPortal(
    <dialog ref={dialogRef} aria-labelledby="local-ssh-terminal-title" aria-modal="true"
      onCancel={(event) => event.preventDefault()}
      className="fixed inset-0 z-[60] m-auto h-[min(680px,calc(100vh-32px))] w-[min(980px,calc(100vw-32px))] max-w-none max-h-none overflow-hidden rounded-lg border border-stroke-default bg-surface-card text-fg-primary shadow-fluent-dialog backdrop:bg-[var(--surface-overlay)]">
      <div className="flex h-full flex-col">
        <header className="flex shrink-0 items-center gap-3 border-b border-stroke-default px-4 py-3">
          <TerminalSquare className="h-5 w-5 shrink-0 text-accent" />
          <div className="min-w-0 flex-1">
            <h2 id="local-ssh-terminal-title" className="font-semibold">{t('localSsh.terminalTitle')}</h2>
            <code className="block truncate font-mono text-[12px] text-fg-secondary" title={command}>{command}</code>
          </div>
          <span role="status" className={`shrink-0 rounded-md border px-2 py-1 text-[12px] ${session && !exit ? 'border-status-success-border bg-status-success-bg text-status-success-fg' : 'border-stroke-default bg-surface-subtle text-fg-secondary'}`}>
            {status}
          </span>
          <button type="button" onClick={() => void close()} disabled={closing}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-accent px-3 font-medium text-accent-fg hover:bg-accent-hover disabled:opacity-50">
            <X className="h-4 w-4" />
            {t(closing ? 'common.processing' : 'localSsh.closeTerminal')}
          </button>
        </header>
        {error && (
          <p role="alert" className="shrink-0 border-b border-status-danger-border bg-status-danger-bg px-4 py-2 text-status-danger-fg">
            {t(error.key, { error: error.detail })}
          </p>
        )}
        <div className="min-h-0 flex-1 overflow-hidden bg-surface-console">
          <XtermCanvas fontSize={fontSize} autoFocus onData={(data) => void write(data)} onResize={resize}
            subscribeOutput={subscribeOutput} onNotify={onNotify} />
        </div>
        <footer className="shrink-0 border-t border-stroke-default bg-surface-base px-4 py-2 text-[12px] text-fg-secondary">
          {t('localSsh.terminalHint')}
        </footer>
      </div>
    </dialog>,
    document.body
  )
}
