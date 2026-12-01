// scripts/plugin-sdk-bundle.mjs —— A2 第三方插件包构建期 SDK 处理
//
// 为什么需要：第三方 `main.js` 若保留 `require('@umi/plugin-sdk/public')`，运行期
// （utilityProcess 直接 require(mainPath)）没有模块解析路径，会 MODULE_NOT_FOUND。
// 所以 `umi-plugin pack` 在签名/压缩前必须把 SDK 静态打进 main.js。
//
// 约束：
// - 第三方只允许 `@umi/plugin-sdk/public`（official/client/testing 是宿主内置/测试面）；
// - 只 external electron（宿主提供），其它依赖打进包，保证自包含；
// - 打包后仍发现 bare `@umi/plugin-sdk` 直接失败，避免"看起来成功、运行期炸"。

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

export const THIRD_PARTY_ALLOWED_SDK = ['public']

export function analyzeSdkSpecifiers(mainJs) {
  const refs = [...String(mainJs ?? '').matchAll(/['"](@umi\/plugin-sdk\/[^'"]+)['"]/g)].map((m) => m[1])
  const allowed = []
  const forbidden = []
  for (const spec of refs) {
    const sub = spec.slice('@umi/plugin-sdk/'.length)
    if (THIRD_PARTY_ALLOWED_SDK.includes(sub)) allowed.push(spec)
    else forbidden.push(spec)
  }
  return { refs: [...new Set(refs)], allowed: [...new Set(allowed)], forbidden: [...new Set(forbidden)] }
}

/**
 * 把 sourceDir 复制到临时目录，并将 main.js 里的 `@umi/plugin-sdk/public` 静态打包。
 * 返回 { dir, bundled }；调用方负责清理 dir（若与 sourceDir 不同）。
 */
export async function bundleThirdPartyMain(sourceDir) {
  const mainPath = join(sourceDir, 'main.js')
  const mainJs = readFileSync(mainPath, 'utf8')
  const analysis = analyzeSdkSpecifiers(mainJs)
  if (analysis.forbidden.length) {
    throw new Error(
      `第三方插件只允许 @umi/plugin-sdk/public；发现：${analysis.forbidden.join(', ')}`
    )
  }
  if (analysis.allowed.length === 0) {
    return { dir: sourceDir, bundled: false }
  }

  const staging = mkdtempSync(join(tmpdir(), 'umi-plugin-sdk-'))
  try {
    cpSync(sourceDir, staging, { recursive: true })
    const outfile = join(staging, 'main.js')
    await build({
      entryPoints: [mainPath],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      external: ['electron'],
      alias: {
        '@umi/plugin-sdk': resolve('plugin-sdk/src')
      },
      outfile,
      logLevel: 'silent'
    })
    const output = readFileSync(outfile, 'utf8')
    if (output.includes('@umi/plugin-sdk')) {
      throw new Error('打包后 main.js 仍残留 bare @umi/plugin-sdk 引用')
    }
    return { dir: staging, bundled: true }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

/** 测试/CLI 清理用：只删自己创建的 staging 目录 */
export function cleanupStaging(staging) {
  if (staging && staging.includes('umi-plugin-sdk-')) {
    rmSync(staging, { recursive: true, force: true })
  }
}
