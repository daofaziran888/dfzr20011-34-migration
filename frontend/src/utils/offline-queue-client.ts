/**
 * 浏览器端离线队列单例：IndexedDB 新队列 + localStorage 兼容回滚。
 * 工作台与入口统一走这里；未升级老页面仍用 utils/offline-queue.ts 写旧格式，
 * 本模块启动与同步时会把旧格式存量继续迁入。
 */
import { request } from '@/api/client'
import { createIdbStore } from './offline-queue-idb'
import {
  OfflineQueueManager,
} from './offline-queue-v2'
import type {
  EnqueueInput,
  QueueEntryV2,
  SyncReceipt,
  SyncResponse,
  SyncResult,
  SyncTransport,
} from './offline-queue-v2'

function normalizeReceipt(raw: Record<string, unknown>): SyncReceipt {
  return {
    cred: (raw.cred as string | null) ?? null,
    result: (raw.result as SyncReceipt['result']) ?? 'unknown',
    entryId: (raw.entry_id as number | null) ?? null,
    regNo: (raw.reg_no as string) ?? '',
    module: (raw.module as string) ?? '',
  }
}

function normalizeResponse(raw: Record<string, unknown>): SyncResponse {
  const receipts = Array.isArray(raw.receipts)
    ? (raw.receipts as Record<string, unknown>[]).map(normalizeReceipt)
    : undefined
  return {
    synced: Number(raw.synced ?? 0),
    failed: Number(raw.failed ?? 0),
    accepted: Number(raw.accepted ?? 0),
    duplicated: Number(raw.duplicated ?? 0),
    errors: Array.isArray(raw.errors) ? (raw.errors as string[]) : [],
    receipts,
  }
}

const httpTransport: SyncTransport = {
  async submit(batch) {
    const response = await request('/api/offline/sync', {
      method: 'POST',
      body: JSON.stringify({ batch }),
    })
    const raw = (await response.json()) as Record<string, unknown>
    return normalizeResponse(raw)
  },
  async check(creds) {
    const response = await request('/api/offline/ack', {
      method: 'POST',
      body: JSON.stringify({ creds }),
    })
    const raw = (await response.json()) as { receipts?: Record<string, unknown>[] }
    return { receipts: (raw.receipts ?? []).map(normalizeReceipt) }
  },
}

let managerPromise: Promise<OfflineQueueManager> | null = null

/** 队列管理器单例：首次调用时完成 IndexedDB 迁移或回滚兼容版 */
export function getOfflineQueueManager(): Promise<OfflineQueueManager> {
  if (!managerPromise) {
    const manager = new OfflineQueueManager({
      kv: window.localStorage,
      createStore: createIdbStore,
      transport: httpTransport,
    })
    managerPromise = manager.init().then(() => manager)
  }
  return managerPromise
}

export async function initOfflineQueue(): Promise<'idb' | 'legacy'> {
  const manager = await getOfflineQueueManager()
  return manager.mode
}

export async function enqueueOfflineV2(input: EnqueueInput): Promise<QueueEntryV2> {
  const manager = await getOfflineQueueManager()
  return manager.enqueue(input)
}

export async function countPendingOffline(): Promise<number> {
  const manager = await getOfflineQueueManager()
  return manager.pendingCount()
}

export async function syncOfflineQueueV2(): Promise<SyncResult> {
  const manager = await getOfflineQueueManager()
  return manager.sync()
}

export async function getQueueMode(): Promise<'idb' | 'legacy'> {
  const manager = await getOfflineQueueManager()
  return manager.mode
}

/** 监听网络状态变化，恢复在线时自动同步离线队列 */
export function setupAutoSync(): void {
  if (typeof window === 'undefined') return

  const handleOnline = () => {
    void countPendingOffline().then((pending) => {
      if (pending > 0) {
        console.log(`[离线同步] 恢复在线，尝试同步 ${pending} 条数据`)
        void syncOfflineQueueV2()
      }
    })
  }

  window.addEventListener('online', handleOnline)
  window.addEventListener('offline', () => {
    console.log('[离线同步] 网络已断开，数据将暂存本地')
  })
}
