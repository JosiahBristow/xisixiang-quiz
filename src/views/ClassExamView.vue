<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { Question } from '../types'
import { hasSupabase } from '../lib/supabase'
import { auth } from '../stores/auth'
import { ui } from '../stores/ui'
import { readJSON, writeJSON } from '../lib/storage'
import {
  createExamPaper,
  formatExamDuration,
  randomExamSeed,
  resolveExamPaper,
  scoreExam,
} from '../lib/examPaper'
import {
  cancelClassExam,
  classExamMemberLabel,
  createClassExam,
  createClassExamComment,
  deleteClassExam,
  downloadClassExamCsv,
  fetchClassExamComments,
  fetchClassExamResults,
  fetchRecentClassExams,
  finishClassExam,
  getClassExam,
  joinClassExam,
  leaveClassExam,
  normalizeCode,
  saveClassExamAnswers,
  startClassExam,
  submitClassExam,
  type ClassExamComment,
  type ClassExamRecent,
  type ClassExamResult,
  type ClassExamRoom,
} from '../lib/classExam'
import { isFavorite, toggleFavorite } from '../stores/favorites'

type Phase = 'lobby' | 'waiting' | 'running' | 'submitted' | 'finished'

const CODE_KEY = 'qz.classExam.code.v1'
const letters = ['A', 'B', 'C', 'D', 'E', 'F']
const durationChoices = [15, 30, 45, 60, 90]

const route = useRoute()
const router = useRouter()

const phase = ref<Phase>('lobby')
const room = ref<ClassExamRoom | null>(null)
const questions = ref<Question[]>([])
const answers = reactive<Record<string, string[]>>({})
const index = ref(0)
const sheetOpen = ref(false)
const confirmSubmit = ref(false)
const confirmFinish = ref(false)
const confirmDelete = ref(false)
const busy = ref(false)
const error = ref('')
const toast = ref('')
const title = ref('班级考试')
const durationMinutes = ref(30)
const codeInput = ref('')
const results = ref<ClassExamResult[]>([])
const resultsLoading = ref(false)
const recentExams = ref<ClassExamRecent[]>([])
const recentLoading = ref(false)
const comments = ref<ClassExamComment[]>([])
const commentsOpen = ref(false)
const commentsLoading = ref(false)
const commentInput = ref('')
const commentBusy = ref(false)
const commentError = ref('')
const nowTick = ref(Date.now())
const serverOffset = ref(0)
const savedAt = ref(0)
const restored = ref(false)

let clockTimer: ReturnType<typeof setInterval> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let saveTimer: ReturnType<typeof setInterval> | null = null
let saveTimeout: ReturnType<typeof setTimeout> | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let polling = false
let saving = false
let restoring = false
let lastAutoTry = 0
let lastCommentId = 0

const isHost = computed(() => Boolean(room.value && auth.user && room.value.host_id === auth.user.id))
const total = computed(() => questions.value.length)
const current = computed<Question | undefined>(() => questions.value[index.value])
const multi = computed(() => current.value?.type === 'multi')

const paperMax = computed(() => {
  if (!room.value) return 40
  return room.value.paper.single.length + room.value.paper.multi.length * 2
})

const remaining = computed(() => {
  const end = room.value?.ends_at
  if (!end) return 0
  return Math.max(0, Math.floor((Date.parse(end) - (nowTick.value + serverOffset.value)) / 1000))
})

const countdownText = computed(() => formatExamDuration(remaining.value))
const countdownUrgent = computed(() => phase.value === 'running' && remaining.value <= 60)
const savedText = computed(() =>
  savedAt.value ? '答案已自动保存' : '答题过程中会自动保存答案',
)

const singleQuestions = computed(() => questions.value.filter((q) => q.type === 'single'))
const multiQuestions = computed(() => questions.value.filter((q) => q.type === 'multi'))
const currentSectionList = computed(() =>
  multi.value ? multiQuestions.value : singleQuestions.value,
)
const currentSectionPos = computed(
  () => currentSectionList.value.findIndex((q) => q.id === current.value?.id) + 1,
)
const sheetSections = computed(() =>
  [
    { key: 'single', label: '单选题 · 每题 1 分', offset: 0, list: singleQuestions.value },
    {
      key: 'multi',
      label: '多选题 · 每题 2 分',
      offset: singleQuestions.value.length,
      list: multiQuestions.value,
    },
  ].filter((section) => section.list.length > 0),
)

const answeredCount = computed(
  () => questions.value.filter((q) => (answers[q.id]?.length ?? 0) > 0).length,
)
const unansweredCount = computed(() => total.value - answeredCount.value)
const submittedCount = computed(
  () => room.value?.members.filter((m) => m.status === 'submitted').length ?? 0,
)

const roomSingleCount = computed(() => room.value?.paper.single.length ?? 0)
const roomMultiCount = computed(() => room.value?.paper.multi.length ?? 0)
const myMember = computed(() => room.value?.me ?? null)
const latestComment = computed(() => comments.value[comments.value.length - 1] ?? null)
const canComment = computed(
  () =>
    Boolean(room.value) &&
    isHost.value &&
    (room.value?.status === 'waiting' || room.value?.status === 'running'),
)
const resultScore = computed(() => myMember.value?.score ?? 0)
const resultRate = computed(() =>
  paperMax.value ? Math.round((resultScore.value / paperMax.value) * 100) : 0,
)
const resultTitle = computed(() => {
  const a = resultRate.value
  if (a >= 90) return '太稳了，这就是实力。'
  if (a >= 75) return '不错，再巩固一下更稳。'
  if (a >= 60) return '刚过及格线，错题再过一遍。'
  return '别灰心，错题本见。'
})

const shareLink = computed(() => {
  if (!room.value) return ''
  return `${window.location.origin}${window.location.pathname}#/class-exam?code=${room.value.code}`
})

function errText(e: unknown): string {
  return e instanceof Error ? e.message : '操作失败，请稍后重试'
}

function showToast(text: string) {
  toast.value = text
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toast.value = ''
    toastTimer = null
  }, 2200)
}

function resetAnswers() {
  for (const key of Object.keys(answers)) delete answers[key]
}

function syncServerTime(data: ClassExamRoom) {
  const server = Date.parse(data.server_now)
  if (!Number.isNaN(server)) serverOffset.value = server - Date.now()
}

function applyRoom(data: ClassExamRoom) {
  syncServerTime(data)
  room.value = data
  if (data.status !== 'cancelled') void loadComments()

  if (data.status === 'cancelled') {
    stopPolling()
    stopSaving()
    commentsOpen.value = false
    error.value = '考试已被取消'
    writeJSON(CODE_KEY, '')
    phase.value = 'lobby'
    room.value = null
    return
  }

  if (data.status === 'waiting') {
    phase.value = 'waiting'
    return
  }

  if (data.status === 'running') {
    if (data.me.status === 'submitted') {
      stopSaving()
      phase.value = 'submitted'
      if (isHost.value) void loadResults()
      return
    }
    if (!questions.value.length) enterRunning(data)
    else phase.value = 'running'
    return
  }

  stopPolling()
  stopSaving()
  phase.value = 'finished'
  void loadResults()
}

function enterRunning(data: ClassExamRoom) {
  const list = resolveExamPaper(data.paper)
  if (!list.length) {
    error.value = '试卷加载失败，请刷新后重试'
    return
  }
  if (list.length !== data.paper.single.length + data.paper.multi.length) {
    error.value = '题库版本与试卷不一致，请联系主持人重新创建考试'
    return
  }
  questions.value = list
  resetAnswers()
  Object.assign(answers, data.me.answers ?? {})
  index.value = 0
  restored.value = Object.keys(answers).length > 0
  phase.value = 'running'
  lastAutoTry = 0
  startSaving()
  window.scrollTo({ top: 0 })
}

