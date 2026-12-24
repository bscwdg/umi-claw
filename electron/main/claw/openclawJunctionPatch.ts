// electron/main/claw/openclawJunctionPatch.ts —— 启动前幂等热修 OpenClaw 插件依赖 junction 自检
//
// 为什么需要：OpenClaw 2026.11.x 的插件抓取代码（dist/plugin-generation-*.mjs、
// dist/plugins/plugin-generation-preparation.worker.js）在 Windows 上先
// fs.symlinkSync(target, link, 'junction')，再用 `lstatSync(link).isSymbolicLink()` +
// 非 native `realpathSync` 做自检。但 Node >=24.16 / >=26 在 Windows 创建的 junction
// 目标写成 `\??\Global\...`：lstat 把它当普通目录、非 native realpathSync 返回链接自身，
// 自检必然失败，网关启动时所有带运行期依赖的插件（微信/QQ 等渠道）都会报
// PluginDependencyLinkError 而拒绝加载（2026-11-15 本机 2026.11.1/2026.11.3 实测）。
// 更新链路（update repair / doctor）与首次启动都可能先于网关跑这些 CLI，所以
// downloadManager / clawManager 在相应命令前也会调用本模块（失败均不阻断）。
//
// 覆盖的目标（2026-12-02 扩到上游 2026.11.13 改版后的抓取产物与 worker）：
//   - dist/plugin-generation-artifact-*.mjs          旧版抓取产物（空格可读锚点）
//   - dist/plugin-generation-file-capture-*.mjs      新版抓取产物（minified，fs./e/t）
//   - dist/plugins/plugin-generation-preparation.worker.js  worker（minified，q./Y.；整目录扫描）
//   - dist/plugin-source-admission-store-*.mjs       2026.12.18 原生准入的 native linkHost
//   - 2026.12.18 worker 的 "Plugin native host link" 原生准入路径
//   - 手工热修过（平台原生 realpath 分支）的文件识别为 already-patched，不重复改写
//
// 为什么备份放在 dist 外：OpenClaw 用 dist/postinstall-content-inventory.json 记录
// dist 内每个文件的 sha256/size 并在 update/triage/daemon 路径校验。若把 .umi-orig
// 留在 dist，校验会把“多出来的备份文件”当损坏；因此备份统一放
// data/openclaw/.umi-patch-backups/，同时补丁后同步更新 inventory 里该文件中
// 的 sha256/size（相对路径含 `dist/` 前缀；dist/plugins 子目录同样按相对路径匹配），
// 让核心包对自身内容保持自洽（inventory 文件本身不在清单内）。
//
// 安全边界：只有锚点精确命中 1 次（旧=1/新=0）才写；上游改代码、锚点重复、
// 新旧标记并存（部分补丁）一律 unsupported 保持原文件不动；任何失败都不阻断
// 调用方（fail-open）。补丁后首次 capture 与复用 capture 的启动都实测可加载渠道
// （2026-11-15 两次冷启动验证）。

import { createHash } from 'crypto'
import { promises as fs } from 'fs'
import { basename, dirname, join, relative } from 'path'
import { openClawPaths } from '../openClawPaths'
import type { ClawLogger } from './deps'

const CORE_DIST_REL = join('node_modules', 'openclaw', 'dist')
const CONTENT_INVENTORY_NAME = 'postinstall-content-inventory.json'
const BACKUP_DIR_NAME = '.umi-patch-backups'

// 锚点必须与上游 dist 原文逐字一致（含双引号与反引号模板）；命中数不是 1 就视为
// 未知版本，保持原文件不动。
const ORIGINAL_VERIFY =
  'if (!fs.lstatSync(link).isSymbolicLink() || fs.realpathSync(link) !== fs.realpathSync(target)) throw new Error(`Dependency link does not resolve to its captured target: ${link}`);'

// 补丁后的同一行：Windows 只比较 native realpath（能穿透 `\??\Global\` junction），
// 其他平台保持上游原判断。整行同时充当「已补丁」探针，重复执行直接跳过。
const PATCHED_VERIFY =
  'if (process.platform === "win32" ? (fs.realpathSync.native(link) !== fs.realpathSync.native(target)) : (!fs.lstatSync(link).isSymbolicLink() || fs.realpathSync(link) !== fs.realpathSync(target))) throw new Error(`Dependency link does not resolve to its captured target: ${link}`);'

