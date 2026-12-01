// electron/main/services/pluginConfigSchema.ts —— 第三方插件 configSchema 校验（纯逻辑，可单测）
//
// 为什么单独一个模块：校验只依赖 JSON 值，不该被 adm-zip / electron 依赖拖住；
// 拆出来后验收脚本可以直接打真模块（test/plugin-config-schema.accept.mjs），
// 也让安装器（C6 设置页预览）与运行时保存（plugin:config:set）共用同一份判据。
//
// 支持的子集（与 doc/PLUGIN-API.md §七 对齐）：
//   type（object/string/number/integer/boolean/array）、properties、required、enum、
//   minimum/maximum、minLength/maxLength、items、additionalProperties（仅 false 生效）。
// 限制（对配置本身，不依赖 schema 是否声明到深层）：总大小 64KB、深度 ≤ 8、
//   字段/元素总数 ≤ 200、**每个字符串 ≤ 8KB（按 UTF-8 字节）**。
// 不支持：pattern（避免正则回溯风险）、$ref、oneOf/anyOf、自定义关键字 —— 出现也只被忽略。

export const CONFIG_MAX_TOTAL_BYTES = 64 * 1024
export const CONFIG_MAX_DEPTH = 8
export const CONFIG_MAX_FIELDS = 200
export const CONFIG_MAX_STRING_BYTES = 8 * 1024

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type PluginConfigValidation =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; message: string }

type SchemaNode = Record<string, unknown>

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function label(path: string): string {
  return path || '配置'
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 扫一遍配置本身：深度/字段数/非法键/非法数字/单字符串上限。
 * 为什么独立于 schema：schema 可能只声明到顶层，深层数据仍会原样落库，必须由配置自身兜底。
 * 循环引用用「递归栈」判定（同一个对象被两个键共享是合法 DAG，不能误报）。
 */
function scanConfig(config: Record<string, unknown>): string | null {
  let fields = 0
  const stack = new Set<object>()
  const walk = (node: unknown, depth: number): string | null => {
    if (depth > CONFIG_MAX_DEPTH) return `配置嵌套超过 ${CONFIG_MAX_DEPTH} 层`
    if (typeof node === 'string') {
      if (byteLength(node) > CONFIG_MAX_STRING_BYTES) {
        return `配置中字符串超过 ${CONFIG_MAX_STRING_BYTES} 字节`
      }
      return null
    }
    if (node === null || typeof node !== 'object') {
      if (typeof node === 'number' && !Number.isFinite(node)) return '配置包含非法数字（NaN/Infinity）'
      return null
    }
    if (stack.has(node as object)) return '配置包含循环引用'
    stack.add(node as object)
    try {
      if (Array.isArray(node)) {
        fields += node.length
        if (fields > CONFIG_MAX_FIELDS) return `配置字段/元素超过 ${CONFIG_MAX_FIELDS} 个`
        for (const item of node) {
          const err = walk(item, depth + 1)
          if (err) return err
        }
        return null
      }
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(key)) return `配置包含非法键：${key}`
        fields += 1
        if (fields > CONFIG_MAX_FIELDS) return `配置字段/元素超过 ${CONFIG_MAX_FIELDS} 个`
        const err = walk(value, depth + 1)
        if (err) return err
      }
      return null
    } finally {
      stack.delete(node as object)
    }
  }
  return walk(config, 1)
}

function validateString(schema: SchemaNode, value: string, path: string): string | null {
  const name = label(path)
  if (byteLength(value) > CONFIG_MAX_STRING_BYTES) {
    return `${name} 超过 ${CONFIG_MAX_STRING_BYTES} 字节`
  }
  const minLength = schema.minLength
  if (typeof minLength === 'number' && Number.isFinite(minLength) && value.length < minLength) {
    return `${name} 长度小于 ${minLength}`
  }
  const maxLength = schema.maxLength
  if (typeof maxLength === 'number' && Number.isFinite(maxLength) && value.length > maxLength) {
    return `${name} 长度超过 ${maxLength}`
  }
  return null
}

function validateNumber(schema: SchemaNode, value: number, path: string): string | null {
  const name = label(path)
  if (!Number.isFinite(value)) return `${name} 必须是有限数字`
  if (schema.type === 'integer' && !Number.isInteger(value)) return `${name} 必须是整数`
  if (typeof schema.minimum === 'number' && Number.isFinite(schema.minimum) && value < schema.minimum) {
    return `${name} 小于最小值 ${schema.minimum}`
  }
  if (typeof schema.maximum === 'number' && Number.isFinite(schema.maximum) && value > schema.maximum) {
    return `${name} 大于最大值 ${schema.maximum}`
  }
  return null
}

