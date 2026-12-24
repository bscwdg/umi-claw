// electron/main/agents/harnesses/verificationStore.ts —— harness 真实对话验证与失败记录（非密钥）存取
//
// 为什么单独：detect 在每次打开 Agent 页都会跑，不能在 detect 里每次 spawn 模型试跑烧 token。
// 只有用户显式点「初始化」才执行最小 session/prompt 真跑；通过时把「配置指纹 → 验证时间」落非密钥 JSON，
// 失败时同步写入 failures 并删除该 harness 旧 entry（不能只靠实例内存 Set，否则重启/新实例会假报就绪）。
// 指纹是单向哈希比对，密钥原值绝不落盘。

export interface HarnessVerificationEntry {
  verifiedAt: number
  fingerprint: string
  model?: string
  stopReason?: string
}

export interface HarnessFailureRecord {
  failedAt: number
  fingerprint: string
  reason: string
}

export interface VerificationFileShape {
  version: number
  entries: Record<string, HarnessVerificationEntry>
  failures: Record<string, HarnessFailureRecord>
}

function asRec(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function parseVerificationStore(text: string | null): VerificationFileShape {
  const empty: VerificationFileShape = { version: 2, entries: {}, failures: {} }
  if (!text) return empty
  try {
    const root = asRec(JSON.parse(text))
    if (!root) return empty
    const rawEntries = asRec(root.entries)
    const entries: Record<string, HarnessVerificationEntry> = {}
    if (rawEntries) {
      for (const [key, val] of Object.entries(rawEntries)) {
        const rec = asRec(val)
        if (!rec || typeof rec.fingerprint !== 'string' || typeof rec.verifiedAt !== 'number') continue
        entries[key] = {
          verifiedAt: rec.verifiedAt,
          fingerprint: rec.fingerprint,
          ...(typeof rec.model === 'string' ? { model: rec.model } : {}),
          ...(typeof rec.stopReason === 'string' ? { stopReason: rec.stopReason } : {})
        }
      }
    }
    const rawFailures = asRec(root.failures)
    const failures: Record<string, HarnessFailureRecord> = {}
    if (rawFailures) {
      for (const [key, val] of Object.entries(rawFailures)) {
        const rec = asRec(val)
        if (!rec || typeof rec.fingerprint !== 'string' || typeof rec.failedAt !== 'number') continue
        failures[key] = {
          failedAt: rec.failedAt,
          fingerprint: rec.fingerprint,
          reason: typeof rec.reason === 'string' ? rec.reason : ''
        }
      }
    }
    return { version: 2, entries, failures }
  } catch {
    return empty
  }
}

function persistStore(
  readText: (path: string) => string | null,
  writeText: (path: string, content: string) => void,
  filePath: string,
  mutate: (store: VerificationFileShape) => void
): void {
  let currentText: string | null = null
  try {
    currentText = readText(filePath)
  } catch {
    currentText = null
  }
  const store = parseVerificationStore(currentText)
  mutate(store)
  const nextText = `${JSON.stringify(store, null, 2)}\n`
  // 幂等：内容没变不重写文件（减少磁盘 IO，也保持 changed 语义准确）
  if (nextText === currentText) return
  writeText(filePath, nextText)
}

export function readVerificationEntry(
  readText: (path: string) => string | null,
  filePath: string,
  id: string
): HarnessVerificationEntry | null {
  try {
    return parseVerificationStore(readText(filePath)).entries[id] ?? null
  } catch {
    return null
  }
}

export function readVerificationFailure(
  readText: (path: string) => string | null,
  filePath: string,
  id: string
): HarnessFailureRecord | null {
  try {
    return parseVerificationStore(readText(filePath)).failures[id] ?? null
  } catch {
    return null
  }
}

/** 成功落盘：写新验证记录并清除同 id 的失败记录 */
export function writeVerificationEntry(
  readText: (path: string) => string | null,
  writeText: (path: string, content: string) => void,
  filePath: string,
  id: string,
  entry: HarnessVerificationEntry
): void {
  persistStore(readText, writeText, filePath, (store) => {
    store.entries[id] = entry
    delete store.failures[id]
  })
}

/** 失败落盘：删除旧成功 entry 并记录同指纹失败（防重启/新实例读到旧成功记录假报就绪） */
export function writeVerificationFailure(
  readText: (path: string) => string | null,
  writeText: (path: string, content: string) => void,
  filePath: string,
  id: string,
  failure: HarnessFailureRecord
): void {
  persistStore(readText, writeText, filePath, (store) => {
    delete store.entries[id]
    store.failures[id] = failure
  })
}
