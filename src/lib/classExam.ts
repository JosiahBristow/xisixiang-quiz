import { supabase } from './supabase'
import type { ExamPaper } from './examPaper'
import { formatExamDuration } from './examPaper'

export type ClassExamStatus = 'waiting' | 'running' | 'finished' | 'cancelled'
export type ClassExamMemberStatus = 'joined' | 'running' | 'submitted' | 'absent'

export interface ClassExamMember {
  user_id: string
  nickname: string
  role: 'host' | 'member'
  status: ClassExamMemberStatus
  score: number | null
  single_score: number | null
  multi_score: number | null
  correct_count: number | null
  duration_seconds: number | null
  submitted_at: string | null
  is_me?: boolean
}

export interface ClassExamMe extends ClassExamMember {
  answers: Record<string, string[]>
  started_at: string | null
}

export interface ClassExamRoom {
  id: string
  code: string
  title: string
  host_id: string
  host_nickname: string
  status: ClassExamStatus
  paper: ExamPaper
  seed: number
  duration_seconds: number
  started_at: string | null
  ends_at: string | null
  finished_at: string | null
  server_now: string
  members: ClassExamMember[]
  me: ClassExamMe
}

export interface ClassExamResult {
  rank: number
  user_id: string
  nickname: string
  score: number
  single_score: number
  multi_score: number
  correct_count: number
  duration_seconds: number
  submitted_at: string | null
  status: ClassExamMemberStatus
  is_me: boolean
}

export interface ClassExamComment {
  id: number
  user_id: string
  nickname: string
  content: string
  created_at: string
  is_host: boolean
}

export interface ClassExamRecent {
  code: string
  title: string
  host_id: string
  role: 'host' | 'member'
  status: ClassExamStatus
  member_status: ClassExamMemberStatus
  created_at: string
  ends_at: string | null
}

function requireClient() {
  if (!supabase) throw new Error('班级考试需要登录后使用')
  return supabase
}

function messageOf(error: { message?: string } | null, rpc?: string): string {
  const message = error?.message ?? ''
  if (/PGRST202|Could not find the function|schema cache|does not exist/i.test(message)) {
    if (rpc?.includes('comment')) {
      return '评论功能尚未初始化，请先在 Supabase 执行 0014_class_exam_comments.sql'
    }
    if (rpc === 'class_exam_delete') {
      return '删除功能尚未初始化，请先在 Supabase 执行 0015_class_exam_delete.sql'
    }
    return '班级考试数据表尚未初始化，请先执行 0013_class_exams.sql'
  }
  if (/jwt|auth|登录/i.test(message)) return '登录状态已失效，请重新登录'
  if (/考试|班级|成员|交卷|开始|结束/.test(message)) return message
  if (/duplicate|unique/i.test(message)) return '操作重复，请刷新后重试'
  return '网络异常，请稍后重试'
}

async function callRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const client = requireClient()
  const { data, error } = await client.rpc(name, args)
  if (error) throw new Error(messageOf(error, name))
  return data as T
}

export function normalizeCode(code: string): string {
  return code.trim().toUpperCase().slice(0, 5)
}

export function createClassExam(
  title: string,
  durationSeconds: number,
  paper: ExamPaper,
): Promise<ClassExamRoom> {
  return callRpc<ClassExamRoom>('class_exam_create', {
    p_title: title,
    p_duration_seconds: durationSeconds,
    p_paper: paper,
  })
}

export function joinClassExam(code: string): Promise<ClassExamRoom> {
  return callRpc<ClassExamRoom>('class_exam_join', { p_code: normalizeCode(code) })
}

export function getClassExam(code: string): Promise<ClassExamRoom> {
  return callRpc<ClassExamRoom>('class_exam_get', { p_code: normalizeCode(code) })
}

export function startClassExam(code: string): Promise<ClassExamRoom> {
  return callRpc<ClassExamRoom>('class_exam_start', { p_code: normalizeCode(code) })
}

export async function saveClassExamAnswers(
  code: string,
  answers: Record<string, string[]>,
): Promise<void> {
  await callRpc<null>('class_exam_save_answers', {
    p_code: normalizeCode(code),
    p_answers: answers,
  })
}

export function submitClassExam(
  code: string,
  answers: Record<string, string[]>,
  score: {
    score: number
    singleScore: number
    multiScore: number
    correctCount: number
  },
): Promise<ClassExamRoom> {
  return callRpc<ClassExamRoom>('class_exam_submit', {
    p_code: normalizeCode(code),
    p_answers: answers,
    p_score: score.score,
    p_single_score: score.singleScore,
    p_multi_score: score.multiScore,
    p_correct_count: score.correctCount,
  })
}

export function finishClassExam(code: string): Promise<ClassExamRoom> {
  return callRpc<ClassExamRoom>('class_exam_finish', { p_code: normalizeCode(code) })
}

export function cancelClassExam(code: string): Promise<ClassExamRoom> {
  return callRpc<ClassExamRoom>('class_exam_cancel', { p_code: normalizeCode(code) })
}

export async function leaveClassExam(code: string): Promise<void> {
  await callRpc<null>('class_exam_leave', { p_code: normalizeCode(code) })
}

export function fetchClassExamResults(code: string): Promise<ClassExamResult[]> {
  return callRpc<ClassExamResult[]>('class_exam_results', { p_code: normalizeCode(code) })
}

export function fetchClassExamComments(code: string): Promise<ClassExamComment[]> {
  return callRpc<ClassExamComment[]>('class_exam_comments_get', {
    p_code: normalizeCode(code),
  })
}

export function createClassExamComment(
  code: string,
  content: string,
): Promise<ClassExamComment> {
  return callRpc<ClassExamComment>('class_exam_comment_create', {
    p_code: normalizeCode(code),
    p_content: content,
  })
}

export async function deleteClassExam(code: string): Promise<void> {
  await callRpc<null>('class_exam_delete', { p_code: normalizeCode(code) })
}

export function fetchRecentClassExams(limit = 8): Promise<ClassExamRecent[]> {
  return callRpc<ClassExamRecent[]>('class_exam_my_recent', { p_limit: limit })
}

export function classExamMemberLabel(status: ClassExamMemberStatus): string {
  if (status === 'submitted') return '已交卷'
  if (status === 'running') return '答题中'
  if (status === 'absent') return '未交卷'
  return '已加入'
}

function csvCell(value: string | number): string {
  const text = String(value)
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function localTime(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 导出成绩排名 CSV，带 BOM 以便 Excel 正确识别中文 */
export function downloadClassExamCsv(room: ClassExamRoom, results: ClassExamResult[]): void {
  const header = [
    '排名',
    '昵称',
    '总分',
    '单选得分',
    '多选得分',
    '答对题数',
    '用时',
    '交卷时间',
    '状态',
  ]
  const lines = results.map((row) =>
    [
      row.status === 'submitted' ? row.rank : '',
      row.nickname,
      row.status === 'submitted' ? row.score : '',
      row.status === 'submitted' ? row.single_score : '',
      row.status === 'submitted' ? row.multi_score : '',
      row.status === 'submitted' ? row.correct_count : '',
      row.status === 'submitted' ? formatExamDuration(row.duration_seconds) : '',
      row.status === 'submitted' ? localTime(row.submitted_at) : '',
      classExamMemberLabel(row.status),
    ]
      .map(csvCell)
      .join(','),
  )
  const csv = `\ufeff${[header.join(','), ...lines].join('\r\n')}\r\n`
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  const stamp = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  link.href = url
  link.download = `${(room.title || '班级考试').replace(/[\\/:*?"<>|]/g, '_')}-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.csv`
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