// 2026.11.x 上游 dist 的真实锚点（从 data/openclaw/.umi-patch-backups 的 pre-repair
// 原始文件提取；file-capture/worker 是压缩后的 minified 版本，与 artifact 的旧锚点不同）。
// 补丁后统一包一层 Windows 原生 realpath 分支，避免 \??\Global\ junction 自检失败。
const FC_ORIGINAL = 'if(!fs.lstatSync(e).isSymbolicLink()||(n?normalize(path.resolve(path.dirname(e),fs.readlinkSync(e)))!==normalize(path.resolve(t))||normalize(fs.realpathSync(n))!==normalize(n):fs.realpathSync(e)!==fs.realpathSync(t)))throw new Error(`Dependency link does not resolve to its captured target: ${e}`);'
const FC_PATCHED = 'if(process.platform=="win32"?(fs.realpathSync.native(e)!==fs.realpathSync.native(t)):(!fs.lstatSync(e).isSymbolicLink()||(n?normalize(path.resolve(path.dirname(e),fs.readlinkSync(e)))!==normalize(path.resolve(t))||normalize(fs.realpathSync(n))!==normalize(n):fs.realpathSync(e)!==fs.realpathSync(t))))throw new Error(`Dependency link does not resolve to its captured target: ${e}`);'
const PW_ORIGINAL = 'if(!q.lstatSync(e).isSymbolicLink()||(n?normalize(Y.resolve(Y.dirname(e),q.readlinkSync(e)))!==normalize(Y.resolve(t))||normalize(q.realpathSync(n))!==normalize(n):q.realpathSync(e)!==q.realpathSync(t)))throw Error(`Dependency link does not resolve to its captured target: ${e}`);'
const PW_PATCHED = 'if(process.platform=="win32"?(q.realpathSync.native(e)!==q.realpathSync.native(t)):(!q.lstatSync(e).isSymbolicLink()||(n?normalize(Y.resolve(Y.dirname(e),q.readlinkSync(e)))!==normalize(Y.resolve(t))||normalize(q.realpathSync(n))!==normalize(n):q.realpathSync(e)!==q.realpathSync(t))))throw Error(`Dependency link does not resolve to its captured target: ${e}`);'

// 2026.12.18 的 preparation worker 重新压缩后变量名变成 G/q，自检位置不变。
// 不能直接复用 2026.11.13 的 PW_ORIGINAL；旧锚点缺失会被保守判 unsupported。
const PW_2026_12_ORIGINAL = 'if(!G.lstatSync(e).isSymbolicLink()||(n?normalize(q.resolve(q.dirname(e),G.readlinkSync(e)))!==normalize(q.resolve(t))||normalize(G.realpathSync(n))!==normalize(n):G.realpathSync(e)!==G.realpathSync(t)))throw Error(`Dependency link does not resolve to its captured target: ${e}`);'
const PW_2026_12_PATCHED = 'if(process.platform=="win32"?(G.realpathSync.native(e)!==G.realpathSync.native(t)):(!G.lstatSync(e).isSymbolicLink()||(n?normalize(q.resolve(q.dirname(e),G.readlinkSync(e)))!==normalize(q.resolve(t))||normalize(G.realpathSync(n))!==normalize(n):G.realpathSync(e)!==G.realpathSync(t))))throw Error(`Dependency link does not resolve to its captured target: ${e}`);'

// 2026.12.18 新增的 linkHost 自检也先 lstat().isSymbolicLink() 再比 realpath；Node 26
// 的非标准/标准 junction 在该判据上不稳定。Windows 侧改为允许目录 reparse，并用
// native realpath 比较目标，其他平台保持上游原逻辑。
const WORKER_LINK_HOST_ORIGINAL = 'if(c?.isSymbolicLink())try{if(G.realpathSync(s)===e)return}'
const WORKER_LINK_HOST_PATCHED = 'if(c?.isSymbolicLink()||process.platform=="win32"&&c?.isDirectory())try{if((process.platform=="win32"?G.realpathSync.native(s)===G.realpathSync.native(e):G.realpathSync(s)===e))return}'
const WORKER_LINK_HOST_RECHECK_ORIGINAL = 'if(n||c&&!c.isSymbolicLink())throw Error(`Plugin host link does not resolve to its prepared host: ${s}`)'
const WORKER_LINK_HOST_RECHECK_PATCHED = 'if((n||c&&!c.isSymbolicLink())&&!(process.platform=="win32"&&c.isDirectory()))throw Error(`Plugin host link does not resolve to its prepared host: ${s}`)'
const WORKER_LINK_HOST_UNLINK_ORIGINAL = 'c&&G.unlinkSync(s),G.symlinkSync(e,s,`junction`)'
const WORKER_LINK_HOST_UNLINK_PATCHED = 'c&&(process.platform=="win32"&&c.isDirectory()?G.rmSync(s,{recursive:!0,force:!0}):G.unlinkSync(s)),G.symlinkSync(e,s,`junction`)'
const SOURCE_LOOKUP_LINK_HOST_ORIGINAL = 'if(s?.isSymbolicLink())try{if(fs.realpathSync(o)===e)return}'
const SOURCE_LOOKUP_LINK_HOST_PATCHED = 'if(s?.isSymbolicLink()||process.platform=="win32"&&s?.isDirectory())try{if((process.platform=="win32"?fs.realpathSync.native(o)===fs.realpathSync.native(e):fs.realpathSync(o)===e))return}'
const SOURCE_LOOKUP_LINK_HOST_RECHECK_ORIGINAL = 'if(n||s&&!s.isSymbolicLink())throw new Error(`Plugin host link does not resolve to its prepared host: ${o}`)'
const SOURCE_LOOKUP_LINK_HOST_RECHECK_PATCHED = 'if((n||s&&!s.isSymbolicLink())&&!(process.platform=="win32"&&s.isDirectory()))throw new Error(`Plugin host link does not resolve to its prepared host: ${o}`)'
const SOURCE_LOOKUP_LINK_HOST_UNLINK_ORIGINAL = 'if(s)fs.unlinkSync(o);fs.symlinkSync(e,o,`junction`)'
const SOURCE_LOOKUP_LINK_HOST_UNLINK_PATCHED = 'if(s)process.platform=="win32"&&s.isDirectory()?fs.rmSync(o,{recursive:true,force:true}):fs.unlinkSync(o);fs.symlinkSync(e,o,`junction`)'

