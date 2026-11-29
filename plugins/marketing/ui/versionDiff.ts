// plugins/marketing/ui/versionDiff.ts —— 版本对比（逐行 LCS diff，纯函数、可测）
//
// 为什么自己写：渲染端不想为「看两版差在哪」引入 diff 依赖（插件 UI 要保持零额外依赖）。
// 版本行本身不大（正文通常 < 400 行），O(n*m) LCS 足够；超长内容直接降级成提示，
// 避免在一次点击里做上百万格 DP。

export type DiffType = 'same' | 'add' | 'del'

export interface DiffRow {
  type: DiffType
  text: string
}

/** 超过这个行数就不做逐行对比（DP 是 n*m，长文会卡 UI） */
export const DIFF_MAX_LINES = 400

/** 统一按 \n 切行；保留空行（空行也是内容差异的一部分） */
function splitLines(text: string): string[] {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n')
  if (!normalized) return []
  return normalized.split('\n')
}

/**
 * 逐行 diff：`before` 是旧版本，`after` 是当前编辑框。
 * `add` = 新版多出来的行，`del` = 旧版被删掉的行。
 */
export function diffLines(before: string | null | undefined, after: string | null | undefined): DiffRow[] {
  const a = splitLines(before ?? '')
  const b = splitLines(after ?? '')
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) {
    return [{ type: 'same', text: `（内容较长：${a.length} 行 → ${b.length} 行，已跳过逐行对比）` }]
  }
  // LCS DP：dp[i][j] = a[i..] 与 b[j..] 的最长公共子序列长度
  const n = a.length
  const m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const rows: DiffRow[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ type: 'same', text: a[i] })
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: 'del', text: a[i] })
      i += 1
    } else {
      rows.push({ type: 'add', text: b[j] })
      j += 1
    }
  }
  while (i < n) {
    rows.push({ type: 'del', text: a[i] })
    i += 1
  }
  while (j < m) {
    rows.push({ type: 'add', text: b[j] })
    j += 1
  }
  return rows
}

/** 统计改动行数（UI 用它显示「+3 / -1」） */
export function diffStats(rows: DiffRow[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const row of rows) {
    if (row.type === 'add') added += 1
    else if (row.type === 'del') removed += 1
  }
  return { added, removed }
}
