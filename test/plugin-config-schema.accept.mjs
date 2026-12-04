// test/plugin-config-schema.accept.mjs —— 第三方 configSchema 校验（C6 契约）
//
// 打真模块 electron/main/services/pluginConfigSchema.ts（纯逻辑，无 electron/adm-zip 依赖）。
// 覆盖 PLUGIN-API §七 声明的子集与上限：type/properties/required/enum/minimum/
// maximum/minLength/maxLength/items/additionalProperties + 深度/字段/字符串/总大小上限。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertDeepEq, assertEq, bundleEntry, printResult, repoRoot } from './_lib.mjs'

const mod = await import(
  pathToFileURL(bundleEntry('electron/main/services/pluginConfigSchema.ts', 'plugin-config-schema.mjs')).href
)
const {
  validatePluginConfig,
  stripUnknownPluginConfig,
  CONFIG_MAX_DEPTH,
  CONFIG_MAX_FIELDS,
  CONFIG_MAX_TOTAL_BYTES,
  CONFIG_MAX_STRING_BYTES
} = mod

const r = new Recorder('plugin-config-schema')
const schema = {
  type: 'object',
  required: ['interval', 'mode'],
  additionalProperties: false,
  properties: {
    interval: { type: 'number', minimum: 100, maximum: 10000 },
    retries: { type: 'integer', minimum: 0 },
    mode: { type: 'string', enum: ['fast', 'safe'], minLength: 2, maxLength: 8 },
    tags: { type: 'array', items: { type: 'string' } },
    nested: { type: 'object', properties: { on: { type: 'boolean' } } }
  }
}

await r.check('P1', '合法配置通过，且原样返回（不填充默认值）', () => {
  const config = { interval: 1500, mode: 'fast', retries: 3, tags: ['a', 'b'], nested: { on: true } }
  const result = validatePluginConfig(schema, config)
  assert(result.ok, '合法配置应通过：' + (result.ok ? '' : result.message))
  assertEq(result.value, config, '返回的是原对象')
})

await r.check('P2', 'required：缺失拒绝、显式提供通过', () => {
  let result = validatePluginConfig(schema, { interval: 1500 })
  assert(!result.ok, '缺 mode 应拒绝')
  assert(result.message.includes('mode 缺失'), '错误应指明缺失字段：' + result.message)
  result = validatePluginConfig(schema, { interval: 1500, mode: 'safe' })
  assert(result.ok, '补齐后应通过：' + (result.ok ? '' : result.message))
})

await r.check('P3', 'number/integer 边界（min/max + 非整数拒绝）', () => {
  assert(!validatePluginConfig(schema, { interval: 99, mode: 'fast' }).ok, '低于 minimum 拒绝')
  assert(!validatePluginConfig(schema, { interval: 10001, mode: 'fast' }).ok, '高于 maximum 拒绝')
  assert(validatePluginConfig(schema, { interval: 100, mode: 'fast' }).ok, '边界值通过')
  assert(!validatePluginConfig(schema, { interval: 1500, mode: 'fast', retries: 1.5 }).ok, 'integer 拒绝小数')
  assert(!validatePluginConfig(schema, { interval: 1500, mode: 'fast', retries: -1 }).ok, 'integer 最小值生效')
  assert(!validatePluginConfig(schema, { interval: '1500', mode: 'fast' }).ok, '数字字段拒绝字符串')
})

await r.check('P4', 'string：enum + minLength/maxLength + 8KB 上限', () => {
  assert(!validatePluginConfig(schema, { interval: 1500, mode: 'slow' }).ok, '枚举外拒绝')
  assert(!validatePluginConfig(schema, { interval: 1500, mode: 'a' }).ok, 'minLength 生效')
  assert(!validatePluginConfig(schema, { interval: 1500, mode: 'x'.repeat(9) }).ok, 'maxLength 生效')
  const loose = { type: 'object', properties: { note: { type: 'string' } } }
  const result = validatePluginConfig(loose, { note: 'x'.repeat(CONFIG_MAX_STRING_BYTES + 1) })
  assert(!result.ok, '超 8KB 字符串拒绝：' + (result.ok ? '' : result.message))
})

