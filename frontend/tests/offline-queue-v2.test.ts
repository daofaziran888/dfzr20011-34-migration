/**
 * 离线队列 v2 场景测试（客户端半边，node --test 直接运行）。
 *
 * 主线场景：新版把 12 只水鸟搬入 IndexedDB 并送交，签收回条被压住；
 * 旧页面另记 6 只后失联；部署出错回滚到仍用旧格式的兼容版，
 * 接班人点继续，6 只同时到达。核对：
 * - 12 只的登记核验由首次（新版）提交完成，重交只回 duplicate；
 * - 6 只那笔能另交，登记编号/时间/数量/备注原样；
 * - 不存在两份已接受的 12 只。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MODE_FLAG_KEY,
  OfflineQueueManager,
  claimCredential,
  findRecordedReceipt,
  getRecordedReceipts,
  migrateLegacyToV2,
  readLegacyQueue,
  rollbackEntriesToLegacy,
  writeLegacyQueue,
} from '../src/utils/offline-queue-v2.ts'
import type {
  KvStore,
  LegacyEntry,
  QueueEntryV2,
  QueueStore,
  SubmittedItem,
  SyncReceipt,
  SyncResponse,
  SyncTransport,
} from '../src/utils/offline-queue-v2.ts'

// ── 内存适配器 ───────────────────────────────────────────

class MemoryKv implements KvStore {
  map = new Map<string, string>()
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
}

/** 迁移清理旧格式那一刻"关掉应用"：第一次写 localStorage 时崩溃 */
class CrashyKv extends MemoryKv {
  armed = false
  arm(): void {
    this.armed = true
  }
  setItem(key: string, value: string): void {
    if (this.armed) {
      this.armed = false
      throw new Error('应用被关掉（模拟迁移中途崩溃）')
    }
    super.setItem(key, value)
  }
}

class MemoryQueueStore implements QueueStore {
  entries = new Map<string, QueueEntryV2>()
  /** 测试钩子：bulkPut 期间模拟旧页面并发写入 */
  onBulkPut: (() => void) | null = null
  async loadAll(): Promise<QueueEntryV2[]> {
    return [...this.entries.values()].map((entry) => structuredClone(entry))
  }
  async put(entry: QueueEntryV2): Promise<void> {
    this.entries.set(entry.id, structuredClone(entry))
  }
  async bulkPut(entries: QueueEntryV2[]): Promise<void> {
    if (this.onBulkPut) this.onBulkPut()
    for (const entry of entries) await this.put(entry)
  }
}

// ── 假服务端：与后端 receive_offline_batch 同一去重契约 ──

class FakeServer {
  records: Array<{ entryId: number; module: string; regNo: string; cred: string; values: Record<string, string> }> = []
  ledger = new Map<string, SyncReceipt>()
  nextId = 5 // 模拟服务端已有 4 条种子记录

  submit(batch: SubmittedItem[]): SyncResponse {
    const receipts: SyncReceipt[] = []
    let accepted = 0
    let duplicated = 0
    let failed = 0
    for (const item of batch) {
      const cred = item._cred
      const regNo = typeof item['登记编号'] === 'string' ? item['登记编号'] : ''
      if (!item._module) {
        failed += 1
        receipts.push({ cred, result: 'failed', entryId: null, regNo })
        continue
      }
      const prev = this.ledger.get(cred)
      if (prev) {
        duplicated += 1
        receipts.push({ cred, result: 'duplicate', entryId: prev.entryId, regNo: prev.regNo })
        continue
      }
      const hit = regNo
        ? this.records.find((record) => record.module === item._module && record.regNo === regNo)
        : undefined
      if (hit) {
        duplicated += 1
        const receipt: SyncReceipt = { cred, result: 'duplicate', entryId: hit.entryId, regNo }
        receipts.push(receipt)
        this.ledger.set(cred, receipt)
        continue
      }
      const entryId = this.nextId
      this.nextId += 1
      const values: Record<string, string> = {}
      for (const [key, value] of Object.entries(item)) {
        if (!key.startsWith('_') && typeof value === 'string') values[key] = value
      }
      this.records.push({ entryId, module: item._module, regNo, cred, values })
      accepted += 1
      const receipt: SyncReceipt = { cred, result: 'accepted', entryId, regNo }
      receipts.push(receipt)
      this.ledger.set(cred, receipt)
    }
    return { synced: accepted + duplicated, failed, accepted, duplicated, errors: [], receipts }
  }

