import { useEffect, useRef } from 'react'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { cleanTerminalSelectionForCopy, normalizeClipboardForPaste } from '@shared/quickCommandUtils'
import { useI18n } from '../i18n'

export const WORKBENCH_TERMINAL_BG = '#1B1E24'

// Preserve the workbench's existing ANSI palette in both app themes.
const workbenchTheme: ITheme = {
  background: WORKBENCH_TERMINAL_BG,
  foreground: '#E6EAF0',
  cursor: '#60CDFF',
  cursorAccent: WORKBENCH_TERMINAL_BG,
  selectionBackground: 'rgba(96, 205, 255, 0.28)',
  black: WORKBENCH_TERMINAL_BG,
  red: '#F87171',
  green: '#4ADE80',
  yellow: '#FACC15',
  blue: '#60A5FA',
  magenta: '#C084FC',
  cyan: '#22D3EE',
  white: '#E6EAF0',
  brightBlack: '#64748B',
  brightRed: '#FCA5A5',
  brightGreen: '#86EFAC',
  brightYellow: '#FDE047',
  brightBlue: '#93C5FD',
  brightMagenta: '#D8B4FE',
  brightCyan: '#67E8F9',
  brightWhite: '#F8FAFC'
}

function readFluentTheme(element: HTMLElement): ITheme {
  const styles = getComputedStyle(element)
  const token = (name: string) => styles.getPropertyValue(name).trim()
  const background = token('--surface-console')
  return {
    background,
    foreground: token('--fg-primary'),
    cursor: token('--accent-primary'),
    cursorAccent: background,
    selectionBackground: token('--accent-soft'),
    red: token('--status-danger-fg'),
    green: token('--status-success-fg'),
    yellow: token('--status-warning-fg'),
    blue: token('--accent-primary')
  }
}

export interface XtermCanvasActions {
  clear: () => void
  clearSelection: () => void
  selectAll: () => void
  focus: () => void
}

interface XtermCanvasProps {
  fontSize: number
  theme?: 'workbench' | 'fluent'
  visible?: boolean
  autoFocus?: boolean
  dimmed?: boolean
  clearOnCtrlL?: boolean
  onData: (data: string) => void
  onResize: (cols: number, rows: number) => void
  /** Subscribe and synchronously replay any output buffered before attachment. */
  subscribeOutput: (write: (data: string) => void) => () => void
  registerActions?: (actions: XtermCanvasActions) => () => void
  onAdjustFontSize?: (delta: number) => void
  onResetFontSize?: () => void
  onContextMenu?: (x: number, y: number, selectedText: string) => void
  onNotify?: (message: string, variant: 'success' | 'warning') => void
}

