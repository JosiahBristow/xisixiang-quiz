import { reactive } from 'vue'
import type { Attempt } from '../types'
import { supabase } from './supabase'
import { auth } from '../stores/auth'
import { markAttemptsSynced, mergeRemoteAttempts, pendingAttempts } from '../stores/progress'

const WATERMARK_PREFIX = 'qz.sync.watermark.v2.'

export const sync = reactive({
  status: 'idle' as 'idle' | 'ok' | 'syncing' | 'error',
  lastAt: '',
})

let timer: ReturnType<typeof setTimeout> | null = null
let running = false
let pulling = false
let started = false

interface RemoteAttempt {
  id: string
  question_id: string
  chapter: string
  correct: boolean
  attempted_at: string
}

function toAttempt(row: RemoteAttempt): Attempt {
  return {
    id: row.id,
    questionId: row.question_id,
    chapter: row.chapter,
    correct: row.correct,
    // 统一成本地 ISO 格式，避免与本地时间字符串比较时格式不一致
    at: new Date(row.attempted_at).toISOString(),
    synced: true,
  }
}

export async function pushPending(): Promise<void> {
  if (!supabase || !auth.user || running) return
  const pending = pendingAttempts()
  if (!pending.length) return
  running = true
  sync.status = 'syncing'
  try {
    const rows = pending.map((a) => ({
      id: a.id,
      user_id: auth.user!.id,
      question_id: a.questionId,
      chapter: a.chapter,
      correct: a.correct,
      attempted_at: a.at,
    }))
    for (let i = 0; i < rows.length; i += 200) {
      const { error } = await supabase
        .from('attempts')
        .upsert(rows.slice(i, i + 200), { onConflict: 'id', ignoreDuplicates: true })
      if (error) throw error
    }
    markAttemptsSynced(pending.map((a) => a.id))
    sync.status = 'ok'
    sync.lastAt = new Date().toISOString()
  } catch {
    sync.status = 'error'
  } finally {
    running = false
  }
}

export async function pullRemote(): Promise<void> {
  if (!supabase || !auth.user || pulling) return
  const uid = auth.user.id
  const watermarkKey = `${WATERMARK_PREFIX}${uid}`
  // 水位线取查询开始时间，防止查询过程中新增的记录被漏掉
  const startedAt = new Date().toISOString()
  const savedSince = localStorage.getItem(watermarkKey) ?? '1970-01-01T00:00:00.000Z'
  const savedTime = Date.parse(savedSince)
  // 留 1 分钟重叠窗口，容忍设备间轻微时钟误差，重复记录按 uuid 去重
  const since =
    Number.isFinite(savedTime) && savedTime > 0
      ? new Date(savedTime - 60_000).toISOString()
      : '1970-01-01T00:00:00.000Z'

  pulling = true
  sync.status = 'syncing'
  try {
    let cursor = since
    while (true) {
      const { data, error } = await supabase
        .from('attempts')
        .select('id,question_id,chapter,correct,attempted_at')
        .eq('user_id', uid)
        .gt('attempted_at', cursor)
        .order('attempted_at', { ascending: true })
        .limit(1000)
      if (error) {
        sync.status = 'error'
        return
      }
      if (!data?.length) break
      mergeRemoteAttempts((data as RemoteAttempt[]).map(toAttempt))
      cursor = (data[data.length - 1] as RemoteAttempt).attempted_at
      if (data.length < 1000) break
    }
    localStorage.setItem(watermarkKey, startedAt)
    sync.lastAt = startedAt
    if (sync.status === 'syncing') sync.status = 'ok'
  } catch {
    sync.status = 'error'
  } finally {
    pulling = false
  }
}

export async function fullSync(): Promise<void> {
  if (!supabase || !auth.user) return
  sync.status = 'syncing'
  await pullRemote()
  await pushPending()
  if (sync.status === 'syncing') sync.status = 'ok'
}

export function scheduleSync(delay = 1800): void {
  if (!supabase || !auth.user) return
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    void pushPending()
  }, delay)
}

export function startAutoSync(): void {
  if (started) return
  started = true

  window.addEventListener('qz:attempts-changed', () => scheduleSync(2200))
  window.addEventListener('qz:auth-changed', () => {
    if (auth.user) void fullSync()
  })
  window.addEventListener('online', () => void fullSync())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void pushPending()
    else if (auth.user) void fullSync()
  })
  window.addEventListener('focus', () => {
    if (auth.user) void fullSync()
  })
  setInterval(() => {
    if (auth.user && document.visibilityState === 'visible') void fullSync()
  }, 60000)

  if (auth.user) void fullSync()
}
