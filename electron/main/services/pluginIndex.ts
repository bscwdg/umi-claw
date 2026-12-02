// electron/main/services/pluginIndex.ts —— C4 静态签名索引（官方/伙伴）
//
// 索引只读、不联网：官方/伙伴签名 JSON 随包或手动导入，验签后才展示可安装版本。
// 索引 schema 与签名原文固定，避免 C4/C6 各写一套。

import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { PluginKeyring } from './pluginPackage'
import { isSafeRevocationId } from './revocationId'

export interface PluginIndexEntry {
  id: string
  version: string
  url: string
  sha256: string
  size?: number
}

export interface PluginIndexRevocation {
  kind: 'key' | 'fingerprint'
  id: string
  reason?: string
  /** ISO-8601；缺省按读到索引的时间记 */
  at?: string
}

export interface PluginIndex {
  schema: 1
  generatedAt: string
  entries: PluginIndexEntry[]
  /** C4/C8：签名索引可携带吊销名单，plugin:index 验签后落到本地 plugin-revocations.json（source:index） */
  revoked?: PluginIndexRevocation[]
}

export interface PluginIndexEnvelope {
  index: PluginIndex
  keyId: string
  alg: 'ed25519'
  signature: string
}

export function canonicalIndexPayload(index: PluginIndex): string {
  const payload: Record<string, unknown> = {
    schema: index.schema,
    generatedAt: index.generatedAt,
    entries: [...index.entries].sort((a, b) => (a.id + '@' + a.version < b.id + '@' + b.version ? -1 : 1))
  }
  // 旧索引没有 revoked 时保持原文不变（避免破坏已签发的 v1 索引）
  if (index.revoked !== undefined) {
    // 固定字段顺序 + 缺省键也写入（reason:'' / at:null）：空 reason 与缺省不再有
    // canonical 二义性，签名覆盖所有语义字段。
    payload.revoked = [...index.revoked]
      .sort((a, b) => (a.kind + ':' + a.id < b.kind + ':' + b.id ? -1 : 1))
      .map((r) => ({ kind: r.kind, id: r.id, reason: r.reason ?? '', at: r.at ?? null }))
  }
  return JSON.stringify(payload)
}

export function verifyPluginIndex(
  envelope: PluginIndexEnvelope,
  keyring: PluginKeyring
): { ok: true; index: PluginIndex } | { ok: false; code: string; message: string } {
  if ((envelope as unknown as { schema?: unknown }).schema !== undefined) {
    return { ok: false, code: 'INDEX_INVALID', message: '多余 schema 字段' }
  }
  if (envelope.alg !== 'ed25519') return { ok: false, code: 'INDEX_INVALID', message: 'alg' }
  const key = keyring.keys[envelope.keyId]
  if (!key) return { ok: false, code: 'INDEX_KEY_UNKNOWN', message: envelope.keyId }
  const index = envelope.index
  if (!index || index.schema !== 1 || !Array.isArray(index.entries)) {
    return { ok: false, code: 'INDEX_INVALID', message: 'schema/entries' }
  }
  for (const entry of index.entries) {
    if (!entry.id || !entry.version || !entry.url || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      return { ok: false, code: 'INDEX_INVALID', message: JSON.stringify(entry) }
    }
  }
  if (index.revoked !== undefined) {
    if (!Array.isArray(index.revoked)) return { ok: false, code: 'INDEX_INVALID', message: 'revoked' }
    const seen = new Set<string>()
    for (const revocation of index.revoked) {
      if (!revocation || (revocation.kind !== 'key' && revocation.kind !== 'fingerprint')) {
        return { ok: false, code: 'INDEX_INVALID', message: 'revoked.kind' }
      }
      if (typeof revocation.id !== 'string' || !isSafeRevocationId(revocation.id)) {
        return { ok: false, code: 'INDEX_INVALID', message: 'revoked.id' }
      }
      if (revocation.reason !== undefined) {
        if (typeof revocation.reason !== 'string' || revocation.reason.length > 500 || /[\u0000-\u001f\u007f]/.test(revocation.reason)) {
          return { ok: false, code: 'INDEX_INVALID', message: 'revoked.reason' }
        }
      }
      if (revocation.at !== undefined) {
        if (
          typeof revocation.at !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(revocation.at) ||
          Number.isNaN(Date.parse(revocation.at))
        ) {
          return { ok: false, code: 'INDEX_INVALID', message: 'revoked.at' }
        }
      }
      const dedupe = revocation.kind + ':' + revocation.id
      if (seen.has(dedupe)) return { ok: false, code: 'INDEX_INVALID', message: 'revoked.duplicate' }
      seen.add(dedupe)
    }
  }
  try {
    const publicKey = createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' })
    const ok = verify(
      null,
      Buffer.from(canonicalIndexPayload(index), 'utf8'),
      publicKey,
      Buffer.from(envelope.signature, 'base64')
    )
    if (!ok) return { ok: false, code: 'INDEX_SIGNATURE_MISMATCH', message: '签名不匹配' }
  } catch (e) {
    return { ok: false, code: 'INDEX_INVALID', message: (e as Error).message }
  }
  return { ok: true, index }
}

export function readPluginIndex(file: string): PluginIndexEnvelope | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as PluginIndexEnvelope
  } catch {
    return null
  }
}