function startClock() {
  if (clockTimer) return
  clockTimer = setInterval(() => {
    nowTick.value = Date.now()
    if (phase.value === 'running' && remaining.value <= 0) maybeAutoSubmit()
  }, 1000)
}

function startPolling() {
  if (pollTimer) return
  if (phase.value === 'lobby' || phase.value === 'finished') return
  pollTimer = setInterval(() => void pollRoom(), 2500)
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function startSaving() {
  if (saveTimer) return
  saveTimer = setInterval(() => void saveNow(), 8000)
}

function stopSaving() {
  if (saveTimer) {
    clearInterval(saveTimer)
    saveTimer = null
  }
  if (saveTimeout) {
    clearTimeout(saveTimeout)
    saveTimeout = null
  }
}

async function pollRoom() {
  if (polling || !room.value || !auth.user) return
  if (phase.value !== 'waiting' && phase.value !== 'running' && phase.value !== 'submitted') return
  polling = true
  try {
    const data = await getClassExam(room.value.code)
    applyRoom(data)
  } catch {
    /* 网络抖动时保持当前状态，下次继续 */
  } finally {
    polling = false
  }
}

function requireLogin(): boolean {
  if (!hasSupabase) {
    error.value = '班级考试需要配置 Supabase 后才能使用'
    return false
  }
  if (!auth.user) {
    error.value = '请先登录后再参加班级考试'
    ui.authOpen = true
    return false
  }
  return true
}

function syncUrlCode(code: string) {
  if (route.query.code !== code) {
    void router.replace({ name: 'class-exam', query: { code } })
  }
}

async function createExam() {
  if (!requireLogin() || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const paper = createExamPaper(randomExamSeed())
    const data = await createClassExam(
      title.value.trim() || '班级考试',
      durationMinutes.value * 60,
      paper,
    )
    codeInput.value = data.code
    writeJSON(CODE_KEY, data.code)
    syncUrlCode(data.code)
    applyRoom(data)
    startPolling()
  } catch (e) {
    error.value = errText(e)
  } finally {
    busy.value = false
  }
}

async function joinExam() {
  if (!requireLogin() || busy.value) return
  const code = normalizeCode(codeInput.value)
  if (code.length !== 5) {
    error.value = '请输入 5 位班级码'
    return
  }
  busy.value = true
  error.value = ''
  try {
    const data = await joinClassExam(code)
    writeJSON(CODE_KEY, code)
    syncUrlCode(code)
    applyRoom(data)
    startPolling()
  } catch (e) {
    error.value = errText(e)
  } finally {
    busy.value = false
  }
}

async function restoreSaved() {
  if (restoring || !auth.user || !hasSupabase) return
  restoring = true
  const code = normalizeCode(codeInput.value || readJSON<string>(CODE_KEY, ''))
  if (!code) {
    restoring = false
    return
  }
  codeInput.value = code
  const invited =
    typeof route.query.code === 'string' && normalizeCode(route.query.code) === code
  try {
    const data = invited ? await joinClassExam(code) : await getClassExam(code)
    applyRoom(data)
    startPolling()
  } catch (e) {
    writeJSON(CODE_KEY, '')
    if (invited) error.value = errText(e)
  } finally {
    restoring = false
  }
}

async function loadRecentExams() {
  if (!hasSupabase || !auth.user || recentLoading.value) return
  recentLoading.value = true
  try {
    const list = await fetchRecentClassExams()
    recentExams.value = list.filter((item) => item.status !== 'cancelled')
  } catch {
    /* 0016 迁移未执行时不影响创建和加入考试 */
  } finally {
    recentLoading.value = false
  }
}

async function openRecentExam(code: string) {
  codeInput.value = code
  await joinExam()
}

function recentStatusLabel(item: ClassExamRecent): string {
  if (item.status === 'waiting') return '等待开始'
  if (item.status === 'running') {
    if (item.member_status === 'submitted') return '已交卷'
    return '进行中'
  }
  return '已结束'
}

async function startExam() {
  if (!room.value || !isHost.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const data = await startClassExam(room.value.code)
    applyRoom(data)
  } catch (e) {
    error.value = errText(e)
  } finally {
    busy.value = false
  }
}

async function saveNow() {
  if (!room.value || phase.value !== 'running' || saving) return
  saving = true
  try {
    await saveClassExamAnswers(room.value.code, { ...answers })
    savedAt.value = Date.now()
  } catch {
    /* 自动保存失败不打断答题 */
  } finally {
    saving = false
  }
}

function scheduleSave() {
  if (phase.value !== 'running') return
  if (saveTimeout) clearTimeout(saveTimeout)
  saveTimeout = setTimeout(() => {
    saveTimeout = null
    void saveNow()
  }, 800)
}

function maybeAutoSubmit() {
  if (phase.value !== 'running' || busy.value) return
  const now = Date.now()
  if (now - lastAutoTry < 4000) return
  lastAutoTry = now
  void doSubmit(true)
}

async function doSubmit(auto: boolean) {
  if (!room.value || phase.value !== 'running' || busy.value) return
  confirmSubmit.value = false
  busy.value = true
  error.value = ''
  try {
    const stats = scoreExam(questions.value, answers)
    const data = await submitClassExam(room.value.code, { ...answers }, {
      score: stats.score,
      singleScore: stats.singleScore,
      multiScore: stats.multiScore,
      correctCount: stats.correctCount,
    })
    stopSaving()
    applyRoom(data)
    if (isHost.value) void loadResults()
    showToast(auto ? '考试时间到，已自动交卷' : '交卷成功')
  } catch (e) {
    error.value = errText(e)
  } finally {
    busy.value = false
  }
}

function askSubmit() {
  sheetOpen.value = false
  confirmSubmit.value = true
}

async function finishExam() {
  if (!room.value || !isHost.value || busy.value) return
  confirmFinish.value = false
  busy.value = true
  error.value = ''
  try {
    const data = await finishClassExam(room.value.code)
    applyRoom(data)
  } catch (e) {
    error.value = errText(e)
  } finally {
    busy.value = false
  }
}

async function deleteExam() {
  if (!room.value || !isHost.value || busy.value) return
  if (room.value.status !== 'finished') {
    error.value = '考试结束后才能删除数据'
    return
  }
  confirmDelete.value = false
  busy.value = true
  error.value = ''
  try {
    await deleteClassExam(room.value.code)
    await leaveExam()
    showToast('考试数据已删除')
  } catch (e) {
    error.value = errText(e)
  } finally {
    busy.value = false
  }
}

async function loadResults() {
  if (!room.value || resultsLoading.value) return
  resultsLoading.value = true
  try {
    results.value = await fetchClassExamResults(room.value.code)
  } catch (e) {
    if (phase.value === 'finished') error.value = errText(e)
  } finally {
    resultsLoading.value = false
  }
}

async function exportCsv() {
  if (!room.value || !isHost.value) return
  if (!results.value.length) await loadResults()
  if (!results.value.length) return
  downloadClassExamCsv(room.value, results.value)
  showToast('成绩表已导出')
}

async function loadComments() {
  if (!room.value || commentsLoading.value || !auth.user) return
  commentsLoading.value = true
  try {
    const list = await fetchClassExamComments(room.value.code)
    const newest = list[list.length - 1]
    const before = lastCommentId
    comments.value = list
    if (newest) lastCommentId = Math.max(lastCommentId, newest.id)
    if (
      before > 0 &&
      newest &&
      newest.id > before &&
      newest.user_id !== auth.user.id &&
      !commentsOpen.value
    ) {
      const preview = newest.content.length > 24 ? `${newest.content.slice(0, 24)}…` : newest.content
      showToast(`主持人：${preview}`)
    }
  } catch {
    /* 评论加载失败不影响考试 */
  } finally {
    commentsLoading.value = false
  }
}

function openComments() {
  commentsOpen.value = true
  commentError.value = ''
  void loadComments()
}

async function sendComment() {
  if (!room.value || !canComment.value || commentBusy.value) return
  const content = commentInput.value.trim()
  if (!content) return
  commentBusy.value = true
  commentError.value = ''
  try {
    const item = await createClassExamComment(room.value.code, content)
    commentInput.value = ''
    if (!comments.value.some((c) => c.id === item.id)) {
      comments.value = [...comments.value, item]
    }
    lastCommentId = Math.max(lastCommentId, item.id)
    showToast('评论已发布')
  } catch (e) {
    commentError.value = errText(e)
  } finally {
    commentBusy.value = false
  }
}

function commentTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

async function leaveExam() {
  if (isHost.value && phase.value === 'waiting' && room.value) {
    if (!window.confirm('取消本场考试并退出？已加入的成员将收到考试取消提示。')) return
    try {
      await cancelClassExam(room.value.code)
    } catch {
      /* 即使取消失败也允许本地退出 */
    }
  } else if (!isHost.value && phase.value === 'waiting' && room.value) {
    try {
      await leaveClassExam(room.value.code)
    } catch {
      /* 离线时也允许本地退出 */
    }
  }
  stopPolling()
  stopSaving()
  writeJSON(CODE_KEY, '')
  room.value = null
  questions.value = []
  resetAnswers()
  results.value = []
  index.value = 0
  savedAt.value = 0
  restored.value = false
  error.value = ''
  confirmFinish.value = false
  confirmDelete.value = false
  comments.value = []
  commentsOpen.value = false
  commentInput.value = ''
  commentError.value = ''
  lastCommentId = 0
  phase.value = 'lobby'
  void loadRecentExams()
  if (route.query.code) void router.replace({ name: 'class-exam' })
}

function exitRun() {
  if (!window.confirm('退出考试？答案会自动保存，考试结束前可以重新进入。')) return
  void saveNow()
  stopPolling()
  stopSaving()
  room.value = null
  questions.value = []
  resetAnswers()
  index.value = 0
  comments.value = []
  commentsOpen.value = false
  phase.value = 'lobby'
}

function isPicked(key: string): boolean {
  const q = current.value
  return q ? (answers[q.id] ?? []).includes(key) : false
}

function pick(key: string) {
  const q = current.value
  if (!q) return
  const picked = answers[q.id] ?? []
  if (q.type === 'multi') {
    answers[q.id] = picked.includes(key) ? picked.filter((k) => k !== key) : [...picked, key]
  } else {
    answers[q.id] = [key]
  }
  scheduleSave()
}

function go(i: number) {
  if (i < 0 || i >= total.value) return
  index.value = i
  scheduleSave()
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

function jump(i: number) {
  go(i)
  sheetOpen.value = false
}

async function copyText(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text)
    showToast(`${label}已复制`)
  } catch {
    window.prompt(`手动复制${label}：`, text)
  }
}