  check(creds: string[]): { receipts: SyncReceipt[] } {
    return {
      receipts: creds.map(
        (cred) => this.ledger.get(cred) ?? { cred, result: 'unknown', entryId: null, regNo: '' },
      ),
    }
  }
}

class DirectTransport implements SyncTransport {
  server: FakeServer
  constructor(server: FakeServer) {
    this.server = server
  }
  async submit(batch: SubmittedItem[]): Promise<SyncResponse> {
    return this.server.submit(batch)
  }
  async check(creds: string[]): Promise<{ receipts: SyncReceipt[] }> {
    return this.server.check(creds)
  }
}

/** 压住回条：请求送达服务端但响应丢失（模拟签收回条迟到） */
class SuppressReceiptTransport implements SyncTransport {
  server: FakeServer
  constructor(server: FakeServer) {
    this.server = server
  }
  async submit(batch: SubmittedItem[]): Promise<SyncResponse> {
    this.server.submit(batch)
    throw new Error('签收回条未送达（网络中断）')
  }
}

class SwitchableTransport implements SyncTransport {
  inner: SyncTransport
  constructor(inner: SyncTransport) {
    this.inner = inner
  }
  async submit(batch: SubmittedItem[]): Promise<SyncResponse> {
    return this.inner.submit(batch)
  }
  async check(creds: string[]): Promise<{ receipts: SyncReceipt[] }> {
    if (!this.inner.check) return { receipts: [] }
    return this.inner.check(creds)
  }
}

// ── 数据工厂 ─────────────────────────────────────────────

const OBSERVED_AT = '2026-11-30 07:30:00'

function birdValues(index: number): Record<string, string> {
  return {
    物种名称: '小白鹭',
    个体数量: '1',
    观察生境: '浅滩湿地',
    行为描述: '集群觅食',
    登记编号: `BIRD-${String(index).padStart(4, '0')}`,
    负责人: '张监测',
    生效版本: 'v2.0',
    备注说明: `晨巡第${index}只`,
    观测时间: OBSERVED_AT,
  }
}

function sixBirdValues(): Record<string, string> {
  return {
    物种名称: '夜鹭',
    个体数量: '6',
    观察生境: '芦苇荡',
    行为描述: '停歇',
    登记编号: 'BIRD-0101',
    负责人: '李监测',
    生效版本: 'v1.0',
    备注说明: '旧页面补记',
    观测时间: '2026-11-30 08:10:00',
  }
}

let legacySeq = 0
/** 模拟未升级老页面：只写旧格式，不带凭据 */
function legacyEnqueue(kv: KvStore, module: string, values: Record<string, string>, id?: string): LegacyEntry {
  const queue = readLegacyQueue(kv)
  legacySeq += 1
  const entry: LegacyEntry = {
    id: id ?? `legacy-auto-${legacySeq}`,
    module,
    values: { ...values },
    createdAt: '2026-11-30T07:30:00.000Z',
  }
  queue.push(entry)
  writeLegacyQueue(kv, queue)
  return entry
}

function seedTwelveBirds(kv: KvStore): void {
  for (let i = 1; i <= 12; i += 1) legacyEnqueue(kv, 'species', birdValues(i), `legacy-bird-${i}`)
}

// ── 主线场景 ─────────────────────────────────────────────

