// electron/main/agents/harnesses/adapterPaths.ts —— 从本机 @openclaw/acpx 依赖树解析预装 ACP 适配器入口
//
// 为什么单独：Claude/Codex 的 ACP 适配器由 acpx 插件声明在 dependencies 并预装在其 npm 工程目录里，
// 不写死版本号或绝对用户路径；以 acpx 的 package.json 为锚点 createRequire 定位 bin 入口。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { openClawPaths } from '../../openClawPaths'

export function pickAdapterBinRelativePath(binField: unknown, binName: string): string | null {
  if (typeof binField === 'string' && binField.trim()) return binField.trim()
  if (binField && typeof binField === 'object' && !Array.isArray(binField)) {
    const rec = binField as Record<string, unknown>
    const direct = rec[binName]
    if (typeof direct === 'string' && direct.trim()) return direct.trim()
    const keys = Object.keys(rec).filter((k) => typeof rec[k] === 'string' && (rec[k] as string).trim())
    if (keys.length === 1) return (rec[keys[0]] as string).trim()
  }
  return null
}

export interface AdapterResolveDeps {
  readdirNames: (dirPath: string) => string[]
  fileExists: (path: string) => boolean
  readJson: (path: string) => unknown
  resolveFromAnchor: (anchorFile: string, request: string) => string
}

export function defaultAdapterResolveDeps(): AdapterResolveDeps {
  return {
    readdirNames: (dirPath) => {
      try {
        return readdirSync(dirPath, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      } catch {
        return []
      }
    },
    fileExists: (path) => {
      try {
        return existsSync(path) && statSync(path).isFile()
      } catch {
        return false
      }
    },
    readJson: (path) => {
      try {
        return JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        return null
      }
    },
    resolveFromAnchor: (anchorFile, request) => {
      try {
        return createRequire(anchorFile).resolve(request)
      } catch {
        return ''
      }
    }
  }
}

export function findAcpxPackageJson(
  dataDir: string,
  deps: Pick<AdapterResolveDeps, 'readdirNames' | 'fileExists'>
): string | null {
  const projectsDir = join(openClawPaths.configDir(dataDir), 'npm', 'projects')
  const names = deps
    .readdirNames(projectsDir)
    .filter((name) => name.startsWith('openclaw-acpx-'))
    .sort()
    .reverse()
  for (const name of names) {
    const candidate = join(projectsDir, name, 'node_modules', '@openclaw', 'acpx', 'package.json')
    if (deps.fileExists(candidate)) return candidate
  }
  return null
}

export function resolveAdapterBinEntry(
  acpxPkgJsonPath: string | null,
  packageName: string,
  binName: string,
  deps: AdapterResolveDeps
): string | null {
  if (!acpxPkgJsonPath) return null
  try {
    const pkgJsonPath = deps.resolveFromAnchor(acpxPkgJsonPath, `${packageName}/package.json`)
    if (!pkgJsonPath || !deps.fileExists(pkgJsonPath)) return null
    const manifest = deps.readJson(pkgJsonPath) as { name?: unknown; bin?: unknown } | null
    if (!manifest || manifest.name !== packageName) return null
    const rel = pickAdapterBinRelativePath(manifest.bin, binName)
    if (!rel) return null
    const entry = resolve(dirname(pkgJsonPath), rel)
    return deps.fileExists(entry) ? entry : null
  } catch {
    return null
  }
}

export function defaultResolveAdapterForDataDir(
  dataDir: string,
  packageName: string,
  binName: string
): string | null {
  const deps = defaultAdapterResolveDeps()
  const acpxPkg = findAcpxPackageJson(dataDir, deps)
  return resolveAdapterBinEntry(acpxPkg, packageName, binName, deps)
}
