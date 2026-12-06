import { ref } from 'vue'

const CHECK_INTERVAL = 60_000

/** 线上 index.html 的版本号与当前页面不一致时置为 true */
export const updateAvailable = ref(false)

let timer: ReturnType<typeof setInterval> | null = null
let checking = false

function currentBuildId(): string {
  return (
    document.querySelector<HTMLMetaElement>('meta[name="app-build"]')?.content.trim() ?? ''
  )
}

function remoteBuildId(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  return doc.querySelector<HTMLMetaElement>('meta[name="app-build"]')?.content.trim() ?? ''
}

export async function checkForUpdate(): Promise<void> {
  if (updateAvailable.value || checking) return
  const current = currentBuildId()
  if (!current) return
  checking = true
  try {
    const url = new URL('./index.html', window.location.href)
    // 加上时间戳绕过 GitHub Pages 的 HTML 缓存
    url.searchParams.set('t', String(Date.now()))
    const res = await fetch(url.toString(), { cache: 'no-store' })
    if (!res.ok) return
    const latest = remoteBuildId(await res.text())
    if (latest && latest !== current) updateAvailable.value = true
  } catch {
    /* 离线或网络异常时忽略，下次再检查 */
  } finally {
    checking = false
  }
}

/** 启动轮询，返回清理函数 */
export function startUpdateCheck(): () => void {
  void checkForUpdate()
  timer = setInterval(() => void checkForUpdate(), CHECK_INTERVAL)
  const onVisible = () => {
    if (document.visibilityState === 'visible') void checkForUpdate()
  }
  const onFocus = () => void checkForUpdate()
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', onFocus)
  return () => {
    if (timer) clearInterval(timer)
    timer = null
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', onFocus)
  }
}

export function reloadForUpdate(): void {
  window.location.reload()
}
