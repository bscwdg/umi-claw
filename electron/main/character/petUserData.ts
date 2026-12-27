// electron/main/character/petUserData.ts —— 删除全部时清理用户形象与 Codex 宠物包
//
// 为什么单独抽出来：删除全部成功路径会经历「渠道 CLI → 文件 → KV → 广播」多步；
// 目录清理与 KV 清理放在同一个纯 Node 函数里，验收可以直接造临时目录验证真实删除，
// 而不是只对 wiring 做源码子串断言。CLI 失败仍按既有设计中止并保留文件。

import { join } from 'node:path'
import { FISH_KEYS, type CharacterKv } from './types'
import { PET_PACK_DIR } from './petPack'
import { PET_APPEARANCE_DIR } from './petAppearance'

export interface PetUserDataCleanupOptions {
  /** `<dataDir>/character` */
  characterDir: string
  scope: 'values' | 'memory' | 'all'
  /** wiring 传入 removeSafe：失败会被收集，不在这里吞掉。 */
  remove: (path: string) => void
  kv: Pick<CharacterKv, 'set'>
  /** KV 清理完成后通知桌宠窗口重新读取（即使 KV 写失败也通知，让界面显示真实回退）。 */
  onCleared?: () => void
}

/**
 * 只有「删除全部」才清用户形象/宠物包；values/memory 分层删除必须保留它们。
 * 返回值只描述完成，不返回路径，避免调用方把清理当成可选。
 */
export async function clearPetUserDataForScope(
  options: PetUserDataCleanupOptions
): Promise<void> {
  if (options.scope !== 'all') return
  options.remove(join(options.characterDir, PET_APPEARANCE_DIR))
  options.remove(join(options.characterDir, PET_PACK_DIR))
  // 两处 KV 各自 try：第一处失败仍要继续清第二处，避免残留旧活动引用。
  try {
    await options.kv.set(FISH_KEYS.petAppearance, null)
  } catch {
    /* KV 失败不阻断删除流程；目录清理已写入失败收集器，由上层转 warning。 */
  }
  try {
    await options.kv.set(FISH_KEYS.petPack, null)
  } catch {
    /* 同上 */
  }
  options.onCleared?.()
}