// 依赖 junction 在 captured 侧必须解析到真实目录后再按 linkTo 归并；否则 alias
// 路径会把同一批文件再计一遍，触发 Native plugin directory changed during admission。
const WORKER_INSPECT_ORIGINAL = 'visit=(e,n,u,d=!1)=>{let f=G.realpathSync(e);if(c&&U(c,f))return;'
const WORKER_INSPECT_PATCHED = 'visit=(e,n,u,d=!1)=>{let f=process.platform=="win32"?G.realpathSync.native(e):G.realpathSync(e);if(c&&U(c,f))return;'

// 2026.12.18 的原生准入 linkHost（错误文案带 "native"）是另一条不经过
// lstat().isSymbolicLink() 的路径：直接比较 capturedRoot/node_modules/openclaw 与
// prepared host。Windows junction 上非 native realpath 返回链接自身，重启网关时会误判
// host link 未指向 host，导致 acpx 等带原生依赖的插件在 gateway 冷启动时加载失败。
const WORKER_NATIVE_LINK_HOST_ORIGINAL = 'a;if(i)try{a=G.realpathSync(r)}catch(e){if(!i.isSymbolicLink()||!Nt(e,`ENOENT`))throw e}if(n&&a!==x)throw Error(`Plugin native host link does not resolve to its prepared host: ${r}`)'
const WORKER_NATIVE_LINK_HOST_PATCHED = 'a;if(i)try{a=process.platform=="win32"?G.realpathSync.native(r):G.realpathSync(r)}catch(e){if(!i.isSymbolicLink()||!Nt(e,`ENOENT`))throw e}if(n&&a!==x)throw Error(`Plugin native host link does not resolve to its prepared host: ${r}`)'
const ADMISSION_STORE_NATIVE_LINK_HOST_ORIGINAL = 'let a;if(i)try{a=fs.realpathSync(r)}catch(e){if(!i.isSymbolicLink()||!hasErrnoCode(e,`ENOENT`))throw e}if(n&&a!==y)throw new Error(`Plugin native host link does not resolve to its prepared host: ${r}`)'
const ADMISSION_STORE_NATIVE_LINK_HOST_PATCHED = 'let a;if(i)try{a=process.platform=="win32"?fs.realpathSync.native(r):fs.realpathSync(r)}catch(e){if(!i.isSymbolicLink()||!hasErrnoCode(e,`ENOENT`))throw e}if(n&&a!==y)throw new Error(`Plugin native host link does not resolve to its prepared host: ${r}`)'

interface PatchRule {
  id: string
  /** 相对 dist 的路径（/ 分隔）是否命中本规则 */
  match: (relPath: string) => boolean
  original: string
  patched: string
  /** 用于把 nativeMarker 限定在「依赖链接自检」上下文里，避免文件其它位置误判 */
  contextAnchor?: string
  /** 路径模式会命中同族 barrel/非目标文件时，只有内容含锚点才计入扫描 */
  optional?: boolean
}

