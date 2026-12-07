import { computed, reactive, watch } from 'vue'
import { supabase } from '../lib/supabase'
import { readJSON, writeJSON } from '../lib/storage'
import { auth } from './auth'

interface FavoriteEntry {
  id: string
  at: string
  updatedAt: string
  deleted: boolean
}

const KEY = 'qz.favorites.v2'
const LEGACY_KEY = 'qz.favorites.v1'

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

function loadEntries(): FavoriteEntry[] {
  const raw = readJSON<unknown>(KEY, null)
  if (raw !== null) return normalize(raw)
  const legacy = readJSON<unknown>(LEGACY_KEY, [])
  const migrated = normalize(legacy)
  if (migrated.length) writeJSON(KEY, migrated)
  return migrated
}

const state = reactive<FavoriteEntry[]>(loadEntries())

function persist() {
  writeJSON(KEY, state)
}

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
let syncTimeout: ReturnType<typeof setTimeout> | null = null
let started = false

function scheduleFavoritesSync(delay = 700): void {
  if (!supabase || !auth.user) return
  if (syncTimeout) clearTimeout(syncTimeout)
  syncTimeout = setTimeout(() => {
    syncTimeout = null
    void syncFavorites()
  }, delay)
}

/** 拉取云端后按 updatedAt 合并，再上传本地较新的收藏与删除墓碑 */
async function syncFavorites(): Promise<void> {
  if (!supabase || !auth.user || syncing) return
  const uid = auth.user.id
  syncing = true
  try {
    const { data, error } = await supabase
      .from('favorites')
      .select('question_id,created_at,updated_at,deleted')
      .eq('user_id', uid)
    if (error) return

    const merged = new Map(state.map((item) => [item.id, item]))
    const rows = (data ?? []) as {
      question_id: string
      created_at: string
      updated_at: string | null
      deleted: boolean | null
    }[]
    for (const row of rows) {
      const remote: FavoriteEntry = {
        id: row.question_id,
        at: row.created_at,
        updatedAt: row.updated_at || row.created_at,
        deleted: Boolean(row.deleted),
      }
      const local = merged.get(remote.id)
      if (!local || Date.parse(remote.updatedAt) > Date.parse(local.updatedAt)) {
        merged.set(remote.id, remote)
      }
    }

    state.splice(0, state.length, ...merged.values())
    persist()

    if (state.length) {
      const payload = state.map((item) => ({
        user_id: uid,
        question_id: item.id,
        created_at: item.at,
        updated_at: item.updatedAt,
        deleted: item.deleted,
      }))
      await supabase
        .from('favorites')
        .upsert(payload, { onConflict: 'user_id,question_id' })
    }
  } catch {
    /* 网络异常时保留本地收藏，下次再同步 */
  } finally {
    syncing = false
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