test('新版送交12只→压住回条→回滚兼容版→6只另交→无两份已接受的12只', async () => {
  const kv = new MemoryKv()
  const server = new FakeServer()
  seedTwelveBirds(kv)

  // 新版启动：12 只水鸟从 localStorage 迁入 IndexedDB
  const idb = new MemoryQueueStore()
  const transport = new SwitchableTransport(new SuppressReceiptTransport(server))
  const manager = new OfflineQueueManager({ kv, createStore: () => idb, transport })
  const initResult = await manager.init()
  assert.equal(initResult.mode, 'idb')
  assert.equal(initResult.migrated, 12)
  assert.equal(readLegacyQueue(kv).length, 0, '迁移成功后旧格式已清理')

  // 身份字段保持原样：登记编号、时间、数量、备注
  const migrated = await manager.listAll()
  assert.equal(migrated.length, 12)
  for (const entry of migrated) {
    const index = Number(entry.values['登记编号'].slice(-4))
    assert.deepEqual(entry.values, birdValues(index))
    assert.equal(entry.credential.regNo, `BIRD-${String(index).padStart(4, '0')}`)
    assert.equal(entry.credential.observedAt, OBSERVED_AT)
    assert.equal(entry.credential.quantity, '1')
    assert.equal(entry.credential.note, `晨巡第${index}只`)
    assert.equal(entry.credential.credId, `leg-legacy-bird-${index}`)
    assert.equal(entry.state, 'pending')
  }

  // 新版送交 12 只，签收回条被压住：服务端已受理，客户端保持"已交待签收"
  const first = await manager.sync()
  assert.equal(first.failed, 12)
  assert.equal(server.records.length, 12, '服务端已受理 12 只')
  const afterFirst = await manager.listAll()
  assert.ok(afterFirst.every((entry) => entry.state === 'submitted'), '回条迟到时不得误删已交记录')

  // 旧页面另外记了 6 只（一笔记录）后失联
  legacyEnqueue(kv, 'species', sixBirdValues(), 'legacy-six-1')

  // 部署出错：回滚到仍用旧存储格式的兼容版，未签收记录全部写回旧格式
  const rollback = await manager.rollbackToLegacy()
  assert.equal(rollback.restored, 12)
  assert.equal(kv.getItem(MODE_FLAG_KEY), 'legacy')

  // 接班员重开兼容版（IndexedDB 已下线，只能走旧格式）
  const compat = new OfflineQueueManager({
    kv,
    createStore: () => {
      throw new Error('IndexedDB 已下线')
    },
    transport: new DirectTransport(server),
  })
  const compatInit = await compat.init()
  assert.equal(compatInit.mode, 'legacy')

  // 兼容版凭可回滚登记凭据认出：12 只已交过（submitted），6 只仍要交（pending）
  const known = await compat.listAll()
  assert.equal(known.filter((entry) => entry.state === 'submitted').length, 12)
  const six = known.find((entry) => entry.credential.regNo === 'BIRD-0101')
  assert.ok(six, '旧页面留下的 6 只应被兼容版认领')
  assert.equal(six.state, 'pending')
  assert.equal(six.credential.quantity, '6')
  assert.equal(six.credential.note, '旧页面补记')
  assert.equal(six.credential.credId, 'leg-legacy-six-1')

  // 接班人点继续：12 只重交判 duplicate，6 只另交 accepted
  const resumed = await compat.sync()
  assert.equal(resumed.duplicated, 12)
  assert.equal(resumed.synced, 13)
  assert.equal(resumed.failed, 0)

  // 无两份已接受的 12 只：服务端每个登记编号恰好一条正式记录
  const birdRecords = server.records.filter((record) => record.regNo.startsWith('BIRD-00'))
  assert.equal(birdRecords.length, 12, '12 只水鸟只能有一套正式记录')
  assert.equal(new Set(birdRecords.map((record) => record.regNo)).size, 12)
  assert.equal(server.records.filter((record) => record.regNo === 'BIRD-0101').length, 1)
  assert.equal(server.records.length, 13)

  // 12 只的登记核验由首次（新版入口）提交完成：回条指向首次的正式记录
  const firstEntryIdByCred = new Map(server.records.map((record) => [record.cred, record.entryId]))
  for (const receipt of resumed.receipts) {
    if (receipt.result === 'duplicate' && receipt.cred) {
      assert.equal(receipt.entryId, firstEntryIdByCred.get(receipt.cred))
    }
  }
  const sixReceipt = resumed.receipts.find((receipt) => receipt.cred === 'leg-legacy-six-1')
  assert.ok(sixReceipt)
  assert.equal(sixReceipt.result, 'accepted')
  assert.equal(sixReceipt.regNo, 'BIRD-0101')

  // 队列全部签收，回条台账可查（巡护员能认出已经交过的记录）
  assert.equal(await compat.pendingCount(), 0)
  assert.equal(getRecordedReceipts(kv).length, 13)
  const birdOneReceipt = findRecordedReceipt(kv, 'leg-legacy-bird-1')
  assert.ok(birdOneReceipt)
  assert.equal(birdOneReceipt.entryId, firstEntryIdByCred.get('leg-legacy-bird-1'))
})

