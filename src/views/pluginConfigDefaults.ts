// src/views/pluginConfigDefaults.ts —— 插件 configSchema 默认值播种（C6）
//
// 为什么单独纯函数：设置页加载已装插件时要把 schema 的 default 作为初始草稿，
// 否则用户看到空输入框、保存时把默认值丢掉。抽出来便于 accept 直接打真源码。

export interface PluginConfigSchemaField {
  default?: unknown
  type?: string
  enum?: unknown[]
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
}

export interface PluginConfigSchemaLike {
  properties?: Record<string, PluginConfigSchemaField>
}

/** default 必须本身能通过该字段的子集校验，否则播种出一个“保存必失败”的草稿 */
function isValidDefault(field: PluginConfigSchemaField, value: unknown): boolean {
  if (value === null || value === undefined) return false
  const type = field.type
  if (type === 'string' || type === 'number' || type === 'boolean') {
    if (typeof value !== type) return false
  } else if (!['string', 'number', 'boolean'].includes(typeof value)) {
    return false
  }
  if (Array.isArray(field.enum) && field.enum.length && !field.enum.includes(value)) return false
  if (typeof value === 'number') {
    if (typeof field.minimum === 'number' && value < field.minimum) return false
    if (typeof field.maximum === 'number' && value > field.maximum) return false
  }
  if (typeof value === 'string') {
    if (typeof field.minLength === 'number' && value.length < field.minLength) return false
    if (typeof field.maxLength === 'number' && value.length > field.maxLength) return false
  }
  return true
}

export function schemaDefaults(schema: unknown): Record<string, unknown> {
  const properties = (schema as PluginConfigSchemaLike | undefined)?.properties
  if (!properties || typeof properties !== 'object') return {}
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(properties)) {
    if (!field || typeof field !== 'object' || !Object.prototype.hasOwnProperty.call(field, 'default')) continue
    const value = field.default
    if (!isValidDefault(field, value)) continue
    // 只播种顶层标量；对象/数组 default 交给插件处理，避免设置页把结构写坏
    out[key] = value
  }
  return out
}

/** 已保存值优先；默认值只用来补缺 */
export function mergeConfigValues(schema: unknown, saved: unknown): Record<string, unknown> {
  const out = schemaDefaults(schema)
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [key, value] of Object.entries(saved as Record<string, unknown>)) out[key] = value
  }
  return out
}
