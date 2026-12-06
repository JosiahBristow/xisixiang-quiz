import type { Question } from '../types'
import { allQuestions, questionById, sameAnswer } from './bank'

/** 班级考试统一使用标准卷：20 道单选 + 10 道多选 */
export const PAPER_SINGLE_COUNT = 20
export const PAPER_MULTI_COUNT = 10
export const SINGLE_POINTS = 1
export const MULTI_POINTS = 2

export interface ExamPaper {
  single: string[]
  multi: string[]
}

export interface ExamScore {
  score: number
  maxScore: number
  singleScore: number
  multiScore: number
  singleMax: number
  multiMax: number
  correct: number
  wrong: number
  skipped: number
  correctCount: number
}

/** 固定种子的伪随机数，保证同一场考试所有客户端抽到同一套题 */
function seededRandom(seed: number): () => number {
  let state = (seed >>> 0) || 1
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function seededShuffle<T>(list: T[], rand: () => number): T[] {
  const arr = [...list]
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

export function randomExamSeed(): number {
  return Math.floor(Math.random() * 2_000_000_000)
}

export function createExamPaper(seed: number): ExamPaper {
  const rand = seededRandom(seed)
  const singles = seededShuffle(
    allQuestions.filter((q) => q.type === 'single'),
    rand,
  )
  const multis = seededShuffle(
    allQuestions.filter((q) => q.type === 'multi'),
    rand,
  )
  return {
    single: singles.slice(0, Math.min(PAPER_SINGLE_COUNT, singles.length)).map((q) => q.id),
    multi: multis.slice(0, Math.min(PAPER_MULTI_COUNT, multis.length)).map((q) => q.id),
  }
}

export function resolveExamPaper(paper: ExamPaper): Question[] {
  return [...paper.single, ...paper.multi]
    .map((id) => questionById.get(id))
    .filter((q): q is Question => Boolean(q))
}

export function examPaperMaxScore(paper: ExamPaper): number {
  return paper.single.length * SINGLE_POINTS + paper.multi.length * MULTI_POINTS
}

export function scoreExam(
  questions: Question[],
  answers: Record<string, string[]>,
): ExamScore {
  let correct = 0
  let wrong = 0
  let skipped = 0
  let singleScore = 0
  let multiScore = 0

  for (const q of questions) {
    const picked = answers[q.id] ?? []
    if (!picked.length) {
      skipped++
      continue
    }
    if (!sameAnswer(picked, q.answer)) {
      wrong++
      continue
    }
    correct++
    if (q.type === 'multi') multiScore += MULTI_POINTS
    else singleScore += SINGLE_POINTS
  }

  return {
    score: singleScore + multiScore,
    maxScore: questions.length
      ? questions.reduce(
          (sum, q) => sum + (q.type === 'multi' ? MULTI_POINTS : SINGLE_POINTS),
          0,
        )
      : 0,
    singleScore,
    multiScore,
    singleMax: questions.filter((q) => q.type === 'single').length * SINGLE_POINTS,
    multiMax: questions.filter((q) => q.type === 'multi').length * MULTI_POINTS,
    correct,
    wrong,
    skipped,
    correctCount: correct,
  }
}

export function formatExamDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(r).padStart(2, '0')
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}
