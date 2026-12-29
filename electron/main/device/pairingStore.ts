// electron/main/device/pairingStore.ts —— 设备配对记录持久化（只存 token 哈希）
//
// 文件：<dataDir>/character/device-bridge.json
// - 原子写：先写临时文件再 rename，避免半截 JSON；
// - 只存 SHA-256 哈希、设备元数据；不存明文 token；
// - 损坏/不可读时返回空记录，让设备走重新配对（不会自动信任旧 token）。

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DEVICE_ID_PATTERN } from './protocol'
import type { DevicePairingRecord } from './pairing'

export interface DevicePairingStoreFile {
  version: 1
  devices: DevicePairingRecord[]
}

const TOKEN_HASH_RE = /^[0-9a-f]{64}$/

/** 配对记录的唯一路径来源（index 启动、删除全部清理共用） */
export function devicePairingFilePath(dataDir: string): string {
  return join(dataDir, 'character', 'device-bridge.json')
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim().slice(0, 80)
  return text || undefined
}

/** 读取并校验记录；任何损坏都降级为空，不让畸形文件阻断设备桥启动 */
export function readPairingStore(filePath: string): DevicePairingRecord[] {
  if (!existsSync(filePath)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    const rawDevices =
      parsed && typeof parsed === 'object' && Array.isArray((parsed as { devices?: unknown }).devices)
        ? (parsed as { devices: unknown[] }).devices
        : []
    const records: DevicePairingRecord[] = []
    for (const raw of rawDevices) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const deviceId = typeof item.deviceId === 'string' ? item.deviceId : ''
      const tokenHash = typeof item.tokenHash === 'string' ? item.tokenHash : ''
      const pairedAt = typeof item.pairedAt === 'number' ? item.pairedAt : NaN
      if (!DEVICE_ID_PATTERN.test(deviceId) || !TOKEN_HASH_RE.test(tokenHash) || !Number.isFinite(pairedAt)) {
        continue
      }
      const name = cleanText(item.name)
      const firmware = cleanText(item.firmware)
      records.push({
        deviceId,
        tokenHash,
        pairedAt,
        ...(name ? { name } : {}),
        ...(firmware ? { firmware } : {})
      })
    }
    return records
  } catch {
    return []
  }
}

/** 原子写入；调用方负责只传入哈希记录（绝不传明文 token） */
export function writePairingStore(filePath: string, records: DevicePairingRecord[]): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  const payload: DevicePairingStoreFile = {
    version: 1,
    devices: records.map((record) => ({
      deviceId: record.deviceId,
      tokenHash: record.tokenHash,
      pairedAt: record.pairedAt,
      ...(record.name ? { name: record.name } : {}),
      ...(record.firmware ? { firmware: record.firmware } : {})
    }))
  }
  try {
    const fd = openSync(tmp, 'w')
    try {
      writeSync(fd, `${JSON.stringify(payload, null, 2)}\n`, null, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, filePath)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    throw error
  }
}