await r.check('P5', 'array/items：元素类型与嵌套对象校验', () => {
  assert(!validatePluginConfig(schema, { interval: 1500, mode: 'fast', tags: ['a', 1] }).ok, 'items 类型拒绝')
  assert(validatePluginConfig(schema, { interval: 1500, mode: 'fast', tags: [] }).ok, '空数组通过')
  assert(!validatePluginConfig(schema, { interval: 1500, mode: 'fast', nested: { on: 'yes' } }).ok, '嵌套对象类型拒绝')
  assert(!validatePluginConfig(schema, { interval: 1500, mode: 'fast', tags: {} }).ok, '数组字段拒绝对象')
})

await r.check('P6', 'additionalProperties:false 拒绝未知字段；未声明时允许', () => {
  let result = validatePluginConfig(schema, { interval: 1500, mode: 'fast', unknown: 1 })
  assert(!result.ok, 'strict schema 拒绝未知字段')
  assert(result.message.includes('unknown'), '错误应指明字段：' + result.message)
  const loose = { type: 'object', properties: { a: { type: 'number' } } }
  assert(validatePluginConfig(loose, { a: 1, b: 2 }).ok, '未声明 additionalProperties 时允许扩展字段')
})

await r.check('P7', '深度/字段/总大小上限', () => {
  const nestedSchema = { type: 'object', properties: { next: { type: 'object', properties: {} } } }
  let deep = {}
  let cur = deep
  for (let i = 0; i < CONFIG_MAX_DEPTH + 1; i += 1) {
    cur.next = {}
    cur = cur.next
  }
  const deepResult = validatePluginConfig(nestedSchema, deep)
  assert(!deepResult.ok, '超深配置拒绝')
  const wide = {}
  for (let i = 0; i <= CONFIG_MAX_FIELDS; i += 1) wide['k' + i] = 1
  assert(!validatePluginConfig({ type: 'object' }, wide).ok, '字段数超限拒绝')
  const huge = { blob: 'x'.repeat(CONFIG_MAX_TOTAL_BYTES) }
  assert(!validatePluginConfig({ type: 'object' }, huge).ok, '总大小超限拒绝')
})

await r.check('P8', '非法输入：非对象/顶层数组/循环引用/原型污染键', () => {
  assert(!validatePluginConfig({}, []).ok, '顶层数组拒绝')
  assert(!validatePluginConfig({}, 'x').ok, '非对象拒绝')
  const cyclic = {}
  cyclic.self = cyclic
  assert(!validatePluginConfig({ type: 'object' }, cyclic).ok, '循环引用拒绝')
  const polluted = JSON.parse('{"__proto__":{"polluted":true}}')
  const result = validatePluginConfig({ type: 'object' }, polluted)
  assert(!result.ok, '原型污染键拒绝：' + (result.ok ? '' : result.message))
  assert({}.polluted === undefined, '校验过程不得污染 Object.prototype')
})

await r.check('P9', '无 schema 时只做基础校验（对象/大小）', () => {
  assert(validatePluginConfig(undefined, { any: 1 }).ok, '无 schema 接受任意对象')
  assert(!validatePluginConfig(undefined, null).ok, '无 schema 仍拒绝非对象')
})

// ── P10–P13：审查补强（绝对上限 / 裸 additionalProperties / 字节语义 / 健壮性 / 旧字段裁剪） ──

await r.check('P10', '绝对上限固定（防止改大常量后测试自洽变绿）', () => {
  assertEq(CONFIG_MAX_TOTAL_BYTES, 65536, '总大小 64KB')
  assertEq(CONFIG_MAX_DEPTH, 8, '深度 8')
  assertEq(CONFIG_MAX_FIELDS, 200, '字段 200')
  assertEq(CONFIG_MAX_STRING_BYTES, 8192, '单字符串 8KB')
})

await r.check('P11', '裸 additionalProperties:false（无 type/properties）也生效', () => {
  const schema = { type: 'object', properties: { nested: { additionalProperties: false } } }
  const result = validatePluginConfig(schema, { nested: { extra: 1 } })
  assert(!result.ok, '嵌套裸 additionalProperties:false 必须拒绝未知字段')
  const root = validatePluginConfig({ additionalProperties: false }, { extra: 1 })
  assert(!root.ok, '根级裸 additionalProperties:false 必须拒绝')
  assert(validatePluginConfig({ additionalProperties: false }, {}).ok, '空对象通过')
})