// ── 迁移崩溃与迟到登记 ───────────────────────────────────

test('迁移中途关掉应用：每笔未办记录都能找回，重跑不重复', async () => {
  const kv = new CrashyKv()
  for (let i = 1; i <= 3; i += 1) legacyEnqueue(kv, 'species', birdValues(i), `crash-bird-${i}`)
  const store = new MemoryQueueStore()

  // 崩溃点：条目已复制进 IndexedDB，旧格式清理写入时应用被关掉
  kv.arm()
  await assert.rejects(() => migrateLegacyToV2(kv, store))
  assert.equal((await store.loadAll()).length, 3, '新库已保住 3 条')
  assert.equal(readLegacyQueue(kv).length, 3, '旧格式尚未清理')

  // 重开应用重跑迁移：凭据去重，不重复、不丢失
  const again = await migrateLegacyToV2(kv, store)
  assert.equal(again.migrated, 0)
  assert.equal(again.skipped, 3)
  assert.equal((await store.loadAll()).length, 3)
  assert.equal(readLegacyQueue(kv).length, 0, '恢复后旧格式完成清理')
})

test('切换期间旧页迟到的新登记不被搬运覆盖，下次继续迁入', async () => {
  const kv = new MemoryKv()
  legacyEnqueue(kv, 'species', birdValues(1), 'early-1')
  legacyEnqueue(kv, 'species', birdValues(2), 'early-2')
  const store = new MemoryQueueStore()
  // 迁移进行中，旧页面又写入 1 只（迟到登记）
  store.onBulkPut = () => {
    legacyEnqueue(kv, 'species', birdValues(3), 'late-3')
  }
  const first = await migrateLegacyToV2(kv, store)
  assert.equal(first.migrated, 2)
  const remaining = readLegacyQueue(kv)
  assert.equal(remaining.length, 1, '迟到登记不能被搬运覆盖')
  assert.equal(remaining[0].id, 'late-3')
  assert.deepEqual(remaining[0].values, birdValues(3))

  // 下次启动/同步时继续迁入
  store.onBulkPut = null
  const second = await migrateLegacyToV2(kv, store)
  assert.equal(second.migrated, 1)
  assert.equal((await store.loadAll()).length, 3)
  assert.equal(readLegacyQueue(kv).length, 0)
})

test('凭据在 旧格式→新库→回滚→再迁入 往返中保持稳定，身份字段原样', async () => {
  const kv = new MemoryKv()
  legacyEnqueue(kv, 'species', birdValues(7), 'bird-roundtrip')
  const store = new MemoryQueueStore()

  await migrateLegacyToV2(kv, store)
  const first = (await store.loadAll())[0]
  assert.equal(first.credential.credId, 'leg-bird-roundtrip')
  assert.equal(first.credential.regNo, 'BIRD-0007')

  const restored = rollbackEntriesToLegacy(kv, [first])
  assert.equal(restored.restored, 1)
  const legacyAgain = readLegacyQueue(kv)
  assert.equal(legacyAgain.length, 1)
  assert.equal(legacyAgain[0].credential?.credId, 'leg-bird-roundtrip')
  assert.deepEqual(legacyAgain[0].values, birdValues(7))

  const again = await migrateLegacyToV2(kv, store)
  assert.equal(again.migrated, 0, '同一凭据不应重复迁入')
  assert.equal(again.skipped, 1)
  const entries = await store.loadAll()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].credential.credId, 'leg-bird-roundtrip')
  assert.deepEqual(entries[0].values, birdValues(7))
})

