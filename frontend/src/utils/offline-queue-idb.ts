/**
 * IndexedDB 版队列库：新版离线队列的浏览器存储实现。
 * 打开失败（老浏览器、隐私模式）时抛出异常，由队列管理器回滚到兼容版。
 */
import type { QueueEntryV2, QueueStore } from './offline-queue-v2'

const DB_NAME = 'watershed_patrol_offline_db'
const DB_VERSION = 1
const QUEUE_STORE = 'queue_v2'

function asPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 请求失败'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'))
  })
}

class IdbQueueStore implements QueueStore {
  private db: IDBDatabase | null = null

  private open(): Promise<IDBDatabase> {
    if (this.db) return Promise.resolve(this.db)
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(QUEUE_STORE)) {
          db.createObjectStore(QUEUE_STORE, { keyPath: 'id' })
        }
      }
      req.onsuccess = () => {
        this.db = req.result
        resolve(req.result)
      }
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'))
      req.onblocked = () => reject(new Error('IndexedDB 被其他页面占用'))
    })
  }

  async loadAll(): Promise<QueueEntryV2[]> {
    const db = await this.open()
    const tx = db.transaction(QUEUE_STORE, 'readonly')
    const all = await asPromise(tx.objectStore(QUEUE_STORE).getAll())
    return all as QueueEntryV2[]
  }

  async put(entry: QueueEntryV2): Promise<void> {
    const db = await this.open()
    const tx = db.transaction(QUEUE_STORE, 'readwrite')
    tx.objectStore(QUEUE_STORE).put(entry)
    await txDone(tx)
  }

  async bulkPut(entries: QueueEntryV2[]): Promise<void> {
    if (!entries.length) return
    const db = await this.open()
    const tx = db.transaction(QUEUE_STORE, 'readwrite')
    const store = tx.objectStore(QUEUE_STORE)
    for (const entry of entries) store.put(entry)
    await txDone(tx)
  }
}

/** 创建 IndexedDB 队列库；环境不支持时抛错，触发回滚兼容版 */
export function createIdbStore(): QueueStore {
  if (typeof indexedDB === 'undefined') {
    throw new Error('当前环境不支持 IndexedDB')
  }
  return new IdbQueueStore()
}