function onVisibility() {
  if (document.visibilityState === 'hidden') void saveNow()
}

function onBeforeUnload() {
  if (phase.value === 'running') void saveNow()
}

function onKey(e: KeyboardEvent) {
  if (phase.value !== 'running') return
  if (sheetOpen.value || confirmSubmit.value || confirmFinish.value || confirmDelete.value || commentsOpen.value) {
    if (e.key === 'Escape') {
      sheetOpen.value = false
      confirmSubmit.value = false
      confirmFinish.value = false
      confirmDelete.value = false
      commentsOpen.value = false
    }
    return
  }
  const el = e.target as HTMLElement | null
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return
  const k = e.key.toLowerCase()
  const byLetter: Record<string, number> = { a: 0, b: 1, c: 2, d: 3, e: 4, f: 5 }
  const byDigit: Record<string, number> = { '1': 0, '2': 1, '3': 2, '4': 3 }
  const pos = byLetter[k] ?? byDigit[k]
  if (pos !== undefined && current.value && pos < current.value.options.length) {
    e.preventDefault()
    pick(letters[pos])
    return
  }
  if (e.key === 'Enter' || e.key === 'ArrowRight') {
    e.preventDefault()
    if (index.value < total.value - 1) go(index.value + 1)
    else askSubmit()
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    go(index.value - 1)
  }
}

watch(
  () => [auth.ready, auth.user?.id] as const,
  ([ready, id]) => {
    if (ready && id) {
      void loadRecentExams()
      if (phase.value === 'lobby' && !room.value) void restoreSaved()
    }
  },
)

onMounted(() => {
  const queryCode = route.query.code
  if (typeof queryCode === 'string') codeInput.value = normalizeCode(queryCode)
  startClock()
  if (auth.ready && auth.user) {
    void restoreSaved()
    void loadRecentExams()
  }
  window.addEventListener('keydown', onKey)
  window.addEventListener('beforeunload', onBeforeUnload)
  document.addEventListener('visibilitychange', onVisibility)
})