const RULES: PatchRule[] = [
  {
    id: 'artifact-legacy',
    match: (relPath) => /^plugin-generation-artifact-[^/\\]+\.mjs$/.test(relPath),
    original: ORIGINAL_VERIFY,
    patched: PATCHED_VERIFY,
    contextAnchor: 'Dependency link does not resolve'
  },
  {
    id: 'file-capture',
    match: (relPath) => /^plugin-generation-file-capture-[^/\\]+\.mjs$/.test(relPath),
    original: FC_ORIGINAL,
    patched: FC_PATCHED,
    contextAnchor: 'Dependency link does not resolve'
  },
  {
    id: 'preparation-worker',
    match: (relPath) => relPath === 'plugins/plugin-generation-preparation.worker.js',
    original: PW_ORIGINAL,
    patched: PW_PATCHED,
    contextAnchor: 'Dependency link does not resolve'
  },
  {
    id: 'preparation-worker-2026-12',
    match: (relPath) => relPath === 'plugins/plugin-generation-preparation.worker.js',
    original: PW_2026_12_ORIGINAL,
    patched: PW_2026_12_PATCHED,
    contextAnchor: 'Dependency link does not resolve'
  },
  {
    id: 'preparation-worker-link-host',
    match: (relPath) => relPath === 'plugins/plugin-generation-preparation.worker.js',
    original: WORKER_LINK_HOST_ORIGINAL,
    patched: WORKER_LINK_HOST_PATCHED
  },
  {
    id: 'preparation-worker-link-host-recheck',
    match: (relPath) => relPath === 'plugins/plugin-generation-preparation.worker.js',
    original: WORKER_LINK_HOST_RECHECK_ORIGINAL,
    patched: WORKER_LINK_HOST_RECHECK_PATCHED
  },
  {
    id: 'preparation-worker-link-host-unlink',
    match: (relPath) => relPath === 'plugins/plugin-generation-preparation.worker.js',
    original: WORKER_LINK_HOST_UNLINK_ORIGINAL,
    patched: WORKER_LINK_HOST_UNLINK_PATCHED
  },
  {
    id: 'preparation-worker-inspect-directory',
    match: (relPath) => relPath === 'plugins/plugin-generation-preparation.worker.js',
    original: WORKER_INSPECT_ORIGINAL,
    patched: WORKER_INSPECT_PATCHED
  },
  {
    id: 'preparation-worker-native-link-host',
    match: (relPath) => relPath === 'plugins/plugin-generation-preparation.worker.js',
    original: WORKER_NATIVE_LINK_HOST_ORIGINAL,
    patched: WORKER_NATIVE_LINK_HOST_PATCHED
  },
  {
    id: 'admission-store-native-link-host',
    match: (relPath) => /^plugin-source-admission-store-[^/\\]+\.mjs$/.test(relPath),
    original: ADMISSION_STORE_NATIVE_LINK_HOST_ORIGINAL,
    patched: ADMISSION_STORE_NATIVE_LINK_HOST_PATCHED
  },
  {
    id: 'source-lookup-link-host',
    match: (relPath) => /^plugin-generation-source-lookup-[^/\\]+\.mjs$/.test(relPath),
    original: SOURCE_LOOKUP_LINK_HOST_ORIGINAL,
    patched: SOURCE_LOOKUP_LINK_HOST_PATCHED,
    optional: true
  },
  {
    id: 'source-lookup-link-host-recheck',
    match: (relPath) => /^plugin-generation-source-lookup-[^/\\]+\.mjs$/.test(relPath),
    original: SOURCE_LOOKUP_LINK_HOST_RECHECK_ORIGINAL,
    patched: SOURCE_LOOKUP_LINK_HOST_RECHECK_PATCHED,
    optional: true
  },
  {
    id: 'source-lookup-link-host-unlink',
    match: (relPath) => /^plugin-generation-source-lookup-[^/\\]+\.mjs$/.test(relPath),
    original: SOURCE_LOOKUP_LINK_HOST_UNLINK_ORIGINAL,
    patched: SOURCE_LOOKUP_LINK_HOST_UNLINK_PATCHED,
    optional: true
  },
  {
    id: 'native-resource-link-host',
    match: (relPath) =>
      /^native-resource-private\/plugin-package-metadata-capture-[^/\\]+\.mjs$/.test(relPath),
    original: SOURCE_LOOKUP_LINK_HOST_ORIGINAL,
    patched: SOURCE_LOOKUP_LINK_HOST_PATCHED,
    optional: true
  },
  {
    id: 'native-resource-link-host-recheck',
    match: (relPath) =>
      /^native-resource-private\/plugin-package-metadata-capture-[^/\\]+\.mjs$/.test(relPath),
    original: SOURCE_LOOKUP_LINK_HOST_RECHECK_ORIGINAL,
    patched: SOURCE_LOOKUP_LINK_HOST_RECHECK_PATCHED,
    optional: true
  },
  {
    id: 'native-resource-link-host-unlink',
    match: (relPath) =>
      /^native-resource-private\/plugin-package-metadata-capture-[^/\\]+\.mjs$/.test(relPath),
    original: SOURCE_LOOKUP_LINK_HOST_UNLINK_ORIGINAL,
    patched: SOURCE_LOOKUP_LINK_HOST_UNLINK_PATCHED,
    optional: true
  },
]

