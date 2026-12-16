import { reactive, ref, watch } from 'vue'
import type { LayoutId, QuizMode, Settings, ThemeId } from '../types'
import { readJSON, removeKey, writeJSON } from '../lib/storage'
import { supabase } from '../lib/supabase'
import { auth } from './auth'

const KEY = 'qz.settings.v1'
const UPDATED_KEY = 'qz.settings.updated.v1'
const DEFAULT_SETTINGS: Settings = {
  theme: 'auto',
  mode: 'practice',
  shuffle: true,
  shuffleOptions: false,
  skipCorrect: true,
  focusGuard: true,
  testCount: 20,
  layout: 'default',
}

function settingsKeyFor(userId: string | null): string {
  return userId ? `${KEY}.${userId}` : KEY
}

function updatedKeyFor(userId: string | null): string {
  return userId ? `${UPDATED_KEY}.${userId}` : UPDATED_KEY
}

export const settings = reactive<Settings>({ ...DEFAULT_SETTINGS })

let ownerId: string | null = null
let localUpdatedAt = readJSON<number>(UPDATED_KEY, 0)
let applyingRemote = false
let syncing = false
let pendingSync = false
let pushTimeout: ReturnType<typeof setTimeout> | null = null
let retryTimeout: ReturnType<typeof setTimeout> | null = null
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
  writeJSON(settingsKeyFor(ownerId), settingsPayload())
  writeJSON(updatedKeyFor(ownerId), localUpdatedAt)
}

function resetSettings(): void {
  Object.assign(settings, DEFAULT_SETTINGS)
}

function loadBucket(userId: string | null): { saved: Partial<Settings> | null; updatedAt: number } {
  const raw = readJSON<Partial<Settings> | null>(settingsKeyFor(userId), null)
  const saved = raw && typeof raw === 'object' ? raw : null
  const updatedAt = readJSON<number>(updatedKeyFor(userId), 0)
  return { saved, updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0 }
}

/** 登录时把访客设置并入账号，退出时切回访客设置，避免账号间串设置 */
function switchAccount(nextId: string | null): void {
  if (nextId === ownerId) return
  if (pushTimeout) {
    clearTimeout(pushTimeout)
    pushTimeout = null
  }
  if (retryTimeout) {
    clearTimeout(retryTimeout)
    retryTimeout = null
  }
  pendingSync = false
  const previousOwner = ownerId
  const guestRaw = readJSON<Partial<Settings> | null>(KEY, null)
  let saved: Partial<Settings> | null = null
  let updatedAt = 0
  let migrateGuest = false

  if (nextId && previousOwner === null && guestRaw !== null) {
    const bucket = loadBucket(nextId)
    if (localUpdatedAt >= bucket.updatedAt) {
      saved = settingsPayload()
      updatedAt = localUpdatedAt
    } else {
      saved = bucket.saved
      updatedAt = bucket.updatedAt
    }
    migrateGuest = true
  } else {
    const bucket = loadBucket(nextId)
    saved = bucket.saved
    updatedAt = bucket.updatedAt
  }

  applyingRemote = true
  resetSettings()
  if (saved) applyStoredSettings(saved)
  localUpdatedAt = updatedAt
  ownerId = nextId
  if (nextId && migrateGuest) {
    persistLocal()
    removeKey(KEY)
    removeKey(UPDATED_KEY)
  }
  applyingRemote = false
  applyTheme()
  applyLayout()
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

function scheduleSettingsRetry(): void {
  if (!supabase || !auth.user || retryTimeout) return
  retryTimeout = setTimeout(() => {
    retryTimeout = null
    void syncSettings()
  }, 15_000)
}

async function pushSettings(): Promise<boolean> {
  if (!supabase || !auth.user || applyingRemote) return true
  const uid = auth.user.id
  if (ownerId !== uid) return false
  if (!localUpdatedAt) {
    localUpdatedAt = Date.now()
    writeJSON(updatedKeyFor(ownerId), localUpdatedAt)
  }
  const payload = settingsPayload()
  const updatedAt = localUpdatedAt
  const { error } = await supabase.from('user_settings').upsert(
    {
      user_id: uid,
      settings: payload,
      updated_at: new Date(updatedAt).toISOString(),
    },
    { onConflict: 'user_id' },
  )
  return !error
}

async function syncSettings(): Promise<void> {
  if (!supabase || !auth.user || applyingRemote) return
  if (syncing) {
    pendingSync = true
    return
  }
  const uid = auth.user.id
  syncing = true
  let failed = false
  try {
    const { data, error } = await supabase
      .from('user_settings')
      .select('settings,updated_at')
      .eq('user_id', uid)
      .maybeSingle()
    if (error) {
      failed = true
      return
    }
    // 请求期间切换账号或退出登录时丢弃本次结果
    if (!auth.user || auth.user.id !== uid || ownerId !== uid) return

    if (!data) {
      if (!(await pushSettings())) failed = true
      return
    }

    const remote = data as { settings?: Partial<Settings>; updated_at?: string }
    const remoteAt = Date.parse(remote.updated_at ?? '') || 0
    if (remoteAt > localUpdatedAt) {
      applyingRemote = true
      try {
        resetSettings()
        applyStoredSettings(remote.settings ?? {})
        localUpdatedAt = remoteAt
        persistLocal()
      } finally {
        applyingRemote = false
      }
      applyTheme()
      applyLayout()
    } else if (localUpdatedAt > remoteAt) {
      if (!(await pushSettings())) failed = true
    }
    if (!failed && retryTimeout) {
      clearTimeout(retryTimeout)
      retryTimeout = null
    }
  } catch {
    failed = true
    /* 网络异常时继续使用本地设置 */
  } finally {
    syncing = false
    if (pendingSync) {
      pendingSync = false
      if (supabase && auth.user) void syncSettings()
    } else if (failed) {
      scheduleSettingsRetry()
    }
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
    () => auth.user?.id ?? null,
    (id) => switchAccount(id),
    { immediate: true, flush: 'sync' },
  )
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
