// resources/obsidian/indexer-trigger.mjs —— 增量索引的批次去抖 + watcher 过滤（纯逻辑，可单测）
//
// 为什么单独抽出来：
// 1) 原实现 `triggerIncrementalIndex` 在「文件不存在」时直接 return，注释写「删除场景走 watcher」，
//    但 watcher 也走同一个入口 → 删除/改名永远不会触发 indexer，indexer.mjs 里
//    「已删除 → deleteFile」的分支因此不可达，删掉的笔记会一直留在检索库里。
// 2) 删除整批文件时「每路径一个 timer + 一个 indexer 子进程」会线性放大（实测 100 篇删除
//    峰值 50 个并发子进程）；这里改为**全局批次**：一段时间窗内的所有变动路径合成一次
//    indexer 调用，既保证删除清理，也避免进程风暴。
// 3) watcher 只过滤了 `.obsidian`，漏掉 Obsidian 回收站 `.trash` 等隐藏目录；统一用
//    isIgnoredNotePath 过滤所有以 `.` 开头的路径分量（与 indexer.scanVault 口径一致）。

/** 路径里任一真实分量以 `.` 开头（`.obsidian` / `.trash` / `.git`…）即视为隐藏，不索引 */
export function isIgnoredNotePath(relOrAbsPath) {
  const text = String(relOrAbsPath ?? '')
  if (!text) return true
  return text.split(/[\\/]+/).some((segment) => segment.startsWith('.'))
}

/**
 * watcher 事件 → 是否处理/去抖时长。
 * 只认 `.md`，且跳过隐藏目录；rename 事件去抖更长（新增/删除/改名都可能触发多次）。
 * @returns {{ relPath: string, debounceMs: number } | null}
 */
export function planWatchEvent({ eventType, filename }) {
  if (!filename) return null
  const relPath = String(filename)
  if (isIgnoredNotePath(relPath)) return null
  if (!relPath.toLowerCase().endsWith('.md')) return null
  return { relPath, debounceMs: eventType === 'rename' ? 2000 : 1500 }
}

/**
 * 批次去抖触发器：窗口内所有路径合并成一次 runIndexer(paths)。
 * - 不判断文件是否存在：存在 → 重建；不存在 → indexer 清理旧 chunk（删除的唯一入口）。
 * - 定时器 unref：不阻止 mcp-server 进程退出。
 * - runIndexer 抛错由 onError 兜底，绝不产生未捕获异常。
 */
export function createIndexerTrigger({ runIndexer, debounceMs = 1500, onError } = {}) {
  if (typeof runIndexer !== 'function') throw new TypeError('runIndexer 必须是函数')
  /** @type {Set<string>} */
  const pending = new Set()
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null

  function flush() {
    timer = null
    const paths = [...pending]
    pending.clear()
    if (!paths.length) return
    try {
      runIndexer(paths)
    } catch (error) {
      if (typeof onError === 'function') onError(error)
    }
  }

  /**
   * 触发某个绝对路径的增量索引（批次窗口内合并）。
   * **不在这里按隐藏目录过滤**：参数是绝对路径，祖先目录可能合法地以 `.` 开头；
   * 隐藏目录过滤由 watcher 的 planWatchEvent（相对路径）和写入方按 vault 相对路径负责。
   */
  function trigger(absPath, waitMs = debounceMs) {
    const text = String(absPath ?? '')
    if (!text) return
    pending.add(text)
    if (timer) return
    const delay = Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : debounceMs
    timer = setTimeout(flush, delay)
    timer.unref?.()
  }

  /** 停掉待触发批次（测试/退出用） */
  function cancelAll() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    pending.clear()
  }

  return { trigger, cancelAll, pendingCount: () => pending.size }
}