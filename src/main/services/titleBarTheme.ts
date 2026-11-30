import type { ThemeMode } from '@shared/types'

export interface TitleBarOverlayOptions {
  color: string
  symbolColor: string
  height: number
}

export const TITLE_BAR_HEIGHT = 38

/**
 * Computes Windows `titleBarOverlay` colors matching `main.css` Fluent tokens
 * (`--surface-base` and `--fg-primary`) for light, dark, and system themes.
 */
export function resolveTitleBarOverlayOptions(
  theme: ThemeMode,
  systemIsDark: boolean
): TitleBarOverlayOptions {
  const isDark = theme === 'dark' || (theme === 'system' && systemIsDark)
  return isDark
    ? {
        color: '#202020',
        symbolColor: '#f3f3f3',
        height: TITLE_BAR_HEIGHT
      }
    : {
        color: '#f3f3f3',
        symbolColor: '#1a1a1a',
        height: TITLE_BAR_HEIGHT
      }
}
