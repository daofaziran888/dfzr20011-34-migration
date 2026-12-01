/**
 * 离线队列 v2：localStorage → IndexedDB 迁移、回滚兼容与签收核对。
 *
 * 存储格式：
 * - 旧格式：localStorage 数组（键 LEGACY_QUEUE_KEY），未升级老页面只会写这种格式；
 * - 新格式：IndexedDB（QueueStore 接口，浏览器实现见 offline-queue-idb.ts，测试可用内存实现）。
 *
 * 可回滚登记凭据（RegistrationCredential）：
 * 每条离线记录携带稳定凭据，迁移与回滚往返不变；巡护员凭它认出
 * "已经交过"（submitted/acked）和"仍要交"（pending）的记录。
 * 身份字段（登记编号、时间、数量、备注）全程保持原样。
 *
 * 崩溃安全：迁移先复制进 IndexedDB，成功后才按 id 精确清理旧格式；
 * 中途关掉应用或退回兼容版，每笔未办记录都能从任一存储找回。
 */

// ── 存储键 ──────────────────────────────────────────────

/** 旧格式离线队列键（与未升级老页面共用，切勿改名） */
export const LEGACY_QUEUE_KEY = 'watershed_patrol_offline_queue'
/** 已签收回条台账（兼容版据此认出已经交过的记录） */
export const RECEIPTS_KEY = 'watershed_patrol_offline_receipts'
/** 部署模式标记：'legacy' 表示回滚到仍用旧存储格式的兼容版 */
export const MODE_FLAG_KEY = 'watershed_patrol_queue_mode'

const RECEIPTS_LEDGER_LIMIT = 500

// ── 类型 ────────────────────────────────────────────────

/** 可回滚登记凭据：认出同一条离线登记，跨存储格式与版本不变 */
export interface RegistrationCredential {
  credId: string // 凭据编号：旧格式条目为 leg-<原id>，新条目为 v2-<uuid>
  regNo: string // 登记编号（原样）
  observedAt: string // 时间（原样）
  quantity: string // 数量（原样）
  note: string // 备注（原样）
}

export type EntryState = 'pending' | 'submitted' | 'acked'

/** 新格式队列条目（IndexedDB） */
export interface QueueEntryV2 {
  id: string
  module: string
  routeId?: number
  values: Record<string, string>
  createdAt: string
  credential: RegistrationCredential
  state: EntryState // pending=仍要交 submitted=已交待签收 acked=已签收
  submittedAt: string | null
  ackedAt: string | null
  receipt: SyncReceipt | null
  origin: 'legacy' | 'v2'
}

/** 旧格式队列条目（localStorage）；兼容版会附加凭据与状态字段 */
export interface LegacyEntry {
  id: string
  module: string
  routeId?: number
  values: Record<string, string>
  createdAt: string
  credential?: RegistrationCredential
  state?: EntryState
  submittedAt?: string | null
  receipt?: SyncReceipt | null
}

/** 签收回条 */
export interface SyncReceipt {
  cred: string | null
  result: 'accepted' | 'duplicate' | 'failed' | 'unknown'
  entryId: number | null
  regNo: string
  module?: string
}

/** 送交服务端的批量项 */
export interface SubmittedItem {
  _module: string
  _route_id?: number
  _cred: string
  [field: string]: string | number | undefined
}

/** 服务端同步响应（传输层已规整为驼峰） */
export interface SyncResponse {
  synced: number
  failed: number
  accepted?: number
  duplicated?: number
  errors?: string[]
  receipts?: SyncReceipt[]
}

export interface SyncResult {
  synced: number
  failed: number
  duplicated: number
  errors: string[]
  receipts: SyncReceipt[]
}

// ── 存储适配接口 ─────────────────────────────────────────

/** localStorage 形状（测试可用内存实现） */
export interface KvStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 新格式队列库（IndexedDB 形状，测试可用内存实现） */
export interface QueueStore {
  loadAll(): Promise<QueueEntryV2[]>
  put(entry: QueueEntryV2): Promise<void>
  bulkPut(entries: QueueEntryV2[]): Promise<void>
}

/** 同步传输层（浏览器为 HTTP，测试为脚本化假服务端） */
export interface SyncTransport {
  submit(batch: SubmittedItem[]): Promise<SyncResponse>
  /** 签收核对：凭凭据查询服务端受理结果（兼容版可选用） */
  check?(creds: string[]): Promise<{ receipts: SyncReceipt[] }>
}

