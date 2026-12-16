import { computed, reactive, watch } from 'vue'
import { supabase } from '../lib/supabase'
import { readJSON, removeKey, writeJSON } from '../lib/storage'
import { auth } from './auth'

interface FavoriteEntry {
  id: string
  at: string
  updatedAt: string
  deleted: boolean
}

const KEY = 'qz.favorites.v2'
const LEGACY_KEY = 'qz.favorites.v1'

function accountKey(userId: string): string {
  return `${KEY}.${userId}`
}

function normalize(items: unknown): FavoriteEntry[] {
  if (!Array.isArray(items)) return []
  const now = new Date().toISOString()
  return items
    .filter((item): item is Partial<FavoriteEntry> => Boolean(item && typeof item.id === 'string'))
    .map((item) => ({
      id: item.id as string,
      at: item.at || item.updatedAt || now,
      updatedAt: item.updatedAt || item.at || now,
      deleted: Boolean(item.deleted),
    }))
}

function loadBucket(key: string): FavoriteEntry[] {
  const raw = readJSON<unknown>(key, null)
  return raw === null ? [] : normalize(raw)
}

function loadEntries(): FavoriteEntry[] {
  const raw = readJSON<unknown>(KEY, null)
  if (raw !== null) return normalize(raw)
  const legacy = readJSON<unknown>(LEGACY_KEY, [])
  const migrated = normalize(legacy)
  if (migrated.length) writeJSON(KEY, migrated)
  if (migrated.length) removeKey(LEGACY_KEY)
  return migrated
}

let ownerId: string | null = null
const state = reactive<FavoriteEntry[]>(loadEntries())

function persist(): void {
  writeJSON(ownerId ? accountKey(ownerId) : KEY, state)
}

/** 登录时把访客收藏并入账号，退出时切回访客收藏，避免账号间串数据 */
function switchAccount(nextId: string | null): void {
  if (nextId === ownerId) return
  const previousOwner = ownerId
  let next = nextId ? loadBucket(accountKey(nextId)) : loadBucket(KEY)

  if (nextId && previousOwner === null && state.length) {
    const map = new Map(next.map((item) => [item.id, item]))
    for (const guest of state) {
      const current = map.get(guest.id)
      if (!current || Date.parse(guest.updatedAt) > Date.parse(current.updatedAt)) {
        map.set(guest.id, { ...guest })
      }
    }
    next = [...map.values()]
    writeJSON(accountKey(nextId), next)
    removeKey(KEY)
  }

  state.splice(0, state.length, ...next)
  ownerId = nextId
}

watch(
  () => auth.user?.id ?? null,
  (id) => switchAccount(id),
  { immediate: true, flush: 'sync' },
)

/** 按收藏时间倒序，已删除的墓碑不展示 */
export const favorites = computed(() =>
  state
    .filter((item) => !item.deleted)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
)

export const favoriteIds = computed(() => new Set(favorites.value.map((f) => f.id)))

export const favoriteCount = computed(() => favorites.value.length)

export function isFavorite(questionId: string): boolean {
  return favoriteIds.value.has(questionId)
}

function upsertLocal(questionId: string, deleted: boolean): FavoriteEntry {
  const now = new Date().toISOString()
  const index = state.findIndex((f) => f.id === questionId)
  const entry: FavoriteEntry = {
    id: questionId,
    at: deleted && index >= 0 ? state[index].at : now,
    updatedAt: now,
    deleted,
  }
  if (index >= 0) state[index] = entry
  else state.push(entry)
  persist()
  scheduleFavoritesSync()
  return entry
}

export function toggleFavorite(questionId: string): boolean {
  const current = state.find((f) => f.id === questionId)
  const next = !current || current.deleted
  upsertLocal(questionId, !next)
  return next
}

export function clearFavorites(): void {
  const now = new Date().toISOString()
  let changed = false
  for (const item of state) {
    if (!item.deleted) {
      item.deleted = true
      item.updatedAt = now
      changed = true
    }
  }
  if (!changed) return
  persist()
  scheduleFavoritesSync()
}