function validateNode(schema: SchemaNode, value: unknown, path: string, depth: number): string | null {
  if (depth > CONFIG_MAX_DEPTH) return `配置嵌套超过 ${CONFIG_MAX_DEPTH} 层`
  // schema 节点必须是对象：插件把 properties/items 写成字符串/数组属于非法契约，不能静默跳过
  if (!isPlainObject(schema)) return `configSchema 在 ${label(path)} 不是对象`
  if (schema.properties !== undefined && !isPlainObject(schema.properties)) {
    return `configSchema 在 ${label(path)}.properties 不是对象`
  }
  if (schema.items !== undefined && !isPlainObject(schema.items)) {
    return `configSchema 在 ${label(path)}.items 不是对象（v1 不支持元组 items）`
  }

  // enum 对所有类型生效（先判，报错更直观）
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${label(path)} 不在枚举内`
  }

  const type = typeof schema.type === 'string' ? schema.type : ''
  if (type === 'string') {
    if (typeof value !== 'string') return `${label(path)} 必须是字符串`
    return validateString(schema, value, path)
  }
  if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number') return `${label(path)} 必须是数字`
    return validateNumber(schema, value, path)
  }
  if (type === 'boolean') {
    if (typeof value !== 'boolean') return `${label(path)} 必须是布尔`
    return null
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return `${label(path)} 必须是数组`
    const items = schema.items
    if (isPlainObject(items)) {
      for (let i = 0; i < value.length; i += 1) {
        const err = validateNode(items, value[i], `${path}[${i}]`, depth + 1)
        if (err) return err
      }
    }
    return null
  }

  // object（显式 type / 带 properties/required / 裸 additionalProperties:false）
  const looksObject =
    type === 'object' ||
    isPlainObject(schema.properties) ||
    Array.isArray(schema.required) ||
    schema.additionalProperties === false
  if (looksObject) {
    if (!isPlainObject(value)) return `${label(path)} 必须是对象`
    const required = Array.isArray(schema.required) ? schema.required : []
    for (const key of required) {
      if (typeof key !== 'string') continue
      if (!Object.prototype.hasOwnProperty.call(value, key) || (value as Record<string, unknown>)[key] === undefined) {
        return `${path ? `${path}.` : ''}${key} 缺失`
      }
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : {}
    const additional = schema.additionalProperties
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        const err = validateNode(
          properties[key] as SchemaNode,
          (value as Record<string, unknown>)[key],
          path ? `${path}.${key}` : key,
          depth + 1
        )
        if (err) return err
      } else if (additional === false) {
        return `${path ? `${path}.` : ''}${key} 不在允许的字段内`
      }
    }
    return null
  }

  return null
}

/**
 * 按 schema 丢弃 additionalProperties:false 的未知字段（递归，含数组 items）。
 * 为什么需要：插件升级删字段后，磁盘上的旧键会被 UI 整份回传；严格校验会让保存永久失败。
 * 只删 schema 明确不允许的字段，未声明 additionalProperties 的层级保持原样（不丢数据）。
 * 返回 null 表示没有需要裁剪的地方。
 */
export function stripUnknownPluginConfig(
  schema: Record<string, unknown> | undefined,
  config: unknown
): Record<string, unknown> | null {
  if (!isPlainObject(schema) || !isPlainObject(config)) return null
  const result = stripValue(schema, config)
  return result.changed && isPlainObject(result.value) ? result.value : null
}

interface StripResult {
  value: unknown
  changed: boolean
}

/**
 * 递归裁剪（对象 / 数组 / 数组套数组）。
 * 关键安全约束：schema 形态畸形（properties/items 存在但不是对象）时**一律不裁**，
 * 否则会把「properties 解析失败」误当成「没有字段」而删光配置；畸形 schema 由校验层拒绝。
 */
function stripValue(schema: SchemaNode, node: unknown): StripResult {
  if (Array.isArray(node)) {
    const items = schema.items
    if (!isPlainObject(items)) return { value: node, changed: false }
    let changed = false
    const next = node.map((item) => {
      const result = stripValue(items, item)
      if (result.changed) changed = true
      return result.value
    })
    return { value: changed ? next : node, changed }
  }
  if (!isPlainObject(node)) return { value: node, changed: false }
  if (schema.properties !== undefined && !isPlainObject(schema.properties)) {
    return { value: node, changed: false }
  }
  const properties = isPlainObject(schema.properties) ? schema.properties : {}
  const strict = schema.additionalProperties === false
  const out: Record<string, unknown> = {}
  let changed = false
  for (const [key, child] of Object.entries(node)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      if (strict) {
        changed = true
        continue
      }
      out[key] = child
      continue
    }
    const childSchema = properties[key]
    if (!isPlainObject(childSchema)) {
      out[key] = child
      continue
    }
    // 子层是否发生裁剪必须冒泡：只在父层丢键时返回 changed 会导致 nested-only 旧键永远裁不掉
    const nested = stripValue(childSchema, child)
    out[key] = nested.value
    if (nested.changed) changed = true
  }
  return { value: changed ? out : node, changed }
}

/**
 * 校验第三方插件配置。
 * `schema` 来自 `plugin.json` 的 `configSchema`（可有可无）；`config` 来自用户保存。
 * 只校验、不填充默认值（`default` 由设置页渲染初值）。
 */
export function validatePluginConfig(
  schema: Record<string, unknown> | undefined,
  config: unknown
): PluginConfigValidation {
  if (!isPlainObject(config)) return { ok: false, message: '配置必须是对象' }
  if (schema !== undefined && !isPlainObject(schema)) {
    return { ok: false, message: 'configSchema 必须是对象' }
  }
  let text: string
  try {
    text = JSON.stringify(config)
  } catch {
    return { ok: false, message: '配置无法序列化为 JSON' }
  }
  if (typeof text !== 'string') return { ok: false, message: '配置无法序列化为 JSON' }
  if (byteLength(text) > CONFIG_MAX_TOTAL_BYTES) {
    return { ok: false, message: `配置超过 ${CONFIG_MAX_TOTAL_BYTES} 字节` }
  }
  const scanError = scanConfig(config)
  if (scanError) return { ok: false, message: scanError }
  if (!schema) return { ok: true, value: config }
  const error = validateNode(schema, config, '', 1)
  return error ? { ok: false, message: error } : { ok: true, value: config }
}