function matchRules(relPath: string): PatchRule[] {
  const normalized = relPath.replace(/\\/g, '/')
  return RULES.filter((rule) => rule.match(normalized))
}

// 手工热修形态 = `process.platform==="win32" ? <native realpath 比较> : <原判据>`
// 必须要求「平台分支里含 native realpath **比较**」（`...native(a)!==...`）：真机 worker 有
// 12 个 native 调用，只看第一个会把 236KB 的手工补丁误判 unsupported；反过来只看"附近有
// native"会把 18:35 的坏变体（win32 ? lstatSync(e).isDirectory()）或只调用不比较的形态误判。
const NATIVE_BRANCH_RE =
  /process\.platform\s*===\s*(?:'win32'|"win32"|`win32`)\s*\?[^:]{0,260}?realpathSync\.native\([^)]*\)\s*!==/g

/** 是否已被「手工热修」成平台原生分支（无法用固定 patched 锚点精确匹配） */
function looksManuallyPatched(source: string, rule: PatchRule): boolean {
  if (!rule.contextAnchor) return false
  const contextIdx = source.indexOf(rule.contextAnchor)
  if (contextIdx < 0) return false
  NATIVE_BRANCH_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = NATIVE_BRANCH_RE.exec(source)) !== null) {
    // 取离「依赖链接自检」锚点最近的分支；窗口防别的函数里合法 native 调用误判
    if (Math.abs(match.index - contextIdx) <= 2000) return true
  }
  return false
}
const BACKUP_SUFFIX = '.umi-orig'

export type OpenClawJunctionPatchStatus = 'patched' | 'already-patched' | 'unsupported' | 'error'

export interface OpenClawJunctionPatchResult {
  file: string
  status: OpenClawJunctionPatchStatus
  detail?: string
  /** 命中的补丁规则 id（诊断用；未命中为 undefined） */
  rule?: string
}

export interface OpenClawJunctionPatchSummary {
  scanned: number
  patched: number
  alreadyPatched: number
  unsupported: number
  errors: number
  results: OpenClawJunctionPatchResult[]
}

export function emptyOpenClawJunctionPatchSummary(): OpenClawJunctionPatchSummary {
  return { scanned: 0, patched: 0, alreadyPatched: 0, unsupported: 0, errors: 0, results: [] }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let index = 0
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1
    index += needle.length
  }
  return count
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await fs.stat(path)).isFile()
  } catch {
    return false
  }
}

function coreDistDir(dataDir: string): string {
  return join(openClawPaths.installDir(dataDir), CORE_DIST_REL)
}

function backupDir(dataDir: string): string {
  return join(openClawPaths.installDir(dataDir), BACKUP_DIR_NAME)
}

/**
 * 补丁会改变 dist 内文件的 size/sha256；OpenClaw 的 update/triage/daemon 路径会拿
 * dist/postinstall-content-inventory.json 校验一致性，所以补丁后把该文件的条目同步
 * 成新值。inventory 文件自身不在清单内，不会形成自引用。失败只返回 'error' 由调用方
 * 写日志，不阻断补丁。
 */