export function XtermCanvas({
  fontSize,
  theme = 'fluent',
  visible = true,
  autoFocus = false,
  dimmed = false,
  clearOnCtrlL = false,
  onData,
  onResize,
  subscribeOutput,
  registerActions,
  onAdjustFontSize,
  onResetFontSize,
  onContextMenu,
  onNotify
}: XtermCanvasProps): React.JSX.Element {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitRef = useRef<(() => boolean) | null>(null)
  const current = useRef({ fontSize, onData, onResize, onAdjustFontSize, onResetFontSize, clearOnCtrlL, onNotify, t })
  current.current = { fontSize, onData, onResize, onAdjustFontSize, onResetFontSize, clearOnCtrlL, onNotify, t }

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const fluent = theme === 'fluent'
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"Cascadia Code", "Cascadia Mono", "JetBrains Mono", Consolas, monospace',
      fontSize: current.current.fontSize,
      lineHeight: 1.28,
      scrollback: 5000,
      minimumContrastRatio: fluent ? 4.5 : 1,
      theme: fluent ? readFluentTheme(el) : workbenchTheme
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el)
    terminalRef.current = term

    const fitAndResize = () => {
      if (!el.offsetWidth || !el.offsetHeight) return false
      try {
        fit.fit()
        current.current.onResize(term.cols, term.rows)
        return true
      } catch {
        return false
      }
    }
    fitRef.current = fitAndResize

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown' || !event.ctrlKey || event.altKey) return true
      const settings = current.current
      const key = event.key.toLowerCase()
      if (!event.shiftKey && key === '0' && settings.onResetFontSize) {
        event.preventDefault()
        settings.onResetFontSize()
        return false
      }
      if (!event.shiftKey && key === 'l' && settings.clearOnCtrlL) {
        event.preventDefault()
        term.clear()
        return false
      }
      const notify = (key: 'terminal.copiedSelection' | 'terminal.clipboardEmpty', variant: 'success' | 'warning') =>
        current.current.onNotify?.(current.current.t(key), variant)
      if (event.shiftKey && key === 'c' && term.hasSelection()) {
        event.preventDefault()
        const cleaned = cleanTerminalSelectionForCopy(term.getSelection())
        void navigator.clipboard.writeText(cleaned).then(() => {
          if (terminalRef.current !== term) return
          term.clearSelection()
          notify('terminal.copiedSelection', 'success')
        }).catch(() => notify('terminal.clipboardEmpty', 'warning'))
        return false
      }
      if (event.shiftKey && key === 'v') {
        event.preventDefault()
        void navigator.clipboard.readText().then((text) => {
          const normalized = normalizeClipboardForPaste(text)
          if (normalized && terminalRef.current === term) current.current.onData(normalized)
        }).catch(() => notify('terminal.clipboardEmpty', 'warning'))
        return false
      }
      return true
    })

    const input = term.onData((data) => current.current.onData(data))
    const unsubscribe = subscribeOutput((data) => term.write(data))
    const unregister = registerActions?.({
      clear: () => term.clear(),
      clearSelection: () => term.clearSelection(),
      selectAll: () => term.selectAll(),
      focus: () => term.focus()
    })
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || !current.current.onAdjustFontSize) return
      event.preventDefault()
      current.current.onAdjustFontSize(event.deltaY < 0 ? 1 : -1)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    const resizeObserver = new ResizeObserver(fitAndResize)
    resizeObserver.observe(el)
    const initialFit = requestAnimationFrame(fitAndResize)

    const updateTheme = () => { term.options.theme = readFluentTheme(el) }
    const themeObserver = fluent ? new MutationObserver(updateTheme) : undefined
    themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const colorScheme = fluent ? window.matchMedia('(prefers-color-scheme: dark)') : undefined
    colorScheme?.addEventListener('change', updateTheme)

    return () => {
      cancelAnimationFrame(initialFit)
      resizeObserver.disconnect()
      themeObserver?.disconnect()
      colorScheme?.removeEventListener('change', updateTheme)
      el.removeEventListener('wheel', onWheel)
      unsubscribe()
      unregister?.()
      input.dispose()
      term.dispose()
      terminalRef.current = null
      fitRef.current = null
    }
  }, [theme, subscribeOutput, registerActions])

  useEffect(() => {
    const term = terminalRef.current
    if (term) term.options.fontSize = fontSize
    if (!visible) return
    const frame = requestAnimationFrame(() => fitRef.current?.())
    return () => cancelAnimationFrame(frame)
  }, [fontSize, visible])

  useEffect(() => {
    if (!visible) return
    const frame = requestAnimationFrame(() => {
      if (fitRef.current?.() && autoFocus && !dimmed) terminalRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [visible, autoFocus, dimmed, theme, subscribeOutput, registerActions])

  return (
    <div
      ref={containerRef}
      onContextMenu={onContextMenu && ((event) => {
        event.preventDefault()
        event.stopPropagation()
        onContextMenu(event.clientX, event.clientY, terminalRef.current?.getSelection() ?? '')
      })}
      className={`xterm-container h-full w-full transition-opacity ${visible ? 'block' : 'hidden'} ${dimmed ? 'opacity-60' : 'opacity-100'}`}
      style={{ backgroundColor: theme === 'workbench' ? WORKBENCH_TERMINAL_BG : 'var(--surface-console)' }}
    />
  )
}