onBeforeUnmount(() => {
  if (phase.value === 'running') void saveNow()
  if (clockTimer) clearInterval(clockTimer)
  if (toastTimer) clearTimeout(toastTimer)
  stopPolling()
  stopSaving()
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('beforeunload', onBeforeUnload)
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<template>
  <main class="class-page">
    <div v-if="!hasSupabase" class="wrap class-wrap">
      <section class="notice-card card">
        <span class="notice-mark serif">班</span>
        <h1 class="serif">班级考试需要云端支持</h1>
        <p>当前站点未配置 Supabase，无法创建或加入班级考试。普通刷题、随机测试和模拟考试不受影响。</p>
        <button class="btn btn-ghost" @click="router.push('/')">回到首页</button>
      </section>
    </div>

    <div v-else-if="!auth.user" class="wrap class-wrap">
      <section class="notice-card card">
        <span class="notice-mark serif">班</span>
        <h1 class="serif">登录后参加班级考试</h1>
        <p>班级考试需要登录账号来保存成绩和排名，请先登录或注册。</p>
        <button class="btn btn-primary" @click="ui.authOpen = true">登录 / 注册</button>
        <button class="btn btn-ghost" @click="router.push('/')">回到首页</button>
      </section>
    </div>

    <div v-else-if="phase === 'lobby'" class="wrap class-wrap">
      <section class="class-hero card">
        <span class="hero-mark serif">班</span>
        <p class="eyebrow">CLASS EXAM</p>
        <h1 class="serif">一起开考，一起见分晓。</h1>
        <p>创建一场临时班级考试，把班级码发给同学。统一开始、统一计时，交卷后自动排名并可导出成绩。</p>
      </section>

      <div class="lobby-grid">
        <section class="panel card">
          <h2>创建考试</h2>
          <p class="panel-sub">使用标准卷：20 道单选 + 10 道多选，满分 40 分。</p>
          <div class="field">
            <label for="exam-title">考试名称</label>
            <input
              id="exam-title"
              v-model="title"
              class="input"
              maxlength="40"
              placeholder="例如：第五章随堂测"
            />
          </div>
          <div class="field">
            <label for="exam-duration">考试时长</label>
            <select id="exam-duration" v-model.number="durationMinutes" class="input">
              <option v-for="d in durationChoices" :key="d" :value="d">{{ d }} 分钟</option>
            </select>
          </div>
          <div class="paper-preview">
            <span>20 单选</span>
            <span>10 多选</span>
            <span>40 分</span>
          </div>
          <button class="btn btn-primary btn-block" :disabled="busy" @click="createExam">
            {{ busy ? '创建中…' : '创建班级考试' }}
          </button>
        </section>

        <section class="panel card">
          <h2>加入考试</h2>
          <p class="panel-sub">输入主持人分享的 5 位班级码，进入等待室。</p>
          <div class="field">
            <label for="exam-code">班级码</label>
            <input
              id="exam-code"
              v-model="codeInput"
              class="input code-input"
              maxlength="5"
              autocomplete="off"
              placeholder="ABCDE"
              @input="codeInput = normalizeCode(codeInput)"
              @keyup.enter="joinExam"
            />
          </div>
          <button class="btn btn-primary btn-block" :disabled="busy" @click="joinExam">
            {{ busy ? '加入中…' : '加入考试' }}
          </button>
          <button class="btn btn-ghost btn-block" @click="router.push('/exam')">
            先去模拟考试
          </button>
        </section>
      </div>

      <section v-if="recentExams.length" class="recent-exams card">
        <header class="recent-head">
          <div>
            <h2>我的班级考试</h2>
            <p>同一账号在其他设备创建或参加的考试，可直接继续</p>
          </div>
          <button class="btn btn-ghost btn-sm" :disabled="recentLoading" @click="loadRecentExams">
            刷新
          </button>
        </header>
        <div class="recent-list">
          <button
            v-for="item in recentExams"
            :key="item.code"
            class="recent-item"
            @click="openRecentExam(item.code)"
          >
            <span class="recent-main">
              <b>{{ item.title }}</b>
              <small>{{ item.code }} · {{ item.role === 'host' ? '主持人' : '成员' }}</small>
            </span>
            <span class="recent-tag" :class="item.status">{{ recentStatusLabel(item) }}</span>
            <span class="recent-go">进入 →</span>
          </button>
        </div>
      </section>

      <p v-if="error" class="error-text">{{ error }}</p>
    </div>

    <div v-else-if="phase === 'waiting' && room" class="wrap class-wrap">
      <section class="waiting-card card">
        <header class="waiting-head">
          <div>
            <p class="eyebrow">等待开始</p>
            <h1 class="serif">{{ room.title }}</h1>
            <p class="waiting-sub">
              {{ room.duration_seconds / 60 }} 分钟 · {{ roomSingleCount }} 单选 + {{ roomMultiCount }} 多选 ·
              {{ paperMax }} 分
            </p>
          </div>
          <div class="room-code">
            <small>班级码</small>
            <b class="serif">{{ room.code }}</b>
          </div>
        </header>

        <div class="waiting-actions">
          <button class="btn btn-ghost btn-sm" @click="copyText(room.code, '班级码')">复制班级码</button>
          <button class="btn btn-ghost btn-sm" @click="copyText(shareLink, '邀请链接')">复制邀请链接</button>
          <button class="btn btn-ghost btn-sm" @click="openComments">
            {{ isHost ? '发评论' : '查看评论' }}{{ comments.length ? ` · ${comments.length}` : '' }}
          </button>
          <button
            v-if="isHost"
            class="btn btn-primary"
            :disabled="busy || room.members.length === 0"
            @click="startExam"
          >
            开始考试
          </button>
          <span v-else class="waiting-hint">等待主持人开始考试…</span>
        </div>

        <div class="member-head">
          <h2>已加入 {{ room.members.length }} 人</h2>
          <span>{{ isHost ? '你可以随时开始，开始后不能再加入新成员' : '请保持页面打开，开始后自动进入答题' }}</span>
        </div>
        <ul class="member-list">
          <li v-for="m in room.members" :key="m.user_id">
            <span class="member-avatar">{{ m.nickname.slice(0, 1) }}</span>
            <span class="member-name">{{ m.nickname }}</span>
            <span v-if="m.role === 'host'" class="member-role">主持人</span>
            <span v-if="m.is_me" class="member-me">我</span>
          </li>
        </ul>
        <button v-if="latestComment" class="comment-preview" @click="openComments">
          <span class="cp-label">主持人评论</span>
          <span class="cp-text">{{ latestComment.content }}</span>
          <span class="cp-go">查看</span>
        </button>
        <button class="leave-link" @click="leaveExam">
          {{ isHost ? '取消考试并退出' : '退出考试' }}
        </button>
      </section>
      <p v-if="error" class="error-text">{{ error }}</p>
    </div>

    <template v-else-if="phase === 'running' && room">
      <div class="run-head">
        <div class="wrap run-head-in">
          <button class="btn btn-soft btn-sm run-exit" @click="exitRun">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M19 12H5m0 0 6-6m-6 6 6 6" />
            </svg>
            <span>退出</span>
          </button>
          <div class="run-title">
            <b>{{ room.title }}</b>
            <span>{{ index + 1 }} / {{ total }}</span>
          </div>
          <button
            class="comment-btn"
            :class="{ has: comments.length > 0 }"
            aria-label="查看主持人评论"
            @click="openComments"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15a3 3 0 0 1-3 3H8l-5 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3Z" />
            </svg>
            <span v-if="comments.length">{{ comments.length }}</span>
          </button>
          <div class="run-timer" :class="{ urgent: countdownUrgent }">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">
              <circle cx="12" cy="12" r="8.5" />
              <path d="M12 7.5V12l3 2" />
            </svg>
            {{ countdownText }}
          </div>
          <span v-if="isHost" class="run-submitted">已交 {{ submittedCount }}/{{ room.members.length }}</span>
          <button v-if="isHost" class="btn btn-ghost btn-sm run-end" @click="confirmFinish = true">
            结束
          </button>
        </div>
        <div class="wrap">
          <div class="track run-track">
            <i :style="{ width: total ? (answeredCount / total) * 100 + '%' : '0%' }" />
          </div>
        </div>
      </div>

      <div class="wrap run-body">
        <div v-if="restored" class="restore-bar">
          <span>已恢复上次保存的答案</span>
          <button @click="restored = false">知道了</button>
        </div>
        <p v-if="error" class="error-text run-error">{{ error }}</p>

        <div class="section-bar">
          <span class="section-part">{{ multi ? '第二部分' : '第一部分' }}</span>
          <b>{{ multi ? '多选题' : '单选题' }}</b>
          <span class="section-rule">
            {{ multi ? '每题 2 分 · 可选多项' : '每题 1 分 · 单项选择' }}
          </span>
          <span class="section-count">{{ currentSectionPos }} / {{ currentSectionList.length }}</span>
        </div>

        <article v-if="current" :key="current.id" class="q-card card">
          <header class="q-head">
            <div class="q-badges">
              <span class="badge" :class="{ 'badge-accent': multi }">{{ multi ? '多选题' : '单选题' }}</span>
              <span class="badge diff-badge">
                难度
                <span class="dots">
                  <i v-for="n in 3" :key="n" :class="{ on: n <= current.difficulty }" />
                </span>
              </span>
            </div>
            <div class="q-head-right">
              <button
                class="fav-toggle"
                :class="{ on: isFavorite(current.id) }"
                :title="isFavorite(current.id) ? '取消收藏' : '收藏题目'"
                @click="toggleFavorite(current.id)"
              >
                <svg
                  viewBox="0 0 24 24"
                  :fill="isFavorite(current.id) ? 'currentColor' : 'none'"
                  stroke="currentColor"
                  stroke-width="1.7"
                  stroke-linejoin="round"
                >
                  <path d="m12 3 2.7 5.7 6.3.8-4.6 4.3 1.2 6.2-5.6-3-5.6 3 1.2-6.2L3 9.5l6.3-.8L12 3Z" />
                </svg>
              </button>
              <span class="q-no serif">No.{{ String(index + 1).padStart(2, '0') }}</span>
            </div>
          </header>

          <h2 class="stem">{{ current.stem }}</h2>

          <div class="options" role="group" aria-label="选项">
            <button
              v-for="(opt, i) in current.options"
              :key="i"
              class="opt"
              :class="{ selected: isPicked(letters[i]) }"
              @click="pick(letters[i])"
            >
              <span class="opt-key">{{ letters[i] }}</span>
              <span class="opt-text">{{ opt }}</span>
            </button>
          </div>

          <p class="run-note">
            {{ multi ? '多选题 · 每题 2 分 · 可选择多项' : '单选题 · 每题 1 分 · 选择后仍可更改' }} ·
            {{ savedText }}
          </p>
        </article>

        <div class="run-dock">
          <button class="btn btn-soft dock-btn" :disabled="index === 0" @click="go(index - 1)">上一题</button>
          <button class="dock-sheet" aria-label="打开答题卡" @click="sheetOpen = true">
            <span class="dock-num serif">{{ index + 1 }}</span>
            <span class="dock-label">答题卡<small>{{ answeredCount }} / {{ total }}</small></span>
          </button>
          <button v-if="index < total - 1" class="btn btn-primary dock-btn" @click="go(index + 1)">
            下一题
          </button>
          <button v-else class="btn btn-primary dock-btn" @click="askSubmit">交卷</button>
        </div>
      </div>
    </template>

    <div v-else-if="(phase === 'submitted' || phase === 'finished') && room" class="wrap class-wrap">
      <section class="final card">
        <p class="eyebrow">{{ phase === 'finished' ? '考试结束' : '已交卷' }}</p>
        <h1 class="serif">
          {{
            phase === 'finished'
              ? isHost && myMember?.status === 'absent'
                ? '本场考试已结束'
                : resultTitle
              : '等待考试结束…'
          }}
        </h1>
        <template v-if="!(isHost && myMember?.status === 'absent')">
          <div class="big-score serif">
            {{ resultScore }}<small>/{{ paperMax }}</small>
          </div>
          <p class="final-sub">
            单选 {{ myMember?.single_score ?? 0 }} / {{ room.paper.single.length }} ·
            多选 {{ myMember?.multi_score ?? 0 }} / {{ room.paper.multi.length * 2 }} ·
            答对 {{ myMember?.correct_count ?? 0 }} / {{ total || room.paper.single.length + room.paper.multi.length }} 题
          </p>
        </template>
        <p v-else class="final-sub">主持人本场未参加答题，成绩排名与导出文件已自动排除主持人。</p>
        <p v-if="phase === 'submitted'" class="final-note">
          主持人结束考试后会公布班级排名；现在可以先检查自己的得分。
        </p>
        <div class="final-actions">
          <button v-if="isHost && phase === 'submitted'" class="btn btn-primary" :disabled="busy" @click="confirmFinish = true">
            结束考试并公布排名
          </button>
          <button v-if="isHost && phase === 'finished'" class="btn btn-primary" :disabled="resultsLoading" @click="exportCsv">
            导出成绩 CSV
          </button>
          <button
            v-if="isHost && phase === 'finished'"
            class="btn danger-btn"
            @click="confirmDelete = true"
          >
            删除考试数据
          </button>
          <button class="btn btn-ghost" @click="openComments">
            查看评论{{ comments.length ? ` · ${comments.length}` : '' }}
          </button>
          <button class="btn btn-ghost" @click="leaveExam">
            {{ phase === 'finished' ? '返回班级考试' : '退出' }}
          </button>
        </div>
        <p v-if="error" class="error-text">{{ error }}</p>
      </section>

      <section v-if="results.length" class="ranking card">
        <header class="ranking-head">
          <div>
            <h2>{{ phase === 'finished' ? '班级排名' : '当前成绩' }}</h2>
            <p>{{ results.length }} 人 · 按总分、答对题数、用时排序</p>
          </div>
          <button v-if="isHost" class="btn btn-ghost btn-sm" :disabled="resultsLoading" @click="loadResults">
            刷新
          </button>
        </header>
        <div class="rank-table">
          <div class="rank-row rank-table-head">
            <span>排名</span>
            <span>昵称</span>
            <span>总分</span>
            <span>单选</span>
            <span>多选</span>
            <span>用时</span>
          </div>
          <div
            v-for="row in results"
            :key="row.user_id"
            class="rank-row"
            :class="{ me: row.is_me, absent: row.status !== 'submitted' }"
          >
            <span class="rank-no">{{ row.status === 'submitted' ? row.rank : '—' }}</span>
            <span class="rank-name">{{ row.nickname }}<em v-if="row.is_me">我</em></span>
            <span class="rank-score">{{ row.status === 'submitted' ? row.score : classExamMemberLabel(row.status) }}</span>
            <span>{{ row.status === 'submitted' ? row.single_score : '—' }}</span>
            <span>{{ row.status === 'submitted' ? row.multi_score : '—' }}</span>
            <span>{{ row.status === 'submitted' ? formatExamDuration(row.duration_seconds) : '—' }}</span>
          </div>
        </div>
        <p v-if="!isHost && phase === 'finished'" class="ranking-note">
          如需成绩表，请联系主持人导出。
        </p>
      </section>

      <section v-else-if="isHost && phase === 'finished'" class="ranking card empty-ranking">
        <p>暂无成绩数据。</p>
        <button class="btn btn-ghost btn-sm" @click="loadResults">重新加载</button>
      </section>
    </div>

    <transition name="fade">
      <div v-if="sheetOpen" class="sheet-mask" @click.self="sheetOpen = false">
        <div class="sheet card">
          <header class="sheet-head">
            <div>
              <b>答题卡</b>
              <span>{{ answeredCount }} / {{ total }} 已作答</span>
            </div>
            <button class="icon-btn" aria-label="关闭" @click="sheetOpen = false">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </header>
          <div class="sheet-groups">
            <section v-for="s in sheetSections" :key="s.key" class="sheet-group">
              <p class="sheet-group-label">
                <b>{{ s.label }}</b>
                <span>{{ s.list.length }} 题</span>
              </p>
              <div class="sheet-grid">
                <button
                  v-for="(q, i) in s.list"
                  :key="q.id"
                  class="sheet-cell"
                  :class="{
                    done: (answers[q.id]?.length ?? 0) > 0,
                    cur: s.offset + i === index,
                  }"
                  @click="jump(s.offset + i)"
                >
                  {{ s.offset + i + 1 }}
                </button>
              </div>
            </section>
          </div>
          <footer class="sheet-foot">
            <span class="sheet-tip">未作答 {{ unansweredCount }} 题</span>
            <button class="btn btn-ghost" @click="sheetOpen = false">继续答题</button>
            <button class="btn btn-primary" @click="askSubmit">交卷</button>
          </footer>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="confirmSubmit" class="sheet-mask" @click.self="confirmSubmit = false">
        <div class="confirm card">
          <h3>确认交卷？</h3>
          <p>
            已作答 {{ answeredCount }} / {{ total }} 题<template v-if="unansweredCount">，还有
            <b>{{ unansweredCount }}</b> 题未作答</template>。交卷后不能再修改答案。
          </p>
          <div class="confirm-actions">
            <button class="btn btn-ghost" @click="confirmSubmit = false">再检查一下</button>
            <button class="btn btn-primary" :disabled="busy" @click="doSubmit(false)">确认交卷</button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="confirmFinish" class="sheet-mask" @click.self="confirmFinish = false">
        <div class="confirm card">
          <h3>结束本场考试？</h3>
          <p>结束后所有未交卷成员会标记为未交卷，成绩与排名将立即锁定，不能再继续答题。</p>
          <div class="confirm-actions">
            <button class="btn btn-ghost" @click="confirmFinish = false">取消</button>
            <button class="btn btn-primary" :disabled="busy" @click="finishExam">确认结束</button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="confirmDelete" class="sheet-mask" @click.self="confirmDelete = false">
        <div class="confirm card">
          <h3>删除本场考试数据？</h3>
          <p>
            成员名单、成绩排名、答题记录和主持人评论都会被永久删除，无法恢复。
            建议先导出成绩 CSV；如果希望保留数据，直接取消即可。
          </p>
          <div class="confirm-actions">
            <button class="btn btn-ghost" @click="confirmDelete = false">保留数据</button>
            <button class="btn danger-btn" :disabled="busy" @click="deleteExam">
              {{ busy ? '删除中…' : '确认删除' }}
            </button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="commentsOpen" class="sheet-mask" @click.self="commentsOpen = false">
        <div class="comment-sheet card">
          <header class="sheet-head">
            <div>
              <b>主持人评论</b>
              <span>{{ comments.length }} 条 · 自动同步</span>
            </div>
            <button class="icon-btn" aria-label="关闭" @click="commentsOpen = false">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </button>
          </header>
          <div class="comment-list">
            <p v-if="!comments.length" class="comment-empty">
              {{ isHost ? '还没有评论，发布一条考试提醒吧。' : '主持人还没有发布评论。' }}
            </p>
            <div v-for="c in comments" :key="c.id" class="comment-item">
              <span class="comment-avatar">{{ c.nickname.slice(0, 1) }}</span>
              <div class="comment-body">
                <div class="comment-meta">
                  <b>{{ c.nickname }}</b>
                  <em v-if="c.is_host">主持人</em>
                  <span>{{ commentTime(c.created_at) }}</span>
                </div>
                <p>{{ c.content }}</p>
              </div>
            </div>
          </div>
          <div v-if="canComment" class="comment-compose">
            <input
              v-model="commentInput"
              class="input"
              maxlength="300"
              placeholder="发布考试提醒或评论…"
              @keyup.enter="sendComment"
            />
            <button
              class="btn btn-primary btn-sm"
              :disabled="commentBusy || !commentInput.trim()"
              @click="sendComment"
            >
              {{ commentBusy ? '发布中…' : '发布' }}
            </button>
          </div>
          <p v-else class="comment-readonly">
            {{
              room?.status === 'finished'
                ? '考试已结束，评论已关闭。'
                : '只有主持人可以发布评论。'
            }}
          </p>
          <p v-if="commentError" class="comment-error">{{ commentError }}</p>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="toast" class="class-toast">{{ toast }}</div>
    </transition>
  </main>
</template>

<style scoped>
.class-page {
  flex: 1;
  padding-bottom: 40px;
}

.class-wrap {
  max-width: 900px;
  padding-top: 30px;
}

.notice-card {
  max-width: 560px;
  margin: 40px auto;
  padding: 42px 38px;
  text-align: center;
}

.notice-mark,
.hero-mark {
  display: grid;
  place-items: center;
  width: 58px;
  height: 58px;
  margin: 0 auto 16px;
  border-radius: 16px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  color: var(--accent);
  font-size: 28px;
  font-weight: 700;
}

.notice-card h1 {
  font-size: 24px;
}

.notice-card p {
  margin: 12px 0 22px;
  font-size: 13.5px;
  line-height: 1.8;
  color: var(--text-2);
}

.notice-card .btn + .btn {
  margin-left: 8px;
}

.class-hero {
  padding: 38px 40px 32px;
  text-align: center;
}

.class-hero .hero-mark {
  margin-bottom: 14px;
}

.eyebrow {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.18em;
  color: var(--accent);
}

.class-hero h1 {
  margin-top: 8px;
  font-size: clamp(24px, 3.6vw, 32px);
  font-weight: 700;
}

.class-hero p:last-child {
  max-width: 600px;
  margin: 14px auto 0;
  font-size: 13.5px;
  line-height: 1.85;
  color: var(--text-2);
}

.lobby-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  margin-top: 16px;
}