await r.check('P12', '字符串 8KB 按 UTF-8 字节（未声明类型的字符串也受管）', () => {
  const loose = { type: 'object', properties: { note: { type: 'string' } } }
  // 3000 个中文字符 ≈ 9000 字节 > 8KB，但字符数 3000 < 8192：按字符实现会漏
  assert(!validatePluginConfig(loose, { note: '中'.repeat(3000) }).ok, '多字节字符按字节计超限')
  assert(validatePluginConfig(loose, { note: '中'.repeat(2000) }).ok, '6KB 多字节字符通过')
  // 未声明类型的字符串也必须受限（scanConfig 口径，不依赖 schema 声明到深层）
  assert(!validatePluginConfig({ type: 'object' }, { note: 'x'.repeat(8193) }).ok, '未声明类型的长字符串被拒')
  assert(!validatePluginConfig({ type: 'object', properties: { tags: { type: 'array' } } }, { tags: ['x'.repeat(8193)] }).ok, '数组无 items 时长字符串仍被拒')
})

await r.check('P13', '健壮性/旧字段裁剪：toJSON undefined、非法 schema、DAG 不误报、strict 旧键可裁剪', () => {
  const weird = { toJSON() { return undefined } }
  const weirdResult = validatePluginConfig({ type: 'object' }, weird)
  assert(!weirdResult.ok && weirdResult.message.includes('序列化'), 'toJSON 返回 undefined 应返回错误而非抛异常')

  const badSchema = validatePluginConfig('not-a-schema', { a: 1 })
  assert(!badSchema.ok && badSchema.message.includes('configSchema'), '非法 schema 拒绝（不静默跳过）')

  const shared = { a: 1 }
  assert(validatePluginConfig({ type: 'object' }, { left: shared, right: shared }).ok, '共享子对象（DAG）不误判循环')

  const strict = {
    type: 'object',
    additionalProperties: false,
    properties: { keep: { type: 'number' }, nested: { type: 'object', additionalProperties: false, properties: { on: { type: 'boolean' } } } }
  }
  const stale = { keep: 1, removedField: 'old', nested: { on: true, removedNested: 1 } }
  assert(!validatePluginConfig(strict, stale).ok, '严格 schema 下旧字段被拒（插件升级删字段场景）')
  const stripped = stripUnknownPluginConfig(strict, stale)
  const retried = validatePluginConfig(strict, stripped)
  assert(retried.ok, '裁剪旧字段后可通过（避免保存永久失败）：' + (retried.ok ? '' : retried.message))
  assert(!('removedField' in stripped), '顶层旧字段被丢弃')
  assert(!('removedNested' in stripped.nested), '嵌套旧字段被丢弃')
  assertEq(stripped.keep, 1, '已知字段保留')
})
await r.check('P14', '运行时接线锁：config:set 校验失败时按 schema 裁剪旧字段再保存', () => {
  const runtime = readFileSync(join(repoRoot, 'electron/main/services/pluginRuntime.ts'), 'utf8')
  assert(runtime.includes('stripUnknownPluginConfig'), 'runtime 使用裁剪函数')
  assert(runtime.includes('cleaned'), '成功响应带 cleaned 标记')
  assert(
    /PLUGIN_IPC\.configSet[\s\S]{0,3000}stripUnknownPluginConfig/.test(runtime),
    'config:set 路径接入裁剪'
  )
})
await r.check('P15', '裁剪覆盖嵌套/数组旧键；嵌套非法 schema 也拒绝', () => {
  const strict = {
    type: 'object',
    additionalProperties: false,
    properties: {
      keep: { type: 'number' },
      nested: { type: 'object', additionalProperties: false, properties: { on: { type: 'boolean' } } },
      list: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { id: { type: 'number' } } } }
    }
  }
  // 仅嵌套旧键（父层没有直接旧键）：changed 必须从子层冒泡
  const nestedOnly = { keep: 1, nested: { on: true, removedNested: 1 } }
  assert(!validatePluginConfig(strict, nestedOnly).ok, '仅嵌套旧键时严格校验失败')
  const strippedNested = stripUnknownPluginConfig(strict, nestedOnly)
  assert(strippedNested, '仅嵌套旧键也必须返回裁剪结果')
  assert(validatePluginConfig(strict, strippedNested).ok, '裁剪嵌套旧键后可保存')
  assert(!('removedNested' in strippedNested.nested), '嵌套旧键被丢弃')

  // 数组 items 里的旧键同样要裁
  const arrayStale = { keep: 1, list: [{ id: 1, removedItemField: 'old' }, { id: 2 }] }
  assert(!validatePluginConfig(strict, arrayStale).ok, '数组 items 旧键时严格校验失败')
  const strippedArray = stripUnknownPluginConfig(strict, arrayStale)
  assert(strippedArray, '数组 items 旧键也必须返回裁剪结果')
  assert(validatePluginConfig(strict, strippedArray).ok, '裁剪数组 items 旧键后可保存')
  assert(!('removedItemField' in strippedArray.list[0]), 'items 旧键被丢弃')
  assertEq(strippedArray.list[1].id, 2, '同数组其它项保留')

  // 嵌套 schema 非对象也要拒绝（不能只在顶层查）
  const badNested = validatePluginConfig({ type: 'object', properties: { x: 'not-a-schema' } }, { x: { anything: 1 } })
  assert(!badNested.ok && badNested.message.includes('configSchema'), '嵌套非法 schema 被拒')
})
await r.check('P16', '畸形 schema 拒绝且裁剪不误删；元组 items 拒绝；数组套数组可裁剪', () => {
  const malformed = { type: 'object', additionalProperties: false, properties: 'oops' }
  const cfg = { keep: 1 }
  assert(!validatePluginConfig(malformed, cfg).ok, '畸形 properties 校验失败')
  assertEq(stripUnknownPluginConfig(malformed, cfg), null, '畸形 properties 不裁剪（防清空配置）')

  const itemsBad = validatePluginConfig(
    { type: 'object', properties: { list: { type: 'array', items: 'oops' } } },
    { list: [{ a: 1 }] }
  )
  assert(!itemsBad.ok && itemsBad.message.includes('items'), 'items 非对象被拒')
  const tuple = validatePluginConfig(
    { type: 'object', properties: { list: { type: 'array', items: [{ type: 'number' }] } } },
    { list: [1] }
  )
  assert(!tuple.ok, '元组 items（v1 不支持）被拒')

  const matrix = {
    type: 'object',
    properties: {
      m: {
        type: 'array',
        items: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { id: { type: 'number' } } } }
      }
    }
  }
  const stale = { m: [[{ id: 1, old: 1 }]] }
  assert(!validatePluginConfig(matrix, stale).ok, '数组套数组旧键严格校验失败')
  const stripped = stripUnknownPluginConfig(matrix, stale)
  assert(stripped && validatePluginConfig(matrix, stripped).ok, '数组套数组旧键可裁剪后保存')
  assert(!('old' in stripped.m[0][0]), '数组套数组旧键被丢弃')
})
await r.check('C6-D', '设置页默认值播种：仅合法标量、已保存值覆盖、空串保留', async () => {
  const defaultsMod = await import(
    pathToFileURL(bundleEntry('src/views/pluginConfigDefaults.ts', 'plugin-config-defaults.mjs')).href
  )
  const schema = {
    properties: {
      text: { type: 'string', default: 'hello' },
      empty: { type: 'string', default: '' },
      count: { type: 'number', default: 0 },
      flag: { type: 'boolean', default: false },
      mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
      badEnum: { type: 'string', enum: ['a', 'b'], default: 'c' },
      nullish: { type: 'string', default: null },
      undef: { type: 'string', default: undefined },
      low: { type: 'number', minimum: 10, default: 5 },
      wrongType: { type: 'number', default: '5' },
      obj: { type: 'object', default: { a: 1 } },
      arr: { type: 'array', default: [1] },
      none: { type: 'string' }
    }
  }
  assertDeepEq(defaultsMod.schemaDefaults(schema), {
    text: 'hello',
    empty: '',
    count: 0,
    flag: false,
    mode: 'a'
  }, '只播种合法标量默认值')
  assertDeepEq(defaultsMod.schemaDefaults({}), {}, '无 properties 返回空')

  // 已保存值（含空串/0/false）优先于默认
  const merged = defaultsMod.mergeConfigValues(schema, { text: 'saved', empty: '', count: 7, flag: true })
  assertEq(merged.text, 'saved', '已保存字符串覆盖默认')
  assertEq(merged.empty, '', '已保存空串不被默认覆盖')
  assertEq(merged.count, 7, '已保存 0/数字覆盖默认')
  assertEq(merged.flag, true, '已保存 false/布尔覆盖默认')
  assertEq(merged.mode, 'a', '缺失字段用默认')

  const ui = readFileSync(join(repoRoot, 'src', 'views', 'components', 'PluginDetailDialog.vue'), 'utf8')
  assert(/mergeConfigValues\(props\.item\.configSchema, saved/.test(ui), '详情设置页加载时用 mergeConfigValues')
  return '默认值播种 ✓'
})

const result = r.toJSON()
const ok = printResult(result)
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)