let syncing = false
let pendingSync = false
let syncTimeout: ReturnType<typeof setTimeout> | null = null
let retryTimeout: ReturnType<typeof setTimeout> | null = null
let started = false

function scheduleFavoritesSync(delay = 700): void {
  if (!supabase || !auth.user) return
  if (syncTimeout) clearTimeout(syncTimeout)
  syncTimeout = setTimeout(() => {
    syncTimeout = null
    void syncFavorites()
  }, delay)
}

function scheduleFavoritesRetry(): void {
  if (!supabase || !auth.user || retryTimeout) return
  retryTimeout = setTimeout(() => {
    retryTimeout = null
    void syncFavorites()
  }, 15_000)
}

/** 拉取云端后按 updatedAt 合并，只上传本地较新的收藏与删除墓碑 */
async function syncFavorites(): Promise<void> {
  if (!supabase || !auth.user) return
  if (syncing) {
    pendingSync = true
    return
  }
  const uid = auth.user.id
  syncing = true
  let failed = false
  try {
    const { data, error } = await supabase
      .from('favorites')
      .select('question_id,created_at,updated_at,deleted')
      .eq('user_id', uid)
    if (error) {
      failed = true
      return
    }
    // 请求期间切换账号或退出登录时丢弃本次结果
    if (!auth.user || auth.user.id !== uid || ownerId !== uid) return

    const rows = (data ?? []) as {
      question_id: string
      created_at: string
      updated_at: string | null
      deleted: boolean | null
    }[]
    const remoteMap = new Map<string, FavoriteEntry>()
    for (const row of rows) {
      remoteMap.set(row.question_id, {
        id: row.question_id,
        at: row.created_at,
        updatedAt: row.updated_at || row.created_at,
        deleted: Boolean(row.deleted),
      })
    }

    const localMap = new Map(state.map((item) => [item.id, item]))
    const merged = new Map(localMap)
    const upload: FavoriteEntry[] = []
    for (const local of localMap.values()) {
      const remote = remoteMap.get(local.id)
      if (!remote) {
        upload.push(local)
        continue
      }
      const localTime = Date.parse(local.updatedAt) || 0
      const remoteTime = Date.parse(remote.updatedAt) || 0
      if (localTime > remoteTime) upload.push(local)
      else if (remoteTime > localTime) merged.set(local.id, remote)
    }
    for (const remote of remoteMap.values()) {
      if (!localMap.has(remote.id)) merged.set(remote.id, remote)
    }

    state.splice(0, state.length, ...merged.values())
    persist()

    if (upload.length) {
      const payload = upload.map((item) => ({
        user_id: uid,
        question_id: item.id,
        created_at: item.at,
        updated_at: item.updatedAt,
        deleted: item.deleted,
      }))
      const { error: pushError } = await supabase
        .from('favorites')
        .upsert(payload, { onConflict: 'user_id,question_id' })
      if (pushError) failed = true
    }
    if (retryTimeout) {
      clearTimeout(retryTimeout)
      retryTimeout = null
    }
  } catch {
    failed = true
  } finally {
    syncing = false
    if (pendingSync) {
      pendingSync = false
      if (supabase && auth.user) void syncFavorites()
    } else if (failed) {
      scheduleFavoritesRetry()
    }
  }
}

function startFavoritesSync(): void {
  if (started) return
  started = true
  watch(
    () => auth.user?.id,
    (id) => {
      if (id) void syncFavorites()
    },
    { immediate: true },
  )
  window.addEventListener('online', () => {
    if (auth.user) void syncFavorites()
  })
  window.addEventListener('focus', () => {
    if (auth.user) void syncFavorites()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && auth.user) void syncFavorites()
  })
  setInterval(() => {
    if (auth.user && document.visibilityState === 'visible') void syncFavorites()
  }, 60000)
}

startFavoritesSync()
