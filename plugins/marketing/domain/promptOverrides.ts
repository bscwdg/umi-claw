// plugins/marketing/domain/promptOverrides.ts —— 提示词覆盖存储（插件 KV，单键 JSON）
//
// 为什么放 KV 而不是新表：覆盖表是「十几条 × 最多 10 版」的小配置，加表要动插件 schema、
// db-worker 白名单与 MARKETING_TABLES 断言（连锁改动大）；KV 已是插件既有能力
// （资料分析/配图索引都这么用），并且写入是 tmp+rename 原子写。单 set 原子管不住跨 await 的
// read-modify-write，所以本 store 再用单链写队列把整个「读→改→写」串行化（见 enqueueWrite）。
//
// 语义（与 promptRegistry 配套）：
//   - revisions 只追加、不改写（不可变）；回滚 = 移动 active 指针，不复制数据。
//   - 超过 PROMPT_MAX_REVISIONS 丢最旧；active 始终指向最新（回滚后除外）。
//   - fail-open：KV 读坏 → 空表；解析/校验失败在调用点就地回落默认（见 promptRegistry.resolvePrompt）。

import { AppError, ERROR_CODES } from '../../../plugin-sdk/src/official-errors'
import {
  PROMPT_MAX_REVISIONS,
  PROMPT_OVERRIDES_KEY,
  readOverrides,
  serializeOverrides,
  validateOverride,
  type PromptId,
  type PromptOverrideMap,
  type PromptOverrideRecord
} from './promptRegistry'

/** 与 pluginKv 服务同形的最小子集（值均为字符串；null 表示删除） */
export interface PromptKvLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string | null): Promise<void>
  keys(): Promise<string[]>
}

export interface PromptOverrideStore {
  load(): Promise<PromptOverrideMap>
  /** 追加一版并设为活动版本（保存前过 validateOverride；不合法直接抛） */
  save(id: PromptId, mode: 'append' | 'full', body: string, origin?: 'user' | 'ai'): Promise<PromptOverrideMap>
  /** 回滚：只移动活动指针，不动历史 */
  rollback(id: PromptId, version: number): Promise<PromptOverrideMap>
  /** 还原到内置默认（删掉该提示词的全部覆盖） */
  reset(id: PromptId): Promise<PromptOverrideMap>
}

export function createPromptOverrideStore(options: {
  kv: PromptKvLike | null
  now?: () => number
}): PromptOverrideStore {
  const { kv } = options
  const now = options.now ?? (() => Date.now())

  // 单链写队列：覆盖表是「单 KV 键 + 整张 map」，save/rollback/reset 都是 read-modify-write。
  // pluginKv 只保证单个 set 原子，管不住「两次 await 之间」的交错——两个并发写会各自读到旧表、
  // 后写者整表覆盖先写者（lost-update）。这里把每个写操作的「读→改→persist」整体串行化，
  // 按发起顺序排队；前一个 settle（成功或抛错）才放行下一个，抛错不毒化队列。
  let writeChain: Promise<unknown> = Promise.resolve()
  function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = writeChain.then(task, task)
    // 链上保留一个永不 reject 的引用，避免某次失败让后续任务被跳过；本次结果仍原样传回调用方
    writeChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  function requireKv(): PromptKvLike {
    if (!kv) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, '提示词覆盖存储未启用（缺少插件 KV 服务）')
    }
    return kv
  }

  async function load(): Promise<PromptOverrideMap> {
    if (!kv) return {}
    return readOverrides(await kv.get(PROMPT_OVERRIDES_KEY))
  }

  async function persist(map: PromptOverrideMap): Promise<PromptOverrideMap> {
    await requireKv().set(PROMPT_OVERRIDES_KEY, Object.keys(map).length ? serializeOverrides(map) : null)
    return map
  }

  function nextVersion(record: PromptOverrideRecord | undefined): number {
    if (!record || record.revisions.length === 0) return 1
    return Math.max(...record.revisions.map((rev) => rev.v)) + 1
  }

  function save(
    id: PromptId,
    mode: 'append' | 'full',
    body: string,
    origin: 'user' | 'ai' = 'user'
  ): Promise<PromptOverrideMap> {
    return enqueueWrite(async () => {
      const checked = validateOverride(id, mode, body)
      if (!checked.ok) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, checked.message ?? '提示词覆盖不合法', {
          promptId: id,
          reason: checked.code
        })
      }
      const map = await load()
      const previous = map[id]
      const next: PromptOverrideRecord = {
        active: 0,
        revisions: [...(previous?.revisions ?? [])]
      }
      const version = nextVersion(previous)
      next.revisions.push({ v: version, mode, body: String(body).trim(), at: now(), origin })
      // 超上限丢最旧（不动其它提示词；active 指向新版本，不受丢弃影响）
      if (next.revisions.length > PROMPT_MAX_REVISIONS) {
        next.revisions = next.revisions.slice(next.revisions.length - PROMPT_MAX_REVISIONS)
      }
      next.active = version
      map[id] = next
      return persist(map)
    })
  }

  function rollback(id: PromptId, version: number): Promise<PromptOverrideMap> {
    return enqueueWrite(async () => {
      const map = await load()
      const record = map[id]
      if (!record) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, '该提示词没有可回滚的版本', { promptId: id })
      }
      if (!record.revisions.some((rev) => rev.v === version)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `版本 ${version} 不在保留窗口内`, {
          promptId: id,
          version
        })
      }
      record.active = version
      map[id] = record
      return persist(map)
    })
  }

  function reset(id: PromptId): Promise<PromptOverrideMap> {
    return enqueueWrite(async () => {
      const map = await load()
      delete map[id]
      return persist(map)
    })
  }

  return { load, save, rollback, reset }
}