test('已签收记录不回滚，未办记录全部写回旧格式', async () => {
  const kv = new MemoryKv()
  const entries: QueueEntryV2[] = [
    {
      id: 'e1', module: 'species', values: birdValues(1), createdAt: OBSERVED_AT,
      credential: { credId: 'v2-e1', regNo: 'BIRD-0001', observedAt: OBSERVED_AT, quantity: '1', note: '晨巡第1只' },
      state: 'acked', submittedAt: OBSERVED_AT, ackedAt: OBSERVED_AT,
      receipt: { cred: 'v2-e1', result: 'accepted', entryId: 5, regNo: 'BIRD-0001' }, origin: 'v2',
    },
    {
      id: 'e2', module: 'species', values: birdValues(2), createdAt: OBSERVED_AT,
      credential: { credId: 'v2-e2', regNo: 'BIRD-0002', observedAt: OBSERVED_AT, quantity: '1', note: '晨巡第2只' },
      state: 'submitted', submittedAt: OBSERVED_AT, ackedAt: null, receipt: null, origin: 'v2',
    },
    {
      id: 'e3', module: 'species', values: birdValues(3), createdAt: OBSERVED_AT,
      credential: { credId: 'v2-e3', regNo: 'BIRD-0003', observedAt: OBSERVED_AT, quantity: '1', note: '晨巡第3只' },
      state: 'pending', submittedAt: null, ackedAt: null, receipt: null, origin: 'v2',
    },
  ]
  const result = rollbackEntriesToLegacy(kv, entries)
  assert.equal(result.restored, 2, '已签收的 e1 不回滚')
  const legacy = readLegacyQueue(kv)
  assert.equal(legacy.length, 2)
  assert.deepEqual(legacy.map((entry) => entry.id).sort(), ['e2', 'e3'])
  assert.equal(legacy[0].credential?.credId.startsWith('v2-'), true)
})

// ── 新版继续同步补交 6 只（不回滚分支） ──────────────────

test('新版继续同步：旧页迟到的 6 只被迁入并补交，12 只不重登', async () => {
  const kv = new MemoryKv()
  const server = new FakeServer()
  seedTwelveBirds(kv)
  const idb = new MemoryQueueStore()
  const transport = new SwitchableTransport(new SuppressReceiptTransport(server))
  const manager = new OfflineQueueManager({ kv, createStore: () => idb, transport })
  await manager.init()
  await manager.sync() // 12 只已交，回条被压住
  assert.equal(server.records.length, 12)

  // 旧页面记了 6 只；新版仍在运行，下次同步时迁入并补交
  legacyEnqueue(kv, 'species', sixBirdValues(), 'legacy-six-1')
  transport.inner = new DirectTransport(server)
  const resumed = await manager.sync()
  assert.equal(resumed.duplicated, 12, '12 只凭据重交判 duplicate')
  assert.equal(resumed.synced, 13)
  const sixRecord = server.records.find((record) => record.regNo === 'BIRD-0101')
  assert.ok(sixRecord, '6 只那笔应补交成功')
  assert.equal(sixRecord.values['个体数量'], '6')
  assert.equal(sixRecord.values['备注说明'], '旧页面补记')
  assert.equal(server.records.length, 13, '12 只不得出现第二份正式记录')
  assert.equal(await manager.pendingCount(), 0)
})

// ── 签收核对（兼容版可选能力） ───────────────────────────

