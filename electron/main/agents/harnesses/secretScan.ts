// electron/main/agents/harnesses/secretScan.ts —— 从用户 JSON 配置里收集「可能含密钥」的字符串
//
// 为什么要收集：Qoder/TRAE/Cline/CodeBuddy 的配置可能把 apiKey/token 存放在 JSON 的任意层级
// （例如 Cline 3.x 的 providers.json settings.apiKey）或环境变量里。这些原值只在内存里进入
// 脱敏集合，绝不写盘/返回；是否像密钥由字段名判定，避免把 model/provider 名字误当密钥。

const SECRET_KEY_PATTERN =
  /(api[_-]?key|apikey|access[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential|authorization|bearer)/i
const NON_SECRET_KEY_PATTERN = /(source|type|method|env|name|id|provider|model|expires|expiry)$/i
const VOLATILE_KEY_PATTERN =
  /(expires?|expiry|expires[_-]?at|updated|created|timestamp|received|refreshed|^iat$|^exp$)/i

export interface SecretScanOptions {
  /** true 时把任意字符串都当密钥（用于 secrets.json 这种纯键值密钥文件） */
  allStrings?: boolean
  keyPattern?: RegExp
  minLength?: number
}

export function collectSecretStrings(
  value: unknown,
  options: SecretScanOptions = {}
): string[] {
  const keyPattern = options.keyPattern ?? SECRET_KEY_PATTERN
  const minLength = options.minLength ?? 4
  const out: string[] = []
  const seen = new Set<string>()
  const add = (text: string): void => {
    const trimmed = text.trim()
    if (trimmed.length < minLength || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  const walk = (current: unknown, depth: number, inheritedSensitive: boolean): void => {
    if (depth > 6) return
    if (typeof current === 'string') {
      if (inheritedSensitive || options.allStrings) add(current)
      return
    }
    if (Array.isArray(current)) {
      for (const item of current) walk(item, depth + 1, inheritedSensitive)
      return
    }
    if (!current || typeof current !== 'object') return
    for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
      const keyLooksSecret = keyPattern.test(key) && !NON_SECRET_KEY_PATTERN.test(key)
      walk(child, depth + 1, inheritedSensitive || keyLooksSecret)
    }
  }
  walk(value, 0, Boolean(options.allStrings))
  return out
}

/** 生成不含密钥值的对象副本（用于「账号身份稳定、token 刷新不失效」的指纹） */
export function stripSecretFields(value: unknown, depth = 0): unknown {
  if (depth > 6) return null
  if (Array.isArray(value)) return value.map((item) => stripSecretFields(item, depth + 1))
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const keyLooksSecret = SECRET_KEY_PATTERN.test(key) && !NON_SECRET_KEY_PATTERN.test(key)
    if (keyLooksSecret || VOLATILE_KEY_PATTERN.test(key)) continue
    out[key] = stripSecretFields(child, depth + 1)
  }
  return out
}
