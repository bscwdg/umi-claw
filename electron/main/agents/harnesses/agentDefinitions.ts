// electron/main/agents/harnesses/agentDefinitions.ts —— fail-closed 扫描 subagent 定义里的权限模式
//
// 为什么需要：Qoder/CodeBuddy 的子代理 frontmatter 或 agent 定义可以自带 permissionMode，
// 其优先级高于主会话/CLI 级 default；只锁主会话会被子代理绕过。这里按 safe allowlist
// （只接受 default/plan/ignore/dontAsk）扫描 frontmatter/配置文件；无法读取、超限、
// 含符号链接/目录链接或无法解析的 permissionMode 一律失败关闭，不把未知形式当安全。

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const SCAN_EXTENSIONS = new Set(['.md', '.json', '.jsonc', '.toml', '.yaml', '.yml', '.txt'])
const SAFE_MODES = new Set(['default', 'plan', 'ignore', 'dontask'])
const PERMISSION_OCCURRENCE_PATTERN = /permission[_-]?mode["']?\s*[:=]\s*/gi
const PERMISSION_KEY_PATTERN = /permission[_-]?mode/i
const PERMISSION_BLOCK_PATTERN = /permission[_-]?mode["']?\s*[:=]\s*[>|]/i
const MAX_SCAN_DEPTH = 5
const MAX_SCAN_FILES = 400
const MAX_SCAN_FILE_BYTES = 512 * 1024

export interface AgentDefinitionScanResult {
  unsafeReason: string | null
  /** 所有 permissionMode 声明的规范化签名（用于指纹；不包含其它配置正文） */
  permissionSignature: string
}

function normalizeMode(value: string): string {
  return value.trim().toLowerCase().replace(/[_-]/g, '')
}

function decodeYamlEscapes(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n')
  const joined = normalized.replace(/\\\n[ \t]*/g, '')
  return joined.replace(
    /\\u([0-9a-fA-F]{4})|\\U([0-9a-fA-F]{8})|\\x([0-9a-fA-F]{2})/g,
    (_match, u: string | undefined, upper: string | undefined, x: string | undefined) => {
      try {
        return String.fromCodePoint(parseInt(u ?? upper ?? x ?? '', 16))
      } catch {
        return _match
      }
    }
  )
}

function readYamlPermissionValue(rest: string): string | null {
  const text = rest.trimStart()
  if (!text || text.startsWith('#')) return null
  if (text[0] === '"') {
    let escaped = false
    for (let i = 1; i < text.length; i += 1) {
      const ch = text[i]
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') return text.slice(1, i)
    }
    return null
  }
  if (text[0] === "'") {
    const end = text.indexOf("'", 1)
    return end < 0 ? null : text.slice(1, end)
  }
  // YAML tag / anchor / alias / flow collection / block scalar 都不能安全判定
  if (
    ['!', '&', '*', '|', '>', '[', '{', '@', '`', '\\'].some((char) =>
      text.startsWith(char)
    )
  ) {
    return null
  }
  const match = text.match(/^([A-Za-z_-]+)/)
  return match ? match[1] : null
}

function scanFile(filePath: string, found: string[]): string | null {
  let stat
  try {
    stat = statSync(filePath)
  } catch {
    return `${filePath}（agent 定义无法读取）`
  }
  if (!stat.isFile()) return `${filePath}（agent 定义不是普通文件）`
  if (stat.size > MAX_SCAN_FILE_BYTES) {
    return `${filePath}（agent 定义超过 ${MAX_SCAN_FILE_BYTES} 字节，无法安全检查）`
  }
  let text: string
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return `${filePath}（agent 定义读取失败）`
  }
  const decoded = decodeYamlEscapes(text)
  const frontmatterMatch = /^---\s*\n([\s\S]*?)\n---(?:\s*$|\n)/.exec(decoded)
  const yamlRegion =
    frontmatterMatch?.[1] ?? (decoded.trimStart().startsWith('{') ? decoded : '')
  if (
    yamlRegion &&
    (/(?:^|[\s[{,?:])&[A-Za-z0-9_-]+/m.test(yamlRegion) ||
      /(?:^|[\s[{,?:])\*[A-Za-z0-9_-]+/m.test(yamlRegion) ||
      /![!A-Za-z0-9_-]+/.test(yamlRegion) ||
      /^\s*\?/m.test(yamlRegion) ||
      /\s\?\s/.test(yamlRegion))
  ) {
    return `${filePath}（agent frontmatter 使用 YAML anchor/alias/tag/显式键，Umi 不解析这类定义）`
  }
  if (
    PERMISSION_KEY_PATTERN.test(decoded) &&
    (/[&][A-Za-z0-9_-]+/.test(decoded) ||
      /\*[A-Za-z0-9_-]+\s*:/.test(decoded) ||
      /^\s*\?\s/m.test(decoded))
  ) {
    return `${filePath}（permissionMode 使用 YAML anchor/alias/显式键，无法安全解析）`
  }
  if (PERMISSION_BLOCK_PATTERN.test(decoded)) {
    return `${filePath}（permissionMode 使用无法安全解析的 YAML 块标量）`
  }
  let match: RegExpExecArray | null
  let captures = 0
  let unsafe: string | null = null
  PERMISSION_OCCURRENCE_PATTERN.lastIndex = 0
  while ((match = PERMISSION_OCCURRENCE_PATTERN.exec(decoded)) !== null) {
    captures += 1
    const rawValue = readYamlPermissionValue(
      decoded.slice(match.index + match[0].length)
    )
    if (rawValue === null) {
      unsafe = `${filePath}（permissionMode 值含 tag/anchor/未知写法，无法安全解析）`
      break
    }
    const mode = normalizeMode(rawValue)
    found.push(`${filePath}:${mode}`)
    if (!SAFE_MODES.has(mode)) {
      unsafe = `${filePath}（permissionMode=${rawValue}）`
      break
    }
  }
  if (unsafe) return unsafe
  if (PERMISSION_KEY_PATTERN.test(decoded) && captures === 0) {
    return `${filePath}（permissionMode 写法无法安全解析）`
  }
  return null
}

export function scanAgentDefinitionDirs(dirs: Array<string | undefined>): AgentDefinitionScanResult {
  const found: string[] = []
  let unsafeReason: string | null = null
  let filesSeen = 0
  const walk = (dir: string, depth: number): void => {
    if (unsafeReason) return
    if (depth > MAX_SCAN_DEPTH) {
      unsafeReason = `${dir}（agent 目录层级超过 ${MAX_SCAN_DEPTH}）`
      return
    }
    if (filesSeen >= MAX_SCAN_FILES) {
      unsafeReason = `${dir}（agent 定义文件数超过 ${MAX_SCAN_FILES}）`
      return
    }
    let dirStat
    try {
      dirStat = statSync(dir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return
      unsafeReason = `${dir}（agent 目录无法访问）`
      return
    }
    if (!dirStat.isDirectory()) {
      unsafeReason = `${dir}（agent 路径不是目录）`
      return
    }
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      unsafeReason = `${dir}（agent 目录无法读取）`
      return
    }
    for (const entry of entries) {
      if (unsafeReason) return
      if (filesSeen >= MAX_SCAN_FILES) {
        unsafeReason = `${dir}（agent 定义文件数超过 ${MAX_SCAN_FILES}）`
        return
      }
      const fullPath = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        unsafeReason = `${fullPath}（agent 定义包含符号链接/目录链接，无法安全检查）`
        return
      }
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1)
        continue
      }
      if (!entry.isFile()) {
        unsafeReason = `${fullPath}（agent 定义不是普通文件）`
        return
      }
      const dot = entry.name.lastIndexOf('.')
      const ext = dot >= 0 ? entry.name.slice(dot).toLowerCase() : ''
      if (!SCAN_EXTENSIONS.has(ext)) continue
      filesSeen += 1
      unsafeReason = scanFile(fullPath, found)
    }
  }
  for (const dir of dirs) {
    if (dir && dir.trim()) walk(dir, 0)
  }
  return { unsafeReason, permissionSignature: found.sort().join('|') }
}