.panel {
  padding: 24px 24px 22px;
}

.panel h2 {
  font-size: 17px;
  font-weight: 700;
}

.panel-sub {
  margin: 5px 0 18px;
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-2);
}

.panel .field + .field {
  margin-top: 14px;
}

.paper-preview {
  display: flex;
  gap: 6px;
  margin: 16px 0;
}

.paper-preview span {
  padding: 5px 9px;
  border-radius: 7px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  font-size: 11px;
  color: var(--text-2);
}

.panel .btn-block + .btn-block {
  margin-top: 9px;
}

.recent-exams {
  margin-top: 16px;
  padding: 18px 20px 14px;
}

.recent-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.recent-head h2 {
  font-size: 16px;
  font-weight: 700;
}

.recent-head p {
  margin-top: 3px;
  font-size: 11px;
  color: var(--muted);
}

.recent-list {
  margin-top: 12px;
  border-top: 1px solid var(--line);
}

.recent-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 11px 2px;
  border-bottom: 1px solid var(--line);
  text-align: left;
}

.recent-item:last-child {
  border-bottom: 0;
}

.recent-item:hover .recent-go {
  color: var(--accent);
}

.recent-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  line-height: 1.4;
}

.recent-main b {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
}

.recent-main small {
  font-size: 10.5px;
  color: var(--muted);
}

