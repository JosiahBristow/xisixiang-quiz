<script setup lang="ts">
import { onBeforeUnmount, onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import AppHeader from './components/AppHeader.vue'
import AuthModal from './components/AuthModal.vue'
import AchievementToast from './components/AchievementToast.vue'
import UpdateNotice from './components/UpdateNotice.vue'
import BottomNav from './components/BottomNav.vue'
import SideNav from './components/SideNav.vue'
import { auth, initAuth } from './stores/auth'
import { settings } from './stores/settings'
import { ui } from './stores/ui'
import { startAutoSync } from './lib/sync'
import { startUpdateCheck } from './lib/update'

const route = useRoute()

let stopUpdateCheck: (() => void) | null = null

// 密码重置链接回来时自动打开设置新密码弹窗
watch(
  () => auth.recovery,
  (v) => {
    if (v) ui.authOpen = true
  },
)

onMounted(async () => {
  await initAuth()
  startAutoSync()
  stopUpdateCheck = startUpdateCheck()
})

onBeforeUnmount(() => {
  stopUpdateCheck?.()
  stopUpdateCheck = null
})
</script>

<template>
  <SideNav v-if="settings.layout === 'douyin'" />
  <AppHeader />
  <router-view v-slot="{ Component }">
    <transition name="fade" mode="out-in">
      <component :is="Component" :key="route.fullPath" />
    </transition>
  </router-view>
  <BottomNav />
  <AuthModal v-if="ui.authOpen" @close="ui.authOpen = false" />
  <AchievementToast />
  <UpdateNotice />
</template>