async function syncInventoryEntry(
  distDir: string,
  file: string
): Promise<'updated' | 'unchanged' | 'skipped' | 'error'> {
  const inventoryPath = join(distDir, CONTENT_INVENTORY_NAME)
  if (!(await isFile(inventoryPath))) return 'skipped'
  try {
    const raw = await fs.readFile(inventoryPath, 'utf-8')
    const entries = JSON.parse(raw) as Array<{
      path?: unknown
      sha256?: unknown
      size?: unknown
      mode?: unknown
    }>
    if (!Array.isArray(entries)) return 'error'
    const relativePath = 'dist/' + relative(distDir, file).replace(/\\/g, '/')
    const entry = entries.find((item) => item.path === relativePath)
    if (!entry) return 'skipped'

    const bytes = await fs.readFile(file)
    const digest = sha256(bytes)
    if (entry.sha256 === digest && entry.size === bytes.length) return 'unchanged'

    entry.sha256 = digest
    entry.size = bytes.length
    const tmp = join(
      distDir,
      `${CONTENT_INVENTORY_NAME}.umi-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    )
    try {
      await fs.writeFile(tmp, JSON.stringify(entries, null, 2) + '\n', 'utf-8')
      await fs.rename(tmp, inventoryPath)
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined)
      throw err
    }
    return 'updated'
  } catch {
    return 'error'
  }
}

/** 备份文件名：根文件用 basename；子目录文件用 plugins__<name>，与 moveLegacyBackups 的命名一致 */
function backupNameFor(file: string, distDir: string): string {
  const rel = relative(distDir, file).replace(/\\/g, '/')
  return rel.includes('/') ? rel.replace(/\//g, '__') : rel
}

/** 旧版本把 .umi-orig 留在 dist 里（含 dist/plugins），会让 inventory 多出一项；启动时挪到备份目录。 */
async function moveLegacyBackups(distDir: string, targetBackupDir: string): Promise<void> {
  const legacy: Array<{ dir: string; name: string; prefix: string }> = []
  for (const [dir, prefix] of [
    [distDir, ''],
    [join(distDir, 'plugins'), 'plugins__'],
    [join(distDir, 'native-resource-private'), 'native-resource-private__']
  ] as const) {
    let names: string[] = []
    try {
      names = await fs.readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (
        name.endsWith(BACKUP_SUFFIX) ||
        (name.includes(BACKUP_SUFFIX + '-') && !name.includes('.umi-patch-tmp-'))
      ) {
        legacy.push({ dir, name, prefix })
      }
    }
  }
  // 空 dataDir / 核心未安装时零副作用：没有 legacy 备份就不创建备份目录
  if (legacy.length === 0) return
  await fs.mkdir(targetBackupDir, { recursive: true }).catch(() => undefined)
  for (const item of legacy) {
    try {
      await fs.rename(join(item.dir, item.name), join(targetBackupDir, item.prefix + item.name))
    } catch {
      // 目标已存在/跨卷/占用都只是备份搬家失败，不影响本次补丁主体。
    }
  }
}
/** 清理上一轮进程崩溃/被杀留下的 tmp 文件，避免 dist 目录堆积。 */
async function cleanStaleTmp(distDir: string): Promise<void> {
  // dist 根与各子目录都要清：preparation worker/native-resource 的临时文件写在子目录里
  for (const dir of [distDir, join(distDir, 'plugins'), join(distDir, 'native-resource-private')]) {
    let names: string[] = []
    try {
      names = await fs.readdir(dir)
    } catch {
      continue
    }
    await Promise.all(
      names
        .filter((name) => name.includes('.umi-patch-tmp-'))
        .map((name) => fs.unlink(join(dir, name)).catch(() => undefined))
    )
  }
}

async function patchOne(
  file: string,
  distDir: string,
  targetBackupDir: string
): Promise<OpenClawJunctionPatchResult> {
  const relPath = relative(distDir, file).replace(/\\/g, '/')
  const rules = matchRules(relPath)
  if (rules.length === 0) {
    return { file, status: 'unsupported', detail: `未识别的 dist 文件（${relPath}），跳过` }
  }
  const original = await fs.readFile(file, 'utf-8')
  let patched = original
  let changed = false
  let touched = false
  const appliedRules: string[] = []
  const alreadyRules: string[] = []
  const manualRules = new Set<string>()

  // 一个文件可以命中多条规则（例如 2026.12.18 worker 同时有自检、linkHost 与
  // captured inspect 三处 junction 处理）。逐条检查；某条规则在当前文件里
  // 不存在（上游换形态）时跳过，不能因此把其它可命中的规则也判 unsupported。
  for (const rule of rules) {
    const anchorCount = countOccurrences(patched, rule.original)
    const patchedCount = countOccurrences(patched, rule.patched)
    if (anchorCount === 0 && patchedCount === 0) {
      if (looksManuallyPatched(original, rule)) {
        touched = true
        alreadyRules.push(rule.id)
        manualRules.add(rule.id)
      }
      continue
    }
    if (anchorCount === 1 && patchedCount === 0) {
      const next = patched.replace(rule.original, rule.patched)
      if (
        next === patched ||
        countOccurrences(next, rule.patched) !== 1 ||
        countOccurrences(next, rule.original) !== 0
      ) {
        return {
          file,
          status: 'error',
          rule: rule.id,
          detail: '补丁自检失败（替换后内容不符合预期）'
        }
      }
      patched = next
      changed = true
      touched = true
      appliedRules.push(rule.id)
      continue
    }
    if (anchorCount === 0 && patchedCount === 1) {
      touched = true
      alreadyRules.push(rule.id)
      continue
    }
    // 只有「旧=1 / 新=0」才是确定的未补丁状态；手工改了一半（旧+新并存）或锚点重复
    // 都按未知版本处理，绝不拿它当 already-patched 放行。
    return {
      file,
      status: 'unsupported',
      rule: rule.id,
      detail: `锚点命中异常（rule=${rule.id}, 旧=${anchorCount}, 新=${patchedCount}，预期 1/0），疑似上游已改代码或文件被部分补丁，保持原文件不动`
    }
  }

  if (!touched) {
    return {
      file,
      status: 'unsupported',
      rule: rules.map((rule) => rule.id).join(','),
      detail: `锚点均未命中（rules=${rules.map((rule) => rule.id).join('/')}），疑似上游已改代码，保持原文件不动`
    }
  }

  // 多规则文件缺锚点诊断：2026.12 worker 已命中新自检时，同版本应配套的其它规则必须全部命中；
  // source-lookup / native-resource 这类 optional 规则族一旦被内容探测选中，也要求整族命中，
  // 否则“只补了一部分”的文件会被误报成 already-patched。
  const touchedIds = new Set([...appliedRules, ...alreadyRules])
  const missingRules = rules.filter((rule) => !touchedIds.has(rule.id))
  if (missingRules.length > 0) {
    // 手工热修的旧 worker 也可能同时“命中”2026-12 的兜底判据；只有 exact anchor 命中
    // 才算新 worker，避免把旧 worker 的手工补丁误判成缺 link-host 规则族。
    const exactTouched = (id: string): boolean => touchedIds.has(id) && !manualRules.has(id)
    const workerNew =
      exactTouched('preparation-worker-2026-12') ||
      exactTouched('preparation-worker-link-host') ||
      exactTouched('preparation-worker-link-host-recheck') ||
      exactTouched('preparation-worker-link-host-unlink') ||
      exactTouched('preparation-worker-inspect-directory')
    const workerNewRequired = new Set([
      'preparation-worker-2026-12',
      'preparation-worker-link-host',
      'preparation-worker-link-host-recheck',
      'preparation-worker-link-host-unlink',
      'preparation-worker-inspect-directory'
    ])
    const required = workerNew
      ? rules.filter((rule) => workerNewRequired.has(rule.id))
      : rules.every((rule) => rule.optional)
        ? rules
        : []
    const missingRequired = missingRules.filter((rule) => required.includes(rule))
    if (missingRequired.length > 0) {
      return {
        file,
        status: 'unsupported',
        rule: missingRequired.map((rule) => rule.id).join(','),
        detail: `部分规则锚点缺失（rules=${missingRequired.map((rule) => rule.id).join('/')}），疑似上游已改代码或文件被部分补丁，保持原文件不动`
      }
    }
  }

  if (!changed) {
    // 已补丁但备份可能缺失（手工热修/旧版本补丁）：补丁本体已生效，只提示不可回退，
    // 不在这里写“备份”，否则会把补丁后内容当成原始文件，回退时反而写坏。
    const backupExists = await isFile(join(targetBackupDir, backupNameFor(file, distDir) + BACKUP_SUFFIX))
    return {
      file,
      status: 'already-patched',
      rule: alreadyRules.join(','),
      detail: backupExists ? undefined : '已补丁但未找到 .umi-orig 回退备份'
    }
  }

  if (patched.includes('\r\n') !== original.includes('\r\n')) {
    return {
      file,
      status: 'error',
      rule: appliedRules.join(','),
      detail: '补丁会改变行尾风格，拒绝写入'
    }
  }

  // 备份只留第一份原始文件：已存在且是普通文件说明此前备份过（含手工热修），绝不覆盖；
  // 若同名被目录等非文件占用（损坏环境），换时间戳文件名，保证总有回退底。
  // 备份放 dist 外（见文件头），避免污染 OpenClaw 的 dist 内容清单。
  await fs.mkdir(targetBackupDir, { recursive: true })
  let backupFile = join(targetBackupDir, backupNameFor(file, distDir) + BACKUP_SUFFIX)
  try {
    const backupStat = await fs.stat(backupFile)
    if (!backupStat.isFile()) {
      backupFile = join(targetBackupDir, `${basename(file)}${BACKUP_SUFFIX}-${Date.now()}`)
      await fs.writeFile(backupFile, original, 'utf-8')
    }
  } catch {
    await fs.writeFile(backupFile, original, 'utf-8')
  }

  // 同目录临时文件 + rename，避免写一半被网关进程读到半截文件；失败时回收自己的 tmp。
  // 文件名带 pid + 时间戳 + 随机段：30s 超时后底层 promise 仍可能继续跑，重试 start 会重叠，
  // 只用 pid 会互相覆盖/rename ENOENT。
  const tmpPrefix = basename(file) + '.umi-patch-tmp-'
  const tmpFile = join(
    dirname(file),
    `${tmpPrefix}${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  )
  try {
    await fs.writeFile(tmpFile, patched, 'utf-8')
    await fs.rename(tmpFile, file)
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => undefined)
    throw err
  }

  return { file, status: 'patched', rule: appliedRules.join(',') }
}

async function listArtifactFiles(dataDir: string): Promise<string[]> {
  const distDir = coreDistDir(dataDir)
  const files: string[] = []
  const collect = async (dir: string, prefix: string): Promise<boolean> => {
    let entries: import('fs').Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (err) {
      // 核心还没装/已被更新流程挪走是正常状态（ENOENT），其余（EACCES/ENOTDIR…）
      // 必须上抛给调用方记 error，否则补丁静默不生效、渠道失败时也没有诊断。
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw err
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const relPath = `${prefix}${entry.name}`
      const rules = matchRules(relPath)
      if (rules.length === 0) continue
      if (rules.every((rule) => rule.optional)) {
        let content = ''
        try {
          content = await fs.readFile(join(dir, entry.name), 'utf-8')
        } catch {
          continue
        }
        const hit = rules.some(
          (rule) =>
            content.includes(rule.original) ||
            content.includes(rule.patched) ||
            (rule.contextAnchor !== undefined && content.includes(rule.contextAnchor))
        )
        if (!hit) continue
      }
      files.push(join(dir, entry.name))
    }
    return true
  }
  if (!(await collect(distDir, ''))) return []
  // 2026.11.13 起 preparation worker 在 dist/plugins 子目录；整目录按相对路径匹配，
  // 上游再挪位置/加新文件只需要规则表跟上，不必改扫描逻辑。
  await collect(join(distDir, 'plugins'), 'plugins/')
  await collect(join(distDir, 'native-resource-private'), 'native-resource-private/')
  return files
}
/**
 * 网关启动 / update repair / doctor 前调用：扫描 openclaw 核心 dist 里的插件抓取
 * 产物并幂等补丁。整体 fail-open——扫描/单文件失败都计入 summary，由调用方写日志，
 * 不向外抛。
 */
const inflightRuns = new Map<string, Promise<OpenClawJunctionPatchSummary>>()

export async function ensureOpenClawJunctionPatch(
  deps: { log: ClawLogger },
  dataDir: string
): Promise<OpenClawJunctionPatchSummary> {
  // single-flight：clawManager / downloadManager / doctor 可能并发触发；inventory 是 3.4MB
  // 的 read-modify-write，并发会丢更新；也避免两路 cleanStaleTmp 互删对方的 tmp 文件。
  const existing = inflightRuns.get(dataDir)
  if (existing) return existing
  const run = (async () => {
    try {
      return await ensureOpenClawJunctionPatchInner(deps, dataDir)
    } finally {
      inflightRuns.delete(dataDir)
    }
  })()
  inflightRuns.set(dataDir, run)
  return run
}

async function ensureOpenClawJunctionPatchInner(
  deps: { log: ClawLogger },
  dataDir: string
): Promise<OpenClawJunctionPatchSummary> {
  const summary = emptyOpenClawJunctionPatchSummary()
  const distDir = coreDistDir(dataDir)
  const targetBackupDir = backupDir(dataDir)

  let files: string[] = []
  try {
    files = await listArtifactFiles(dataDir)
  } catch (err) {
    summary.errors += 1
    deps.log(`[gateway] junction 兼容补丁扫描失败（不影响启动）：${errMessage(err)}`, 'stderr')
    return summary
  }

  await cleanStaleTmp(distDir)
  await moveLegacyBackups(distDir, targetBackupDir)

  for (const file of files) {
    summary.scanned += 1
    try {
      const result = await patchOne(file, distDir, targetBackupDir)
      summary.results.push(result)
      if (result.status === 'patched') summary.patched += 1
      else if (result.status === 'already-patched') summary.alreadyPatched += 1
      else if (result.status === 'unsupported') summary.unsupported += 1
      else summary.errors += 1

      // 已补丁（含历史手工补丁）的文件也要把 inventory 校正到当前内容；
      // 否则 OpenClaw 的 update/triage 校验仍会判核心包损坏。
      if (result.status === 'patched' || result.status === 'already-patched') {
        const inventory = await syncInventoryEntry(distDir, file)
        if (inventory === 'error') {
          deps.log(
            `[gateway] junction 兼容补丁提示：${basename(file)} 的 dist 内容清单同步失败`,
            'stderr'
          )
        }
      }
    } catch (err) {
      summary.errors += 1
      summary.results.push({ file, status: 'error', detail: errMessage(err) })
    }
  }

  return summary
}