.recent-tag {
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: 5px;
  font-size: 9.5px;
  font-weight: 600;
  background: var(--surface-2);
  color: var(--muted);
}

.recent-tag.running {
  background: var(--accent-soft);
  color: var(--accent);
}

.recent-tag.waiting {
  background: color-mix(in srgb, var(--gold) 14%, var(--surface));
  color: var(--gold);
}

.recent-go {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  transition: color 0.15s;
}

.code-input {
  font-family: var(--font-display);
  font-size: 22px;
  font-weight: 700;
  letter-spacing: 0.28em;
  text-align: center;
  text-transform: uppercase;
}

.error-text {
  margin-top: 14px;
  font-size: 12.5px;
  color: var(--bad);
  text-align: center;
}

.run-error {
  margin: 0 0 10px;
  padding: 9px 14px;
  border-radius: 10px;
  background: var(--bad-soft);
  border: 1px solid var(--bad-line);
  text-align: left;
}

.waiting-card {
  max-width: 640px;
  margin: 0 auto;
  padding: 30px 32px 24px;
}

.waiting-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 18px;
}

.waiting-head h1 {
  margin-top: 5px;
  font-size: 25px;
  font-weight: 700;
}

.waiting-sub {
  margin-top: 7px;
  font-size: 12px;
  color: var(--muted);
}

.room-code {
  flex-shrink: 0;
  padding: 12px 16px;
  border-radius: 12px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  text-align: center;
}

.room-code small {
  display: block;
  font-size: 9.5px;
  letter-spacing: 0.16em;
  color: var(--muted);
}

.room-code b {
  display: block;
  margin-top: 3px;
  font-size: 24px;
  letter-spacing: 0.12em;
  color: var(--accent);
}

