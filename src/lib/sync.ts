import { reactive } from 'vue'
import type { Attempt } from '../types'
import { supabase } from './supabase'
import { auth } from '../stores/auth'
import { markAttemptsSynced, mergeRemoteAttempts, pendingAttempts } from '../stores/progress'

const WATERMARK_PREFIX = 'qz.sync.watermark.v2.'
const PULL_PAGE_SIZE = 1000
const PUSH_BATCH_SIZE = 200
const RETRY_BASE = 15_000
const RETRY_MAX = 60_000
const DEFAULT_SINCE = '1970-01-01T00:00:00.000Z'

export const sync = reactive({
  status: 'idle' as 'idle' | 'ok' | 'syncing' | 'error',
  lastAt: '',
})

interface RemoteAttempt {
  id: string
  question_id: string
  chapter: string
  correct: boolean
  attempted_at: string
}

type SyncJob = 'push' | 'full'

let debounceTimer: ReturnType<typeof setTimeout> | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryDelay = 0
let activeRun: Promise<void> | null = null
let queuedJob: SyncJob | null = null
let started = false

function currentUserId(): string | null {
  return supabase && auth.user ? auth.user.id : null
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

async function pullAttempts(uid: string): Promise<boolean> {
  const watermarkKey = `${WATERMARK_PREFIX}${uid}`
  // 水位线取查询开始时间，防止查询过程中新增的记录被漏掉
  const startedAt = new Date().toISOString()
  let savedSince = DEFAULT_SINCE
  try {
    savedSince = localStorage.getItem(watermarkKey) ?? DEFAULT_SINCE
  } catch {
    /* 隐私模式等场景按首次同步处理 */
  }
  const savedTime = Date.parse(savedSince)
  // 留 1 分钟重叠窗口，容忍设备间轻微时钟误差，重复记录按 uuid 去重
  const since =
    Number.isFinite(savedTime) && savedTime > 0
      ? new Date(savedTime - 60_000).toISOString()
      : DEFAULT_SINCE

  try {
    let cursor = since
    const fetched: RemoteAttempt[] = []
    while (true) {
      const { data, error } = await supabase!
        .from('attempts')
        .select('id,question_id,chapter,correct,attempted_at')
        .eq('user_id', uid)
        .gt('attempted_at', cursor)
        .order('attempted_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(PULL_PAGE_SIZE)
      if (error) return false
      const rows = (data ?? []) as RemoteAttempt[]
      if (!rows.length) break
      fetched.push(...rows)
      cursor = rows[rows.length - 1].attempted_at
      if (rows.length < PULL_PAGE_SIZE) break
    }

    // 请求期间切换账号或退出登录时丢弃本次结果与水位线
    if (currentUserId() !== uid) return false

    // 合并成一批写入，避免分页时反复触发响应式更新与本地序列化
    if (fetched.length) mergeRemoteAttempts(fetched.map(toAttempt))
    try {
      localStorage.setItem(watermarkKey, startedAt)
    } catch {
      /* ignore */
    }
    return true
  } catch {
    return false
  }
}

async function pushAttempts(uid: string): Promise<boolean> {
  const pending = pendingAttempts()
  if (!pending.length) return true
  const rows = pending.map((a) => ({
    id: a.id,
    user_id: uid,
    question_id: a.questionId,
    chapter: a.chapter,
    correct: a.correct,
    attempted_at: a.at,
  }))

  for (let i = 0; i < rows.length; i += PUSH_BATCH_SIZE) {
    const batch = rows.slice(i, i + PUSH_BATCH_SIZE)
    const { error } = await supabase!
      .from('attempts')
      .upsert(batch, { onConflict: 'id', ignoreDuplicates: true })
    if (error) return false
    // 请求期间切换账号时不标记本账号的同步状态，下次登录会重新上传（重复记录会被忽略）
    if (currentUserId() !== uid) return false
    markAttemptsSynced(batch.map((row) => row.id))
  }
  return true
}

async function drainQueue(): Promise<void> {
  sync.status = 'syncing'
  let ok = true
  try {
    while (queuedJob) {
      const mode = queuedJob
      queuedJob = null
      const uid = currentUserId()
      if (!supabase || !uid) break

      let jobOk = true
      if (mode === 'full') {
        const pulled = await pullAttempts(uid)
        if (currentUserId() !== uid) {
          if (currentUserId()) queuedJob = 'full'
          continue
        }
        if (!pulled) jobOk = false
      }

      // 拉取期间切换了账号：丢弃旧账号的推送，并为新账号排一次完整同步
      if (currentUserId() !== uid) {
        if (currentUserId()) queuedJob = 'full'
        continue
      }

      const pushed = await pushAttempts(uid)
      if (currentUserId() !== uid) {
        if (currentUserId()) queuedJob = 'full'
        continue
      }
      if (!pushed) jobOk = false
      if (!jobOk) ok = false
    }
  } catch {
    ok = false
  } finally {
    activeRun = null
  }

  if (!currentUserId()) {
    sync.status = 'idle'
    return
  }
  if (ok) {
    sync.status = 'ok'
    sync.lastAt = new Date().toISOString()
    retryDelay = 0
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  } else {
    sync.status = 'error'
    scheduleRetry()
  }
}

function enqueue(mode: SyncJob): Promise<void> {
  if (!supabase || !auth.user) return Promise.resolve()
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
  if (queuedJob !== 'full') {
    queuedJob = mode === 'full' ? 'full' : (queuedJob ?? 'push')
  }
  if (!activeRun) activeRun = drainQueue()
  return activeRun
}

function scheduleRetry(): void {
  if (!supabase || !auth.user || retryTimer) return
  retryDelay = retryDelay ? Math.min(retryDelay * 2, RETRY_MAX) : RETRY_BASE
  retryTimer = setTimeout(() => {
    retryTimer = null
    void fullSync()
  }, retryDelay)
}

/** 仅上传待同步记录；会与正在进行的同步合并排队 */
export function pushPending(): Promise<void> {
  return enqueue('push')
}

/** 先拉取云端增量，再上传本地待同步记录 */
export function fullSync(): Promise<void> {
  return enqueue('full')
}

export function pullRemote(): Promise<void> {
  return enqueue('full')
}

export function scheduleSync(delay = 1500): void {
  if (!supabase || !auth.user) return
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void enqueue('push')
  }, delay)
}

export function startAutoSync(): void {
  if (started) return
  started = true

  window.addEventListener('qz:attempts-changed', () => scheduleSync(1500))
  window.addEventListener('qz:auth-changed', () => {
    if (auth.user) {
      void fullSync()
    } else {
      queuedJob = null
      sync.status = 'idle'
    }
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