// ── 工具 ────────────────────────────────────────────────

function nowIso(): string {
  return new Date().toISOString()
}

function newUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `offline_${Date.now()}_${Math.random().toString(36).slice(2)}`
}

function asText(value: unknown): string {
  return value === undefined || value === null ? '' : String(value)
}

/** 从登记内容提取身份字段：登记编号、时间、数量、备注（原样，不改写） */
export function credentialFields(values: Record<string, string>, createdAt: string): Omit<RegistrationCredential, 'credId'> {
  return {
    regNo: asText(values['登记编号']),
    observedAt: asText(values['观测时间'] ?? values['观察时间'] ?? values['创建时间'] ?? createdAt),
    quantity: asText(values['个体数量'] ?? values['数据条数']),
    note: asText(values['备注说明']),
  }
}

/**
 * 为旧格式条目认领凭据：已有凭据原样保留（可回滚），
 * 未升级老页面留下的条目按 leg-<原id> 确定性派生，重复迁移天然去重。
 */
export function claimCredential(entry: LegacyEntry): RegistrationCredential {
  if (entry.credential && entry.credential.credId) return entry.credential
  return { credId: `leg-${entry.id}`, ...credentialFields(entry.values, entry.createdAt) }
}

// ── 旧格式编解码（与未升级老页面共用同一份 localStorage） ──