.waiting-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 9px;
  margin-top: 22px;
  padding-top: 18px;
  border-top: 1px dashed var(--line);
}

.waiting-actions .btn-primary {
  margin-left: auto;
}

.waiting-hint {
  margin-left: auto;
  font-size: 12px;
  color: var(--muted);
}

.member-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-top: 24px;
}

.member-head h2 {
  font-size: 15px;
  font-weight: 700;
}

.member-head span {
  font-size: 11px;
  color: var(--muted);
}

.member-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 11px;
}

.member-list li {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 12px;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}

.comment-preview {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  margin-top: 12px;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px dashed var(--accent-line);
  background: var(--accent-soft);
  text-align: left;
}

.cp-label {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 700;
  color: var(--accent);
}

.cp-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text-2);
}

.cp-go {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--accent);
}

.member-avatar {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 12px;
  font-weight: 700;
}

.member-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.member-role,
.member-me {
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 9.5px;
  font-weight: 600;
}

.member-role {
  background: var(--accent-soft);
  color: var(--accent);
}

.member-me {
  background: var(--surface-3);
  color: var(--muted);
}

.leave-link {
  display: block;
  margin: 18px auto 0;
  font-size: 12px;
  color: var(--muted);
}

.leave-link:hover {
  color: var(--text-2);
}

/* ---------- 答题中 ---------- */
.run-head {
  position: sticky;
  top: 64px;
  z-index: 30;
  padding: 12px 0 10px;
  background: var(--bg);
  background: color-mix(in srgb, var(--bg) 88%, transparent);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  border-bottom: 1px solid color-mix(in srgb, var(--line) 70%, transparent);
}

.run-head-in {
  display: flex;
  align-items: center;
  gap: 12px;
}

.run-exit {
  flex-shrink: 0;
}

.run-exit svg {
  width: 15px;
  height: 15px;
}

.run-title {
  display: flex;
  align-items: baseline;
  gap: 9px;
  flex: 1;
  min-width: 0;
}

.run-title b {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
  font-weight: 600;
}

.run-title span {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.run-timer {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
}

.run-timer.urgent {
  color: var(--bad);
  font-weight: 700;
}

.run-timer svg {
  width: 15px;
  height: 15px;
}

.run-submitted {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.comment-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 30px;
  padding: 0 7px;
  flex-shrink: 0;
  border-radius: 8px;
  color: var(--muted);
  transition: background-color 0.15s, color 0.15s;
}

.comment-btn:hover,
.comment-btn.has {
  background: var(--accent-soft);
  color: var(--accent);
}

.comment-btn svg {
  width: 17px;
  height: 17px;
}

.comment-btn span {
  font-size: 10px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.run-track {
  margin-top: 10px;
  height: 3px;
  border: 0;
  background: var(--surface-3);
}

.run-end {
  flex-shrink: 0;
}

.run-body {
  padding-top: 24px;
  max-width: 820px;
  padding-bottom: 12px;
}

.restore-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  padding: 9px 14px;
  border-radius: 10px;
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  font-size: 12px;
  color: var(--accent);
}

.restore-bar button {
  flex-shrink: 0;
  font-size: 12px;
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 2px;
}

.section-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  padding: 10px 16px;
  border-radius: 12px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}

.section-part {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--accent);
}

.section-bar b {
  flex-shrink: 0;
  font-size: 13px;
  font-weight: 600;
}

.section-rule {
  min-width: 0;
  font-size: 11.5px;
  color: var(--muted);
}

.section-count {
  flex-shrink: 0;
  margin-left: auto;
  font-size: 11.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.q-card {
  padding: 32px 38px 26px;
  animation: rise 0.3s var(--ease) both;
}

@keyframes rise {
  from {
    opacity: 0;
    transform: translateY(10px);
  }
}

.q-head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 20px;
}

.q-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.diff-badge .dots {
  display: inline-flex;
  gap: 2.5px;
  margin-left: 2px;
}

.diff-badge .dots i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--line-strong);
}

.diff-badge .dots i.on {
  background: var(--gold);
}

.q-head-right {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
  flex-shrink: 0;
}

.fav-toggle {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  color: var(--muted);
}

.fav-toggle svg {
  width: 17px;
  height: 17px;
}

.fav-toggle:hover,
.fav-toggle.on {
  color: var(--gold);
  background: color-mix(in srgb, var(--gold) 10%, transparent);
}

.q-no {
  font-size: 14px;
  font-weight: 700;
  color: var(--muted);
}

.stem {
  margin-bottom: 24px;
  font-size: 17px;
  line-height: 1.9;
  font-weight: 600;
}

.options {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.opt {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
  padding: 13px 16px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  text-align: left;
  transition: border-color 0.15s, background-color 0.15s;
}

.opt:hover {
  border-color: var(--accent-line);
}

.opt.selected {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.opt-key {
  display: grid;
  place-items: center;
  width: 27px;
  height: 27px;
  flex-shrink: 0;
  border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--line);
  font-size: 12.5px;
  font-weight: 700;
  color: var(--text-2);
}

.opt.selected .opt-key {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-contrast);
}

.opt-text {
  flex: 1;
  padding-top: 2px;
  font-size: 14.5px;
  line-height: 1.65;
}

.run-note {
  margin-top: 20px;
  padding-top: 14px;
  border-top: 1px dashed var(--line);
  font-size: 11.5px;
  color: var(--muted);
}

.run-dock {
  position: sticky;
  bottom: 12px;
  z-index: 25;
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 18px;
  padding: 10px;
  border-radius: 16px;
  border: 1px solid var(--line);
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  box-shadow: var(--shadow);
}

.dock-btn {
  flex: 1;
  height: 46px;
}

.dock-sheet {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 108px;
  height: 46px;
  padding: 0 12px;
  border-radius: 11px;
  background: var(--surface-2);
  border: 1px solid var(--line);
}

.dock-num {
  font-size: 18px;
  font-weight: 700;
  color: var(--accent);
}

.dock-label {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  line-height: 1.2;
  font-size: 11px;
  color: var(--text-2);
}

.dock-label small {
  font-size: 9.5px;
  color: var(--muted);
}

/* ---------- 结果 ---------- */
.final {
  max-width: 640px;
  margin: 0 auto;
  padding: 38px 34px 30px;
  text-align: center;
}

.final h1 {
  margin-top: 8px;
  font-size: 24px;
  font-weight: 700;
}

.big-score {
  margin-top: 22px;
  font-size: 60px;
  font-weight: 700;
  line-height: 1;
  color: var(--accent);
}

.big-score small {
  font-size: 20px;
  font-weight: 500;
  color: var(--muted);
}

.final-sub {
  margin-top: 12px;
  font-size: 13px;
  line-height: 1.8;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}

.final-note {
  margin-top: 12px;
  font-size: 11.5px;
  color: var(--muted);
}

.final-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 24px;
}

.ranking {
  margin-top: 16px;
  padding: 22px 24px 18px;
}

.ranking-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.ranking-head h2 {
  font-size: 18px;
  font-weight: 700;
}

.ranking-head p {
  margin-top: 3px;
  font-size: 11px;
  color: var(--muted);
}

.rank-table {
  margin-top: 15px;
  border-top: 1px solid var(--line);
}

.rank-row {
  display: grid;
  grid-template-columns: 46px minmax(0, 1fr) 64px 56px 56px 70px;
  align-items: center;
  gap: 8px;
  padding: 10px 6px;
  border-bottom: 1px solid var(--line);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
}

