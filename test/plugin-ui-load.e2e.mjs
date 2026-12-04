// test/plugin-ui-load.e2e.mjs —— A：真实 Electron 加载 umi-plugin:// 页面
//
// 覆盖：自签包装 → uiTrust → 协议注册 → CSP/动态 import/CORS → Shadow DOM mount/cleanup。
// 只给 e2e 用；探针命中后 app.quit，不影响正常启动。

import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Recorder, __dirname, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'

const require = createRequire(import.meta.url)
const electronPath = require('electron')
const r = new Recorder('A · 真实 Electron 同页 UI 加载')

await r.check('UIL1', 'umi-plugin:// 协议 + CSP + 动态 import + Shadow DOM mount/cleanup', async () => {
  if (process.platform === 'linux' && !process.env.DISPLAY) return '跳过：Linux 无 DISPLAY'
  const root = mkdtempSync(join(tmpdir(), 'umi-ui-load-e2e-'))
  const dataDir = join(root, 'data')
  try {
    const src = join(root, 'src')
    mkdirSync(join(src, 'ui'), { recursive: true })
    writeFileSync(
      join(src, 'plugin.json'),
      JSON.stringify({
        id: 'ui-load-e2e',
        version: '1.0.0',
        name: 'UI Load E2E',
        apiVersion: 1,
        ui: { apiVersion: 1, entry: 'ui/index.js' }
      }),
      'utf8'
    )
    writeFileSync(join(src, 'main.js'), 'module.exports={activate(){}}', 'utf8')
    writeFileSync(join(src, 'ui', 'sub.js'), "export const label = 'ui-load-ok'\n", 'utf8')
    writeFileSync(
      join(src, 'ui', 'index.js'),
      "import { label } from './sub.js'\nexport function mount(container){ container.textContent=label; return ()=>{ window.__uiCleaned=true } }\n",
      'utf8'
    )
    const keyFile = join(root, 'key.json')
    const pkgFile = join(root, 'ui-load.umi-plugin')
    const cli = (args) => spawnSync(process.execPath, ['scripts/umi-plugin.mjs', ...args], { encoding: 'utf8' })
    assertEq(cli(['keygen', '--out', keyFile]).status, 0, 'keygen')
    const packed = cli([
      'pack',
      '--source',
      src,
      '--out',
      pkgFile,
      '--key-file',
      keyFile,
      '--include-public-key'
    ])
    assertEq(packed.status, 0, `pack：${packed.stderr ?? ''}`)

    const env = {
      ...process.env,
      UMI_UI_LOAD_PROBE: '1',
      UMI_UI_LOAD_PROBE_DIR: dataDir,
      UMI_UI_LOAD_PACKAGE: pkgFile
    }
    delete env.CLAW_DATA_DIR
    delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(electronPath, [repoRoot, `--user-data-dir=${join(dataDir, 'user-data')}`, '--no-sandbox'], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    let stderr = ''
    child.stderr?.on('data', (d) => (stderr += String(d)))
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill()
        resolve('timeout')
      }, 40_000)
      child.once('exit', (c) => {
        clearTimeout(timer)
        resolve(c)
      })
    })
    assertEq(code, 0, `app 退出码（stderr 尾部：${stderr.slice(-2000)}）`)
    const marker = join(dataDir, 'ui-load-probe.json')
    if (!existsSync(marker)) {
      const seenPath = join(dataDir, 'user-data', 'probe-seen.json')
      const seen = existsSync(seenPath) ? readFileSync(seenPath, 'utf8') : '（无 probe-seen）'
      writeFileSync(join(repoRoot, 'data', 'tmp', 'ui-load-e2e-stderr.log'), stderr, 'utf8')
      assert(false, `ui-load-probe.json 未写；seen=${seen}；stderr=${stderr.slice(-3000)}`)
    }
    const probe = JSON.parse(readFileSync(marker, 'utf8'))
    assertEq(probe.ok, true, `探针失败：${probe.error ?? ''}；stderr=${stderr.slice(-2000)}`)
    assertEq(probe.text, 'ui-load-ok', 'Shadow DOM 内 mount 文本（含相对 import）')
    assertEq(probe.hasCleanup, true, 'mount 返回 cleanup')
    assertEq(probe.cleaned, true, 'cleanup 实际执行')
    return '真实 Electron 协议/CSP/import/Shadow DOM ✓'
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const result = r.toJSON()
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-plugin-ui-load-e2e.json'), result)
console.log('')
console.log(`----- ${result.suite}: ${result.passed}/${result.total}，失败 ${result.failed} -----`)
process.exit(ok ? 0 : 1)
