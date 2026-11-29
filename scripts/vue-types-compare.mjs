// scripts/vue-types-compare.mjs —— `.vue` 类型门禁的纯判定（与副作用分离，便于验收直接打行为）
//
// 为什么抽出来：门禁最容易出的不是「报错不准」，而是「什么都没检查到也算过」——tsconfig 写坏时
// vue-tsc 会输出 `error TS18003: No inputs were found`（没有 `文件(行,列)` 前缀），如果把
// 「解析到 0 条带位置错误」当成「0 错误」，门禁就会整轮空转还报绿。
// 这里把「判定」与「跑子进程」分开：判定逻辑可以被 test/vue-types.accept.mjs 直接按行为测。

/** 解析结果：按文件计数 + 无位置诊断（TS18002/18003/5023 这类工程级错误） */
export function collectVueTypeErrors(text) {
  const files = new Map()
  const positionless = []
  for (const line of String(text).split(/\r?\n/)) {
    const withPosition = line.match(/^(.*?)\((\d+),(\d+)\): error TS(\d+):/)
    if (withPosition) {
      const file = withPosition[1].replace(/\\/g, '/')
      const item = files.get(file) ?? { count: 0, samples: [] }
      item.count += 1
      if (item.samples.length < 3) item.samples.push(line.trim())
      files.set(file, item)
      continue
    }
    // 无位置错误：`error TS18003: No inputs were found ...`（前面可能有 `> vue-tsc ... ` 之类前缀）
    if (/(^|:\s)error TS\d+:/.test(line)) positionless.push(line.trim())
  }
  const total = [...files.values()].reduce((sum, item) => sum + item.count, 0)
  return { files, positionless, total }
}

/** 上调基线必须显式说明理由（对齐 scripts/check-boundaries.mjs 的纪律） */
export function parseUpdateArgs(argv) {
  const allowRaise = argv.includes('--allow-raise')
  const noteIndex = argv.indexOf('--note')
  const note = noteIndex >= 0 ? String(argv[noteIndex + 1] ?? '') : ''
  return { allowRaise, note }
}

/**
 * 判定当前是否通过。
 *
 * 返回 `{ ok, reason, regressions, checkedFiles }`：
 * - 空跑（没有任何文件被检查）→ 不通过（`reason: 'no-files'`）
 * - 无位置诊断（工程级错误）→ 不通过
 * - 任一文件计数 > 基线 / 新文件有错 → 不通过
 */
export function evaluateVueTypes(current, baseline, options = {}) {
  const baselineFiles = baseline?.files ?? {}
  const baselineFileCount = Object.keys(baselineFiles).length
  const baselineTotal = Number(baseline?.total ?? 0)
  const minFiles = Number(options.minFiles ?? Math.min(baselineFileCount, 1))
  const regressions = []
  for (const [file, item] of current.files.entries()) {
    const allowed = Number(baselineFiles[file] ?? 0)
    if (item.count > allowed) regressions.push({ file, count: item.count, allowed, samples: item.samples })
  }
  if (current.positionless.length > 0) {
    return {
      ok: false,
      reason: 'positionless',
      regressions,
      checkedFiles: current.files.size,
      message: 'vue-tsc 输出了工程级错误（没有文件位置，通常是 tsconfig/include 写坏）'
    }
  }
  if (current.files.size < minFiles) {
    return {
      ok: false,
      reason: 'no-files',
      regressions,
      checkedFiles: current.files.size,
      message: `只解析到 ${current.files.size} 个文件（要求 ≥ ${minFiles}）：门禁可能空转`
    }
  }
  if (regressions.length > 0) {
    return {
      ok: false,
      reason: 'regressions',
      regressions,
      checkedFiles: current.files.size,
      message: `新增/加重了 .vue 类型错误（基线 total=${baselineTotal}，当前 total=${current.total}）`
    }
  }
  return {
    ok: true,
    reason: current.total < baselineTotal ? 'cleaner' : 'same',
    regressions: [],
    checkedFiles: current.files.size,
    message:
      current.total < baselineTotal
        ? `比基线更干净了（${current.total} < ${baselineTotal}）`
        : `无新增 .vue 类型错误（当前 ${current.total} = 基线 ${baselineTotal}）`
  }
}

/** 判定一次 `--update` 是否合法：上调必须 --allow-raise --note；空跑/工程级错误一律拒绝 */
export function evaluateUpdate(current, baseline, args) {
  const parsed = parseUpdateArgs(args)
  const baselineTotal = Number(baseline?.total ?? 0)
  const baselineFiles = baseline?.files ?? {}
  const increases = []
  for (const [file, item] of current.files.entries()) {
    const allowed = Number(baselineFiles[file] ?? 0)
    if (item.count > allowed) increases.push(`${file}: ${allowed} → ${item.count}`)
  }
  if (current.positionless.length > 0) {
    return { ok: false, reason: 'positionless', message: '工程级错误不允许写入基线（先把 tsconfig 修好）' }
  }
  if (current.files.size === 0) {
    return { ok: false, reason: 'no-files', message: '没有解析到任何文件，拒绝写入基线（会自废门禁）' }
  }
  if (current.total > baselineTotal || increases.length > 0) {
    if (!parsed.allowRaise || !parsed.note) {
      return {
        ok: false,
        reason: 'raise-without-note',
        increases,
        message:
          `上调基线必须显式说明理由：--allow-raise --note "<原因>"\n` +
          `  本次上调：total ${baselineTotal} → ${current.total}` +
          (increases.length ? `\n  按文件：${increases.join('；')}` : '')
      }
    }
    return { ok: true, reason: 'raise-allowed', increases, note: parsed.note }
  }
  return { ok: true, reason: 'tighten', increases }
}
