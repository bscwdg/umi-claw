// resources/openclaw-plugins/feiyu-sticker/runner.mjs —— 表情包工具 I/O 编排（fs/状态/暂存/投递）
//
// 职责与边界：
// - 宿主 stickerStore 是 stickers.json 的唯一写者；本插件只读它，绝不写宿主元数据（跨进程双写会丢更新）。
// - 本插件自己的渠道冷却/使用计数写独立状态文件 statePath（原子临时文件 + rename，进程内串行），
//   选图时同时看宿主 cooldownUntil 与渠道冷却，两侧都不会重复发同一张。
// - 发送不碰凭据/令牌：复用官方 ctx.delivery.send({ mediaUrl })，由网关走当前 QQ 会话的
//   message action → qqbot 插件 media-send（JSON file_data、被动 msg_id/msg_seq 统一管理）。
// - 暂存到 mediaCacheDir（宿主配置为 <config>/.openclaw/media/feiyu-stickers）：
//   该目录同时在 OpenClaw 媒体白名单与 qqbot 插件本地路径白名单内，且扩展名可供类型推断为图片。
// - 失败不抛异常：任何错误转成模型可读文本，失败自动回滚本次冷却占用（use 不加）。

import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

import {
  STICKER_COOLDOWN_MS,
  STICKER_MAX_BYTES,
  STICKER_MAX_STATE_ENTRIES,
  STICKER_PLUGIN_VERSION,
  buildSelectionFailureText,
  normalizeToolQuery,
  parseQqTargetScope,
  parseStickerRecords,
  parseStickerToolConfig,
  resolveStickerSelection
} from './policy.mjs'

function toolText(text, details) {
  return { content: [{ type: 'text', text }], details: details ?? {} }
}

function codedError(code, message) {
  const error = new Error(message ?? code)
  error.code = code
  return error
}

