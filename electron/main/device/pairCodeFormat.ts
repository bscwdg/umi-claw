// electron/main/device/pairCodeFormat.ts —— 配对码的无依赖展示格式化（主/渲染共用）
//
// 为什么单独成文件：CharacterHardware.vue 在渲染端也要把 6 位码显示成 3+3 大号码，
// 而 pairCode.ts 顶层 import node:crypto，值导入会把 Node 内置模块拖进 Vue 渲染包。
// 这里只放不依赖 crypto 的字符串纯函数，主进程 pairCode.ts re-export，渲染端直接引本文件。

/**
 * 把 6 位码格式化成宿主卡片上的 3+3 分组大号码（如 `483 920`），便于用户与设备屏核对。
 * 只做展示；非法输入安全返回空串（模板用 v-if 保证只对合法码调用）。
 */
export function formatPairCodeForDisplay(code: string | undefined | null): string {
  if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return ''
  return `${code.slice(0, 3)} ${code.slice(3)}`
}
