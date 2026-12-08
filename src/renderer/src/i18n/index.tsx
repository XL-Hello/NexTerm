import { createContext, useCallback, useContext, useEffect, useMemo } from 'react'
import type { AppLanguage } from '@shared/types'
import { en, type TranslationKey } from './en'
import { zhCN } from './zh-CN'

export type { TranslationKey }

const DICTS: Record<AppLanguage, Record<TranslationKey, string>> = {
  en,
  'zh-CN': zhCN
}

export function translate(
  language: AppLanguage,
  key: TranslationKey,
  params?: Record<string, string | number>
): string {
  const dict = DICTS[language] ?? en
  let text = dict[key] ?? en[key] ?? key
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), () => String(v))
    }
  }
  return text
}

interface I18nContextValue {
  language: AppLanguage
  setLanguage: (language: AppLanguage) => Promise<void>
  t: (key: TranslationKey, params?: Record<string, string | number>) => string
}

const I18nContext = createContext<I18nContextValue>({
  language: 'en',
  setLanguage: async () => {},
  t: (key, params) => translate('en', key, params)
})

export function I18nProvider({
  language,
  setLanguage,
  children
}: {
  language: AppLanguage
  setLanguage: (language: AppLanguage) => Promise<void>
  children: React.ReactNode
}): React.JSX.Element {
  useEffect(() => {
    document.documentElement.lang = language
  }, [language])

  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) =>
      translate(language, key, params),
    [language]
  )

  const value = useMemo<I18nContextValue>(
    () => ({ language, setLanguage, t }),
    [language, setLanguage, t]
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}

export { en, zhCN }
