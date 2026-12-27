// src/character/pet/assets.ts —— 内置大肥鱼动作图集（随包开源素材）
//
// 素材来源：YunYueSama/codex-deepseek-pet（assets/whale），
// 大肥鱼项目署名许可 1.0（须署名、保留许可并说明修改）；
// 原始 PNG 已转码为 WebP（质量 90）。许可与修改说明见
// resources/character/licenses/codex-deepseek-pet/。
//
// 图集放在 renderer 的 public/character-pet/ 下（Vite 原样复制到 app://renderer/character-pet/），
// 不通过 JS import 绑定资源，UI 验收的 esbuild 环境不需要图片 loader。

/** 最终动作片段实际引用的 16 张图集（与 motion.ts 的 clips 对应） */
export const PET_ATLAS_NAMES = [
  'idle-front',
  'dense-idle',
  'inbetween-walk',
  'motion-turn',
  'dense-eat',
  'dense-wave',
  'inbetween-jump',
  'inbetween-sleep',
  'dense-dance',
  'dense-sneak',
  'story-hum',
  'story-meal',
  'story-token',
  'story-tail',
  'actions',
  'expressions'
] as const

export type PetAtlasName = (typeof PET_ATLAS_NAMES)[number]

/** 图集列数：idle-front 是 2 列，其余图集都是 4 列（与上游加载器一致） */
export const PET_ATLAS_COLUMNS: Record<PetAtlasName, number> = {
  'idle-front': 2,
  'dense-idle': 4,
  'inbetween-walk': 4,
  'motion-turn': 4,
  'dense-eat': 4,
  'dense-wave': 4,
  'inbetween-jump': 4,
  'inbetween-sleep': 4,
  'dense-dance': 4,
  'dense-sneak': 4,
  'story-hum': 4,
  'story-meal': 4,
  'story-token': 4,
  'story-tail': 4,
  actions: 4,
  expressions: 4
}

/** 图集/立绘的静态资源根路径（相对当前文档，开发态与 app:// 都适用） */
export const PET_ASSET_ROOT = './character-pet/'

export function petAtlasUrl(name: PetAtlasName): string {
  return `${PET_ASSET_ROOT}${name}.webp`
}

/** 角色页与动画加载失败时用的静态立绘 */
export const PET_PORTRAIT_URL = `${PET_ASSET_ROOT}portrait.webp`
