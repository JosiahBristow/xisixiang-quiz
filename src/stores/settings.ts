import { reactive, ref, watch } from 'vue'
import type { LayoutId, QuizMode, Settings, ThemeId } from '../types'
import { readJSON, writeJSON } from '../lib/storage'
import { supabase } from '../lib/supabase'
import { auth } from './auth'

const KEY = 'qz.settings.v1'
const UPDATED_KEY = 'qz.settings.updated.v1'

export const settings = reactive<Settings>({
  theme: 'auto',
  mode: 'practice',
  shuffle: true,
  shuffleOptions: false,
  skipCorrect: true,
  focusGuard: true,
  testCount: 20,
  layout: 'default',
})

let localUpdatedAt = readJSON<number>(UPDATED_KEY, 0)
let applyingRemote = false
let syncing = false
let pushTimeout: ReturnType<typeof setTimeout> | null = null
let started = false

const media = typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null

export const systemDark = ref(media?.matches ?? false)

export function resolvedTheme(): Exclude<ThemeId, 'auto'> {
  if (settings.theme !== 'auto') return settings.theme
  return systemDark.value ? 'night' : 'paper'
}

export function isDarkTheme(): boolean {
  if (settings.layout === 'douyin') return true
  if (settings.layout === 'bilibili') return false
  return ['night', 'ink', 'nocturne'].includes(resolvedTheme())
}

function applyTheme(): void {
  document.documentElement.dataset.theme = resolvedTheme()
}

function applyLayout(): void {
  if (settings.layout === 'default') {
    document.documentElement.removeAttribute('data-layout')
  } else {
    document.documentElement.dataset.layout = settings.layout
  }
}

function settingsPayload(): Settings {
  return {
    theme: settings.theme,
    mode: settings.mode,
    shuffle: settings.shuffle,
    shuffleOptions: settings.shuffleOptions,
    skipCorrect: settings.skipCorrect,
    focusGuard: settings.focusGuard,
    testCount: settings.testCount,
    layout: settings.layout,
  }
}

function persistLocal(): void {
  writeJSON(KEY, settingsPayload())
  writeJSON(UPDATED_KEY, localUpdatedAt)
}

function applyStoredSettings(saved: Partial<Settings>): void {
  if (saved.theme) settings.theme = saved.theme
  if (saved.mode) settings.mode = saved.mode
  if (typeof saved.shuffle === 'boolean') settings.shuffle = saved.shuffle
  if (typeof saved.shuffleOptions === 'boolean') settings.shuffleOptions = saved.shuffleOptions
  if (typeof saved.skipCorrect === 'boolean') settings.skipCorrect = saved.skipCorrect
  if (typeof saved.focusGuard === 'boolean') settings.focusGuard = saved.focusGuard
  if (typeof saved.testCount === 'number') settings.testCount = saved.testCount
  if (saved.layout && ['default', 'bilibili', 'douyin'].includes(saved.layout)) {
    settings.layout = saved.layout
  }
}

function scheduleSettingsPush(delay = 1200): void {
  if (!supabase || !auth.user) return
  if (pushTimeout) clearTimeout(pushTimeout)
  pushTimeout = setTimeout(() => {
    pushTimeout = null
    void pushSettings()
  }, delay)
}

async function pushSettings(): Promise<void> {
  if (!supabase || !auth.user || applyingRemote) return
  if (!localUpdatedAt) {
    localUpdatedAt = Date.now()
    writeJSON(UPDATED_KEY, localUpdatedAt)
  }
  await supabase.from('user_settings').upsert(
    {
      user_id: auth.user.id,
      settings: settingsPayload(),
      updated_at: new Date(localUpdatedAt).toISOString(),
    },
    { onConflict: 'user_id' },
  )
}

async function syncSettings(): Promise<void> {
  if (!supabase || !auth.user || syncing || applyingRemote) return
  syncing = true
  try {
    const { data, error } = await supabase
      .from('user_settings')
      .select('settings,updated_at')
      .eq('user_id', auth.user.id)
      .maybeSingle()
    if (error) return

    if (!data) {
      await pushSettings()
      return
    }

    const remote = data as { settings?: Partial<Settings>; updated_at?: string }
    const remoteAt = Date.parse(remote.updated_at ?? '') || 0
    if (remoteAt > localUpdatedAt) {
      applyingRemote = true
      applyStoredSettings(remote.settings ?? {})
      localUpdatedAt = remoteAt
      persistLocal()
      applyTheme()
      applyLayout()
      applyingRemote = false
    } else if (localUpdatedAt > remoteAt) {
      await pushSettings()
    }
  } catch {
    /* 网络异常时继续使用本地设置 */
  } finally {
    syncing = false
  }
}

export function startSettingsSync(): void {
  if (started) return
  started = true
  watch(
    () => auth.user?.id,
    (id) => {
      if (id) void syncSettings()
    },
    { immediate: true },
  )
  window.addEventListener('online', () => {
    if (auth.user) void syncSettings()
  })
  window.addEventListener('focus', () => {
    if (auth.user) void syncSettings()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && auth.user) void syncSettings()
    else if (document.visibilityState === 'hidden') void pushSettings()
  })
  setInterval(() => {
    if (auth.user && document.visibilityState === 'visible') void syncSettings()
  }, 60000)
}

let inited = false

export function initSettings(): void {
  if (inited) return
  inited = true
  const saved = readJSON<Partial<Settings>>(KEY, {})
  applyStoredSettings(saved)

  applyTheme()
  applyLayout()
  media?.addEventListener('change', (e) => {
    systemDark.value = e.matches
    applyTheme()
  })
  watch(
    settings,
    () => {
      applyTheme()
      applyLayout()
      if (applyingRemote) return
      localUpdatedAt = Date.now()
      persistLocal()
      scheduleSettingsPush()
    },
    { deep: true, flush: 'sync' },
  )
}

export function setTheme(theme: ThemeId): void {
  settings.theme = theme
  if (settings.layout !== 'default') settings.layout = 'default'
}

export function setLayout(layout: LayoutId): void {
  settings.layout = layout
}

export function setMode(mode: QuizMode): void {
  settings.mode = mode
}