test('兼容版签收核对：回条迟到时凭凭据直接核对，不必重交 12 只', async () => {
  const kv = new MemoryKv()
  const server = new FakeServer()
  seedTwelveBirds(kv)
  const idb = new MemoryQueueStore()
  const transport = new SwitchableTransport(new SuppressReceiptTransport(server))
  const manager = new OfflineQueueManager({ kv, createStore: () => idb, transport })
  await manager.init()
  await manager.sync() // 回条被压住
  legacyEnqueue(kv, 'species', sixBirdValues(), 'legacy-six-1')
  await manager.rollbackToLegacy()

  const compat = new OfflineQueueManager({
    kv,
    createStore: () => {
      throw new Error('IndexedDB 已下线')
    },
    transport: new DirectTransport(server),
  })
  await compat.init()

  // 签收核对：12 只凭据在服务端已受理，直接补登回条
  const reconciled = await compat.reconcile()
  assert.equal(reconciled.checked, 13)
  assert.equal(reconciled.acked, 12)
  assert.equal(server.records.length, 12, '核对阶段不产生新记录')

  // 之后同步只需补交 6 只那笔
  const resumed = await compat.sync()
  assert.equal(resumed.synced, 1)
  assert.equal(resumed.duplicated, 0)
  assert.equal(server.records.length, 13)
  assert.equal(await compat.pendingCount(), 0)
})

// ── 兼容性与杂项 ─────────────────────────────────────────

test('老服务端无回条时按 synced 前缀规则签收（向后兼容）', async () => {
  const kv = new MemoryKv()
  const idb = new MemoryQueueStore()
  const legacyServerTransport: SyncTransport = {
    async submit(): Promise<SyncResponse> {
      return { synced: 2, failed: 0 }
    },
  }
  const manager = new OfflineQueueManager({ kv, createStore: () => idb, transport: legacyServerTransport })
  await manager.init()
  await manager.enqueue({ module: 'species', values: birdValues(1) })
  await manager.enqueue({ module: 'species', values: birdValues(2) })
  const result = await manager.sync()
  assert.equal(result.synced, 2)
  assert.equal(await manager.pendingCount(), 0)
  const all = await manager.listAll()
  assert.ok(all.every((entry) => entry.state === 'acked'))
})

test('未升级老页面留下的字段原样迁入，无凭据条目可补领凭据', async () => {
  const kv = new MemoryKv()
  const values = { ...birdValues(9), 自定义字段: '老页面扩展' }
  legacyEnqueue(kv, 'species', values, 'old-page-9')
  const store = new MemoryQueueStore()
  const result = await migrateLegacyToV2(kv, store)
  assert.equal(result.migrated, 1)
  const [entry] = await store.loadAll()
  assert.equal(entry.values['自定义字段'], '老页面扩展', '老页面字段应继续迁入')
  assert.equal(entry.credential.credId, 'leg-old-page-9')
  assert.equal(entry.credential.regNo, 'BIRD-0009')
  assert.equal(claimCredential({ id: 'old-page-9', module: 'species', values, createdAt: OBSERVED_AT }).credId, 'leg-old-page-9')
})

test('传输失败时条目保持已交待签收，不丢不重', async () => {
  const kv = new MemoryKv()
  const server = new FakeServer()
  const idb = new MemoryQueueStore()
  const transport = new SwitchableTransport(new SuppressReceiptTransport(server))
  const manager = new OfflineQueueManager({ kv, createStore: () => idb, transport })
  await manager.init()
  await manager.enqueue({ module: 'species', values: birdValues(1) })
  const failed = await manager.sync()
  assert.equal(failed.failed, 1)
  const [entry] = await manager.listAll()
  assert.equal(entry.state, 'submitted', '回条未到时保持已交待签收')
  // 网络恢复后重交：服务端凭据去重，只留一条正式记录
  transport.inner = new DirectTransport(server)
  const retried = await manager.sync()
  assert.equal(retried.duplicated, 1)
  assert.equal(server.records.length, 1)
  assert.equal(await manager.pendingCount(), 0)
})