export function readLegacyQueue(kv: KvStore): LegacyEntry[] {
  try {
    const raw = kv.getItem(LEGACY_QUEUE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const entries: LegacyEntry[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      if (typeof record.id !== 'string' || typeof record.module !== 'string') continue
      entries.push({
        id: record.id,
        module: record.module,
        routeId: typeof record.routeId === 'number' ? record.routeId : undefined,
        values: (record.values && typeof record.values === 'object'
          ? { ...(record.values as Record<string, string>) }
          : {}),
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : nowIso(),
        credential: record.credential as RegistrationCredential | undefined,
        state: record.state as EntryState | undefined,
        submittedAt: (record.submittedAt as string | null | undefined) ?? null,
        receipt: (record.receipt as SyncReceipt | null | undefined) ?? null,
      })
    }
    return entries
  } catch {
    return []
  }
}

export function writeLegacyQueue(kv: KvStore, entries: LegacyEntry[]): void {
  kv.setItem(LEGACY_QUEUE_KEY, JSON.stringify(entries))
}

/**
 * 按 id 精确移除已迁移的旧格式条目。
 * 移除前重新读取当前内容：切换期间旧页迟到的新登记不能被搬运覆盖。
 */
export function removeLegacyEntries(kv: KvStore, ids: ReadonlySet<string>): number {
  const current = readLegacyQueue(kv)
  const remaining = current.filter((entry) => !ids.has(entry.id))
  const removed = current.length - remaining.length
  if (removed > 0) writeLegacyQueue(kv, remaining)
  return removed
}

// ── 回条台账（认出已经交过的记录） ───────────────────────

export function getRecordedReceipts(kv: KvStore): SyncReceipt[] {
  try {
    const raw = kv.getItem(RECEIPTS_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as SyncReceipt[]) : []
  } catch {
    return []
  }
}

/** 追加签收回条：每张凭据只记首次受理结果，台账有界 */
export function recordReceipts(kv: KvStore, receipts: SyncReceipt[]): void {
  const usable = receipts.filter((r) => r && r.cred && (r.result === 'accepted' || r.result === 'duplicate'))
  if (!usable.length) return
  const ledger = getRecordedReceipts(kv)
  const known = new Set(ledger.map((r) => r.cred))
  for (const receipt of usable) {
    if (known.has(receipt.cred)) continue
    known.add(receipt.cred)
    ledger.push(receipt)
  }
  while (ledger.length > RECEIPTS_LEDGER_LIMIT) ledger.shift()
  kv.setItem(RECEIPTS_KEY, JSON.stringify(ledger))
}

export function findRecordedReceipt(kv: KvStore, credId: string): SyncReceipt | null {
  return getRecordedReceipts(kv).find((r) => r.cred === credId) ?? null
}

// ── 迁移：旧格式 → IndexedDB（先复制后清理，崩溃可找回） ──

export interface MigrationResult {
  migrated: number
  skipped: number // 凭据已在新库中的条目（迁移中断重跑时的另一半）
}

export async function migrateLegacyToV2(kv: KvStore, store: QueueStore): Promise<MigrationResult> {
  const legacy = readLegacyQueue(kv)
  if (!legacy.length) return { migrated: 0, skipped: 0 }
  const existing = await store.loadAll()
  const knownCreds = new Set(existing.map((entry) => entry.credential.credId))
  const toCopy: QueueEntryV2[] = []
  const handledLegacyIds = new Set<string>()
  let skipped = 0
  for (const item of legacy) {
    const credential = claimCredential(item)
    handledLegacyIds.add(item.id)
    if (knownCreds.has(credential.credId)) {
      // 同一凭据已在新库：上次迁移在清理前中断，本次直接收尾
      skipped += 1
      continue
    }
    knownCreds.add(credential.credId)
    toCopy.push({
      id: item.id,
      module: item.module,
      routeId: item.routeId,
      values: { ...item.values },
      createdAt: item.createdAt,
      credential,
      state: item.state ?? 'pending',
      submittedAt: item.submittedAt ?? null,
      ackedAt: null,
      receipt: item.receipt ?? null,
      origin: 'legacy',
    })
  }
  // 先复制进新库；只有落盘成功后才清理旧格式，中途关掉应用两处的记录都能找回
  if (toCopy.length) await store.bulkPut(toCopy)
  removeLegacyEntries(kv, handledLegacyIds)
  return { migrated: toCopy.length, skipped }
}

// ── 回滚：新库 → 旧格式（部署出错时退回兼容版） ──────────

/**
 * 把未签收条目写回旧格式 localStorage，凭据与身份字段原样保留；
 * 已签收（acked）条目服务端已有正式记录，不回滚。
 */
export function rollbackEntriesToLegacy(kv: KvStore, entries: QueueEntryV2[]): { restored: number } {
  const legacy = readLegacyQueue(kv)
  const knownCreds = new Set(legacy.map((entry) => claimCredential(entry).credId))
  let restored = 0
  for (const entry of entries) {
    if (entry.state === 'acked') continue
    if (knownCreds.has(entry.credential.credId)) continue
    knownCreds.add(entry.credential.credId)
    legacy.push({
      id: entry.id,
      module: entry.module,
      routeId: entry.routeId,
      values: { ...entry.values },
      createdAt: entry.createdAt,
      credential: entry.credential,
      state: entry.state,
      submittedAt: entry.submittedAt,
      receipt: entry.receipt,
    })
    restored += 1
  }
  writeLegacyQueue(kv, legacy)
  return { restored }
}

// ── 同步引擎 ─────────────────────────────────────────────

export function toSubmittedItem(entry: QueueEntryV2): SubmittedItem {
  const item: SubmittedItem = {
    _module: entry.module,
    _cred: entry.credential.credId,
    ...entry.values,
  }
  if (entry.routeId !== undefined) item._route_id = entry.routeId
  return item
}

/**
 * 应用服务端回条：accepted/duplicate → 已签收；failed → 回到待交；
 * 老服务端没有 receipts 时按 synced 前缀规则签收（向后兼容）。
 */
export function applyReceipts(
  outgoing: QueueEntryV2[],
  response: SyncResponse,
  ackedAt: string,
): { acked: QueueEntryV2[]; failed: QueueEntryV2[] } {
  const acked: QueueEntryV2[] = []
  const failed: QueueEntryV2[] = []
  if (Array.isArray(response.receipts)) {
    const byCred = new Map<string, SyncReceipt>()
    for (const receipt of response.receipts) {
      if (receipt && receipt.cred) byCred.set(receipt.cred, receipt)
    }
    for (const entry of outgoing) {
      const receipt = byCred.get(entry.credential.credId)
      if (!receipt) continue // 服务端未提及：保持已交待签收，下次再交
      if (receipt.result === 'accepted' || receipt.result === 'duplicate') {
        entry.state = 'acked'
        entry.ackedAt = ackedAt
        entry.receipt = receipt
        acked.push(entry)
      } else if (receipt.result === 'failed') {
        entry.state = 'pending'
        failed.push(entry)
      }
    }
    return { acked, failed }
  }
  // 旧服务端：按 synced 数量签收前缀
  const syncedCount = Math.max(0, Math.min(response.synced || 0, outgoing.length))
  outgoing.forEach((entry, index) => {
    if (index < syncedCount) {
      entry.state = 'acked'
      entry.ackedAt = ackedAt
      acked.push(entry)
    }
  })
  return { acked, failed }
}

// ── 队列管理器 ───────────────────────────────────────────

export interface QueueManagerOptions {
  kv: KvStore
  createStore: () => QueueStore
  transport: SyncTransport
  /** 部署出错时强制使用仍用旧存储格式的兼容版 */
  forceLegacy?: boolean
}

export interface EnqueueInput {
  module: string
  routeId?: number
  values: Record<string, string>
}

export class OfflineQueueManager {
  readonly kv: KvStore
  mode: 'idb' | 'legacy' = 'idb'
  private opts: QueueManagerOptions
  private store: QueueStore | null = null

  constructor(opts: QueueManagerOptions) {
    this.opts = opts
    this.kv = opts.kv
  }

  /** 启动：优先 IndexedDB 并迁入旧格式存量；失败或强制时退回兼容版 */
  async init(): Promise<{ mode: 'idb' | 'legacy'; migrated: number }> {
    const forcedLegacy = this.opts.forceLegacy === true || this.kv.getItem(MODE_FLAG_KEY) === 'legacy'
    if (forcedLegacy) {
      const { restored } = await this.rollbackToLegacy()
      return { mode: this.mode, migrated: restored }
    }
    try {
      const store = this.opts.createStore()
      await store.loadAll() // 探测可用性，失败即回滚
      this.store = store
      this.mode = 'idb'
      const { migrated } = await migrateLegacyToV2(this.kv, store)
      return { mode: this.mode, migrated }
    } catch {
      const { restored } = await this.rollbackToLegacy(false)
      return { mode: this.mode, migrated: restored }
    }
  }

  /** 登记一笔离线记录（新版入口） */
  async enqueue(input: EnqueueInput): Promise<QueueEntryV2> {
    const createdAt = nowIso()
    const entry: QueueEntryV2 = {
      id: newUuid(),
      module: input.module,
      routeId: input.routeId,
      values: { ...input.values },
      createdAt,
      credential: { credId: `v2-${newUuid()}`, ...credentialFields(input.values, createdAt) },
      state: 'pending',
      submittedAt: null,
      ackedAt: null,
      receipt: null,
      origin: 'v2',
    }
    if (this.mode === 'idb' && this.store) {
      await this.store.put(entry)
    } else {
      const legacy = readLegacyQueue(this.kv)
      legacy.push(this.toLegacy(entry))
      writeLegacyQueue(this.kv, legacy)
    }
    return entry
  }

  /** 全部已知记录（含已交过与仍要交） */
  async listAll(): Promise<QueueEntryV2[]> {
    if (this.mode === 'idb' && this.store) return this.store.loadAll()
    return readLegacyQueue(this.kv).map((entry) => this.fromLegacy(entry))
  }

  /** 仍要交的记录数 */
  async pendingCount(): Promise<number> {
    const all = await this.listAll()
    return all.filter((entry) => entry.state !== 'acked').length
  }

  /**
   * 同步：先迁入旧页迟到的新登记，再把未签收记录送交服务端。
   * 回条迟到（传输失败）时条目保持"已交待签收"，下次重交由服务端凭据去重。
   */
  async sync(): Promise<SyncResult> {
    if (this.mode === 'idb' && this.store) {
      await migrateLegacyToV2(this.kv, this.store)
    } else {
      await this.claimLegacyEntries()
    }
    const all = await this.listAll()
    const outgoing = all.filter((entry) => entry.state !== 'acked')
    if (!outgoing.length) {
      return { synced: 0, failed: 0, duplicated: 0, errors: [], receipts: [] }
    }
    const submittedAt = nowIso()
    for (const entry of outgoing) {
      entry.state = 'submitted'
      entry.submittedAt = submittedAt
    }
    await this.persistAll(all)
    const batch = outgoing.map(toSubmittedItem)
    try {
      const response = await this.opts.transport.submit(batch)
      const { acked } = applyReceipts(outgoing, response, nowIso())
      await this.persistAll(all)
      if (response.receipts) recordReceipts(this.kv, response.receipts)
      return {
        synced: response.synced ?? acked.length,
        failed: response.failed ?? 0,
        duplicated: response.duplicated ?? 0,
        errors: response.errors ?? [],
        receipts: response.receipts ?? [],
      }
    } catch (error) {
      // 回条被压住：条目保持 submitted，等待重交或签收核对
      const msg = error instanceof Error ? error.message : '同步请求失败'
      return { synced: 0, failed: outgoing.length, duplicated: 0, errors: [msg], receipts: [] }
    }
  }

  /** 签收核对：回条迟到时凭可回滚登记凭据直接核对服务端受理结果 */
  async reconcile(): Promise<{ checked: number; acked: number }> {
    const transport = this.opts.transport
    if (!transport.check) return { checked: 0, acked: 0 }
    const all = await this.listAll()
    const waiting = all.filter((entry) => entry.state !== 'acked')
    if (!waiting.length) return { checked: 0, acked: 0 }
    const { receipts } = await transport.check(waiting.map((entry) => entry.credential.credId))
    const ackedAt = nowIso()
    let acked = 0
    const byCred = new Map(receipts.map((receipt) => [receipt.cred, receipt]))
    for (const entry of waiting) {
      const receipt = byCred.get(entry.credential.credId)
      if (!receipt) continue
      if (receipt.result === 'accepted' || receipt.result === 'duplicate') {
        entry.state = 'acked'
        entry.ackedAt = ackedAt
        entry.receipt = receipt
        acked += 1
      }
    }
    if (acked) {
      await this.persistAll(all)
      recordReceipts(this.kv, receipts)
    }
    return { checked: waiting.length, acked }
  }

  /** 回滚到仍用旧存储格式的兼容版：未签收记录全部写回旧格式 */
  async rollbackToLegacy(persistFlag: boolean = true): Promise<{ restored: number }> {
    let restored = 0
    const store = this.store ?? this.tryCreateStore()
    if (store) {
      try {
        const entries = await store.loadAll()
        restored = rollbackEntriesToLegacy(this.kv, entries).restored
      } catch {
        // 新库不可用：旧格式里的记录仍在，无可倒回
      }
    }
    this.store = null
    this.mode = 'legacy'
    if (persistFlag) this.kv.setItem(MODE_FLAG_KEY, 'legacy')
    await this.claimLegacyEntries()
    return { restored }
  }

  /** 解除回滚标记，下次启动重新尝试 IndexedDB */
  clearRollbackFlag(): void {
    this.kv.removeItem(MODE_FLAG_KEY)
  }

  private tryCreateStore(): QueueStore | null {
    try {
      return this.opts.createStore()
    } catch {
      return null
    }
  }

  /** 兼容版认领：给未升级老页面留下的条目补发凭据（幂等） */
  private async claimLegacyEntries(): Promise<void> {
    const legacy = readLegacyQueue(this.kv)
    let changed = false
    for (const entry of legacy) {
      if (!entry.credential || !entry.credential.credId) {
        entry.credential = claimCredential(entry)
        changed = true
      }
      if (!entry.state) {
        entry.state = 'pending'
        changed = true
      }
    }
    if (changed) writeLegacyQueue(this.kv, legacy)
  }

  private fromLegacy(entry: LegacyEntry): QueueEntryV2 {
    return {
      id: entry.id,
      module: entry.module,
      routeId: entry.routeId,
      values: { ...entry.values },
      createdAt: entry.createdAt,
      credential: claimCredential(entry),
      state: entry.state ?? 'pending',
      submittedAt: entry.submittedAt ?? null,
      ackedAt: null,
      receipt: entry.receipt ?? null,
      origin: 'legacy',
    }
  }

  private toLegacy(entry: QueueEntryV2): LegacyEntry {
    return {
      id: entry.id,
      module: entry.module,
      routeId: entry.routeId,
      values: { ...entry.values },
      createdAt: entry.createdAt,
      credential: entry.credential,
      state: entry.state,
      submittedAt: entry.submittedAt,
      receipt: entry.receipt,
    }
  }

  private async persistAll(entries: QueueEntryV2[]): Promise<void> {
    if (this.mode === 'idb' && this.store) {
      await this.store.bulkPut(entries)
    } else {
      writeLegacyQueue(this.kv, entries.map((entry) => this.toLegacy(entry)))
    }
  }
}
