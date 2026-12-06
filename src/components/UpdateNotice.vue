<script setup lang="ts">
import { ref } from 'vue'
import { reloadForUpdate, updateAvailable } from '../lib/update'

const dismissed = ref(false)
</script>

<template>
  <transition name="notice-pop">
    <div
      v-if="updateAvailable && !dismissed"
      class="update-notice card"
      role="status"
      aria-live="polite"
    >
      <span class="notice-dot" />
      <div class="notice-text">
        <b>有新版本可用</b>
        <small>刷新后即可使用最新的题库与功能</small>
      </div>
      <button class="btn btn-primary btn-sm" @click="reloadForUpdate">立即更新</button>
      <button class="notice-close" aria-label="稍后更新" @click="dismissed = true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  </transition>
</template>

<style scoped>
.update-notice {
  position: fixed;
  left: 50%;
  bottom: max(24px, env(safe-area-inset-bottom));
  z-index: 70;
  display: flex;
  align-items: center;
  gap: 12px;
  width: min(430px, calc(100vw - 32px));
  padding: 12px 12px 12px 16px;
  transform: translateX(-50%);
  border-color: var(--accent-line);
  box-shadow: 0 24px 50px -20px rgba(0, 0, 0, 0.45);
}

.notice-dot {
  width: 9px;
  height: 9px;
  flex-shrink: 0;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 0 4px var(--accent-soft);
}

.notice-text {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  line-height: 1.35;
}

.notice-text b {
  font-size: 13.5px;
  font-weight: 600;
}

.notice-text small {
  font-size: 11.5px;
  color: var(--text-2);
}

.notice-close {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  border-radius: 8px;
  color: var(--muted);
  transition: background-color 0.16s var(--ease), color 0.16s var(--ease);
}

.notice-close:hover {
  background: var(--surface-2);
  color: var(--text);
}

.notice-close svg {
  width: 15px;
  height: 15px;
}

.notice-pop-enter-active,
.notice-pop-leave-active {
  transition: opacity 0.28s var(--ease), transform 0.28s var(--ease);
}

.notice-pop-enter-from,
.notice-pop-leave-to {
  opacity: 0;
  transform: translate(-50%, 18px);
}
</style>