const UNSAFE_STATE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/** 日志脱敏：上游错误可能带本地路径/长 ID（openid 等），写网关日志前替换掉 */
function redactForLog(value) {
  return String(value ?? '')
    // 盘符/UNC/Unix 路径：一直脱敏到行尾或引号（覆盖含空格路径）
    .replace(/(?:[A-Za-z]:\\|\\\\|\/)[^\r\n"'<>]*/g, '<path>')
    .replace(/[0-9a-f]{16,}/gi, '<id>')
    .slice(0, 120)
}

export function createStickerToolRunner(options) {
  const config = parseStickerToolConfig(options?.config)
  if (!config) throw new Error('feiyu-sticker: invalid config')
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()
  const logger = typeof options?.logger === 'function' ? options.logger : () => {}
  const log = (message) => {
    try {
      logger(`[feiyu-sticker] ${message}`)
    } catch {
      /* 日志失败不影响发送 */
    }
  }

  /** 进程内串行队列：状态文件读改写与选图占用同一把锁 */
  let queue = Promise.resolve()
  const withLock = (task) => {
    const next = queue.then(task, task)
    queue = next.catch(() => undefined)
    return next
  }

  function readState() {
    try {
      const parsed = JSON.parse(readFileSync(config.statePath, 'utf8').replace(/^\uFEFF/, ''))
      const entries = Object.create(null)
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        for (const [id, raw] of Object.entries(parsed.entries)) {
          if (UNSAFE_STATE_KEYS.has(id)) continue
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
          entries[id] = {
            use: Number.isFinite(raw.use) && raw.use > 0 ? Math.floor(raw.use) : 0,
            lastSentAt: Number.isFinite(raw.lastSentAt) && raw.lastSentAt > 0 ? Math.floor(raw.lastSentAt) : 0,
            cooldownUntil:
              Number.isFinite(raw.cooldownUntil) && raw.cooldownUntil > 0
                ? Math.floor(raw.cooldownUntil)
                : 0,
            reservationId:
              typeof raw.reservationId === 'string'
                ? raw.reservationId.slice(0, 80)
                : ''
          }
        }
      }
      return { version: STICKER_PLUGIN_VERSION, entries }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') log('渠道状态文件读取失败，按空状态处理')
      return { version: STICKER_PLUGIN_VERSION, entries: {} }
    }
  }

  function writeStateEntries(entries) {
    // 有界：最多保留最近使用的 N 条，避免换过很多贴纸后状态文件无限增长
    const pruned = Object.fromEntries(
      Object.entries(entries)
        .sort((a, b) => {
          // 活跃占用优先保留（即使还没成功发送过、lastSentAt 为 0），其余按最近使用排序
          const aReserved = a[1]?.reservationId ? 1 : 0
          const bReserved = b[1]?.reservationId ? 1 : 0
          if (aReserved !== bReserved) return bReserved - aReserved
          return (b[1]?.lastSentAt ?? 0) - (a[1]?.lastSentAt ?? 0)
        })
        .slice(0, STICKER_MAX_STATE_ENTRIES)
    )
    mkdirSync(dirname(config.statePath), { recursive: true })
    const temp = `${config.statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    writeFileSync(
      temp,
      `${JSON.stringify({ version: STICKER_PLUGIN_VERSION, entries: pruned }, null, 2)}\n`,
      'utf8'
    )
    renameSync(temp, config.statePath)
  }

  /** 只读操作：stickerStore 是 stickers.json 的单一写者 */
  function readRecords() {
    try {
      return parseStickerRecords(readFileSync(config.metaPath, 'utf8'))
    } catch {
      log('表情包元数据读取失败（按空库处理）')
      return []
    }
  }

  /** 把选中的贴纸拷贝到媒体白名单目录，返回官方投递可用的本地路径 */
  function stageFile(record) {
    // realpath：防 stickersDir 内符号链接/联接目录指向目录外（前缀检查只能防字面量路径穿越）
    let stickersRoot
    try {
      stickersRoot = realpathSync(resolve(config.stickersDir))
    } catch {
      throw codedError('file-missing', 'sticker dir missing')
    }
    let source
    try {
      source = realpathSync(resolve(stickersRoot, record.file))
    } catch {
      throw codedError('file-missing', 'sticker file missing')
    }
    if (source !== stickersRoot && !source.startsWith(stickersRoot + sep)) {
      throw codedError('file-missing', 'sticker path outside root')
    }
    let sourceStat
    try {
      sourceStat = statSync(source)
    } catch {
      throw codedError('file-missing', 'sticker file missing')
    }
    if (!sourceStat.isFile() || sourceStat.size <= 0) {
      throw codedError('file-missing', 'sticker file invalid')
    }
    if (sourceStat.size > STICKER_MAX_BYTES) {
      throw codedError('file-too-large', 'sticker too large')
    }
    const cacheRoot = resolve(config.mediaCacheDir)
    mkdirSync(cacheRoot, { recursive: true })
    const extension = record.format === 'jpg' ? 'jpg' : record.format
    const destination = join(cacheRoot, `${record.id}.${extension}`)
    const temp = `${destination}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
    try {
      copyFileSync(source, temp)
      const copied = statSync(temp)
      if (!copied.isFile() || copied.size !== sourceStat.size) {
        throw codedError('stage-failed', 'sticker copy size mismatch')
      }
      renameSync(temp, destination)
      return destination
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        /* 清理临时文件失败不影响错误返回 */
      }
      if (error && typeof error.code === 'string' && ['file-missing', 'file-too-large', 'stage-failed'].includes(error.code)) {
        throw error
      }
      throw codedError('stage-failed', 'sticker copy failed')
    }
  }

  function pickAndReserve(query) {
    return withLock(() => {
      const records = readRecords()
      const state = readState()
      const at = Math.floor(now())
      const selection = resolveStickerSelection(records, state, query, at)
      if (!selection.ok) return selection
      const record = selection.record
      const previous = state.entries[record.id] ?? { use: 0, lastSentAt: 0, cooldownUntil: 0 }
      const reservedUntil = at + STICKER_COOLDOWN_MS
      // 唯一占用令牌：同一毫秒的旧回滚/旧提交也无法误伤新占用（仅靠 cooldownUntil 值会冲突）
      const reservationId = `r-${at}-${process.pid}-${Math.random().toString(16).slice(2, 10)}`
      const nextEntries = {
        ...state.entries,
        [record.id]: { ...previous, cooldownUntil: reservedUntil, reservationId }
      }
      try {
        writeStateEntries(nextEntries)
      } catch {
        log('渠道冷却状态写入失败，放弃本次发送（不绕过冷却）')
        return {
          ok: false,
          reason: 'state-write-failed',
          detail: '冷却状态无法写入',
          availableEmotions: selection.availableEmotions
        }
      }
      return {
        ok: true,
        record,
        reservedUntil,
        reservationId,
        previousCooldownUntil: previous.cooldownUntil,
        availableEmotions: selection.availableEmotions
      }
    })
  }

  /** 失败回滚冷却（CAS：仅当当前占用令牌仍是本次 reservationId 时恢复，绝不清理新占用） */
  function releaseReservation(id, expectedReservationId, restoreCooldownUntil) {
    return withLock(() => {
      const state = readState()
      const entry = state.entries[id]
      if (!entry || !entry.reservationId || entry.reservationId !== expectedReservationId) {
        return false
      }
      const restored =
        Number.isFinite(restoreCooldownUntil) && restoreCooldownUntil >= 0
          ? Math.floor(restoreCooldownUntil)
          : 0
      const at = Math.floor(now())
      try {
        writeStateEntries({
          ...state.entries,
          [id]: {
            ...entry,
            // 失败不记 use，但推进 lastSentAt 并写 10 分钟退避：否则反复失败的图会一直排最前、
            // 其它贴纸被饿死，且可能立刻重发同一张
            lastSentAt: Math.max(Number.isFinite(entry.lastSentAt) ? entry.lastSentAt : 0, at),
            cooldownUntil: Math.max(restored, at + STICKER_COOLDOWN_MS),
            reservationId: ''
          }
        })
        return true
      } catch {
        log('渠道冷却状态回滚写入失败（冷却稍后自然过期）')
        return false
      }
    })
  }

  /** 确认已发送：use+1、lastSentAt=now、不缩短已有更长冷却 */
  function commitSent(id, reservationId) {
    return withLock(() => {
      const state = readState()
      const entry = state.entries[id] ?? { use: 0, lastSentAt: 0, cooldownUntil: 0 }
      // 已存在占用令牌且不是本次 → 说明不是我们的占用，拒绝替别人的占用记账/清冷却
      if (entry.reservationId && entry.reservationId !== reservationId) return false
      const at = Math.floor(now())
      const next = {
        ...entry,
        use: (Number.isFinite(entry.use) ? entry.use : 0) + 1,
        lastSentAt: at,
        cooldownUntil: Math.max(
          Number.isFinite(entry.cooldownUntil) ? entry.cooldownUntil : 0,
          at + STICKER_COOLDOWN_MS
        ),
        reservationId: ''
      }
      try {
        writeStateEntries({ ...state.entries, [id]: next })
        return true
      } catch {
        log('渠道使用计数写入失败（图片已发送，不影响本次结果）')
        return false
      }
    })
  }

  async function execute({ params, ctx }) {
    try {
      const query = normalizeToolQuery(params)
      if (!config.stickersEnabled) {
        return toolText(
          '表情包功能当前已关闭，没有发送图片。请直接用文字回应，不要声称已发送表情包。',
          { ok: false, reason: 'stickers-disabled' }
        )
      }
      const targetTo =
        typeof ctx?.deliveryContext?.to === 'string' ? ctx.deliveryContext.to : ''
      const scope = parseQqTargetScope(targetTo, ctx?.sessionKey)
      if (scope === 'group' && !config.policy.replyEnabled) {
        return toolText('群聊回复当前已关闭，没有发送表情包。请直接用文字简短回应。', {
          ok: false,
          reason: 'group-replies-disabled'
        })
      }
      if (scope !== 'c2c' && scope !== 'group') {
        return toolText(
          '当前会话类型暂不支持发送表情包（只支持 QQ 私聊/群聊），没有发送图片。请直接用文字回应。',
          { ok: false, reason: 'unsupported-target', scope }
        )
      }
      if (!ctx?.delivery || typeof ctx.delivery.send !== 'function') {
        return toolText('当前会话不支持直接发送图片，没有发送表情包。请用文字如实说明。', {
          ok: false,
          reason: 'delivery-unavailable',
          scope
        })
      }

      const reserved = await pickAndReserve(query)
      if (!reserved.ok) {
        return toolText(buildSelectionFailureText(reserved), {
          ok: false,
          reason: reserved.reason,
          availableEmotions: reserved.availableEmotions ?? []
        })
      }
      const record = reserved.record

      let stagedPath
      try {
        stagedPath = stageFile(record)
      } catch (error) {
        await releaseReservation(record.id, reserved.reservationId, reserved.previousCooldownUntil)
        const reason = typeof error?.code === 'string' ? error.code : 'stage-failed'
        log(`表情包暂存失败（${reason}）`)
        return toolText(
          `表情包文件不可用（${reason === 'file-too-large' ? '文件超过 10MB' : '文件缺失或无法读取'}），没有发送图片。请用文字如实告诉用户这次没发出来。`,
          { ok: false, reason, id: record.id, name: record.name }
        )
      }

      try {
        await ctx.delivery.send({ mediaUrl: stagedPath })
      } catch (error) {
        await releaseReservation(record.id, reserved.reservationId, reserved.previousCooldownUntil)
        log(`投递失败：${redactForLog(error?.message ?? error)}`)
        return toolText(
          '表情包发送失败，没有发出图片。请用文字如实告诉用户这次没发出来，不要假装已发送。',
          { ok: false, reason: 'send-failed', id: record.id, name: record.name }
        )
      }

      await commitSent(record.id, reserved.reservationId)
      return toolText(
        `已将表情包「${record.name}」发送到当前 QQ 会话，用户已经看到图片。请只用一句简短自然的话回应，不要再发送图片或输出 MEDIA: 指令。`,
        { ok: true, id: record.id, name: record.name, emotion: record.emotion, scope }
      )
    } catch (error) {
      log(`执行异常：${redactForLog(error?.message ?? error)}`)
      return toolText(
        '表情包发送过程中出现异常，无法确认是否已发出。请用文字如实说明，不要假装已发送。',
        { ok: false, reason: 'internal-error' }
      )
    }
  }

  return {
    config,
    readRecordsForDescription: () => readRecords(),
    execute,
    // 验收可直接打内部状态机（不改公开工具面）
    _internal: { pickAndReserve, releaseReservation, commitSent, stageFile, readState }
  }
}
