import { createApp } from 'vue'

import App from './App.vue'
import router from './router'
import './styles/global.css'
import { initOfflineQueue, setupAutoSync } from './utils/offline-queue-client'

const app = createApp(App)
app.use(router)
app.mount('#app')

// 注册 PWA Service Worker
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    // 静默失败，非关键功能
  })
}

// 启动离线队列：IndexedDB 迁移（失败自动回滚兼容版）+ 在线自动同步
void initOfflineQueue()
setupAutoSync()