.rank-table-head {
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--muted);
}

.rank-row.me {
  background: var(--accent-soft);
}

.rank-row.absent {
  color: var(--muted);
}

.rank-no {
  font-family: var(--font-display);
  font-size: 15px;
  font-weight: 700;
  color: var(--accent);
}

.rank-row.absent .rank-no {
  color: var(--muted);
}

.rank-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}

.rank-name em {
  margin-left: 6px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--accent);
  color: var(--accent-contrast);
  font-size: 9px;
  font-style: normal;
}

.rank-score {
  font-weight: 700;
  color: var(--accent);
}

.rank-row.absent .rank-score {
  font-weight: 500;
  color: var(--muted);
}

.ranking-note {
  margin-top: 12px;
  font-size: 11.5px;
  color: var(--muted);
  text-align: center;
}

.empty-ranking {
  text-align: center;
}

.empty-ranking p {
  margin-bottom: 12px;
  font-size: 12.5px;
  color: var(--muted);
}

/* ---------- 弹层 ---------- */
.sheet-mask {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(10, 8, 6, 0.45);
  backdrop-filter: blur(4px);
}

.sheet {
  display: flex;
  flex-direction: column;
  width: min(560px, 100%);
  max-height: min(84vh, 720px);
  padding: 20px;
  animation: rise 0.22s var(--ease) both;
}

.sheet-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--line);
}

.sheet-head b {
  display: block;
  font-size: 16px;
}

.sheet-head span {
  font-size: 12px;
  color: var(--muted);
}

.sheet-groups {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.sheet-group-label {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 2px 8px;
  font-size: 11.5px;
  color: var(--muted);
}

.sheet-group-label b {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
}

.sheet-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(42px, 1fr));
  gap: 8px;
  padding: 2px 2px 8px;
}

.sheet-cell {
  height: 40px;
  border-radius: 9px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 12.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.sheet-cell:hover {
  border-color: var(--accent-line);
}

.sheet-cell.done {
  background: var(--accent-soft);
  border-color: var(--accent-line);
  color: var(--accent);
}

.sheet-cell.cur {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
  color: var(--text);
}

.sheet-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
}

.sheet-tip {
  flex: 1;
  font-size: 11.5px;
  color: var(--muted);
}

.confirm {
  width: min(400px, 100%);
  padding: 26px;
  animation: rise 0.22s var(--ease) both;
}

.confirm h3 {
  font-size: 18px;
  font-weight: 700;
}

.confirm p {
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.75;
  color: var(--text-2);
}

.confirm p b {
  color: var(--accent);
}

.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 22px;
}

.danger-btn {
  border: 1px solid var(--bad-line);
  background: var(--bad-soft);
  color: var(--bad);
}

.danger-btn:hover:not(:disabled) {
  border-color: var(--bad);
  background: color-mix(in srgb, var(--bad) 16%, var(--surface));
}

.class-toast {
  position: fixed;
  left: 50%;
  bottom: max(24px, env(safe-area-inset-bottom));
  z-index: 95;
  padding: 10px 18px;
  border-radius: 10px;
  background: var(--text);
  color: var(--bg);
  font-size: 12.5px;
  transform: translateX(-50%);
  box-shadow: var(--shadow);
}

.comment-sheet {
  display: flex;
  flex-direction: column;
  width: min(520px, 100%);
  max-height: min(82vh, 680px);
  padding: 20px;
  animation: rise 0.22s var(--ease) both;
}

.comment-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 2px;
}

.comment-empty {
  padding: 36px 0;
  text-align: center;
  font-size: 12.5px;
  color: var(--muted);
}

.comment-item {
  display: flex;
  gap: 10px;
  padding: 11px 0;
  border-bottom: 1px dashed var(--line);
}

.comment-item:last-child {
  border-bottom: 0;
}

.comment-avatar {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  flex-shrink: 0;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 12px;
  font-weight: 700;
}

.comment-body {
  flex: 1;
  min-width: 0;
}

.comment-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  color: var(--muted);
}

.comment-meta b {
  font-size: 12px;
  color: var(--text-2);
}

.comment-meta em {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 9px;
  font-style: normal;
  font-weight: 600;
}

.comment-meta span {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

.comment-body p {
  margin-top: 4px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--text);
  white-space: pre-wrap;
  word-break: break-word;
}

.comment-compose {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
}

.comment-compose .input {
  height: 38px;
  font-size: 13px;
}

.comment-compose .btn {
  flex-shrink: 0;
}

.comment-readonly {
  padding-top: 13px;
  border-top: 1px solid var(--line);
  text-align: center;
  font-size: 11.5px;
  color: var(--muted);
}

.comment-error {
  margin-top: 8px;
  text-align: center;
  font-size: 11.5px;
  color: var(--bad);
}

/* ---------- 响应式 ---------- */
@media (max-width: 700px) {
  .lobby-grid {
    grid-template-columns: 1fr;
  }

  .class-wrap {
    padding-top: 18px;
  }

  .class-hero {
    padding: 28px 20px 24px;
  }

  .waiting-card {
    padding: 22px 18px 20px;
  }

  .waiting-head {
    flex-direction: column;
    gap: 14px;
  }

  .room-code {
    align-self: flex-start;
  }

  .member-head {
    flex-direction: column;
    gap: 3px;
  }

  .run-head {
    top: 58px;
    padding: 9px 0 8px;
  }

  .run-exit {
    width: 34px;
    padding: 0;
  }

  .run-exit span {
    display: none;
  }

  .run-body {
    padding-top: 16px;
  }

  .run-submitted {
    display: none;
  }

  .section-bar {
    flex-wrap: wrap;
    gap: 4px 8px;
    padding: 9px 12px;
  }

  .section-rule {
    width: 100%;
    order: 3;
  }

  .section-count {
    order: 2;
  }

  .q-card {
    padding: 20px 16px 18px;
    border-radius: 16px;
  }

  .stem {
    font-size: 15.5px;
    line-height: 1.85;
    margin-bottom: 18px;
  }

  .opt {
    padding: 11px 12px;
    gap: 10px;
    border-radius: 11px;
  }

  .opt-key {
    width: 25px;
    height: 25px;
    border-radius: 7px;
    font-size: 12.5px;
  }

  .opt-text {
    font-size: 14px;
  }

  .run-dock {
    bottom: 8px;
    gap: 8px;
    padding: 8px;
  }

  .dock-btn {
    height: 44px;
    padding: 0 10px;
  }

  .dock-sheet {
    min-width: 66px;
    height: 44px;
    padding: 0 9px;
  }

  .sheet-mask {
    align-items: flex-end;
    padding: 12px;
  }

  .sheet {
    max-height: 84vh;
    padding: 16px;
    border-radius: 20px;
  }

  .comment-sheet {
    max-height: 84vh;
    padding: 16px;
    border-radius: 20px;
  }

  .sheet-grid {
    grid-template-columns: repeat(auto-fill, minmax(38px, 1fr));
    gap: 7px;
    padding: 2px 0 8px;
  }

  .sheet-foot {
    flex-wrap: wrap;
  }

  .sheet-tip {
    width: 100%;
    flex: none;
    order: -1;
    margin-bottom: 2px;
  }

  .final {
    padding: 30px 18px 24px;
  }

  .big-score {
    font-size: 52px;
  }

  .ranking {
    padding: 18px 14px 12px;
  }

  .rank-row {
    grid-template-columns: 38px minmax(0, 1fr) 56px 58px;
  }

  .rank-row > :nth-child(4),
  .rank-row > :nth-child(5) {
    display: none;
  }
}
</style>
