// test/vue-types.accept.mjs —— `.vue` 类型门禁的验收入口（跑 scripts/check-vue-types.mjs）
//
// 为什么把它做成 accept 套件：门禁不跑就等于没有。`tsc` 不解析 `.vue`，这里用本地
// vue-tsc 做一次真实类型检查，并按 `scripts/vue-types-baseline.json` 做 ratchet
// （只准降不准升），避免历史错误挡住新改动、又防止新错误混进来。

import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Recorder, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'

const script = join(repoRoot, 'scripts', 'check-vue-types.mjs')
const r = new Recorder('vue-types（.vue 类型门禁：vue-tsc + ratchet 基线）')

try {
  await r.check('V1', 'vue-tsc 按基线通过（无新增 .vue 类型错误）', async () => {
    const res = spawnSync(process.execPath, [script], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 10 * 60 * 1000
    })
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()
    assertEq(res.status, 0, `门禁应通过（输出：${out.slice(-800)}）`)
    assert(/\[vue-types\]/.test(out), '要有可读的门禁输出')
    assert(/无新增|更干净/.test(out), '通过时要明确说「无新增」或「比基线更干净」')
    return out.split('\n').filter(Boolean).slice(-1)[0]
  })
  await r.check('V2', '判定行为：空跑/工程级错误/按文件加重/新文件有错 都必须红', async () => {
    const compare = await import(pathToFileURL(join(repoRoot, 'scripts', 'vue-types-compare.mjs')).href)
    const { collectVueTypeErrors, evaluateVueTypes } = compare
    const clean = collectVueTypeErrors('')
    const baseline = { total: 2, files: { 'src/A.vue': 2 } }
    // 空跑（什么都没解析到）必须红：这是最容易的假绿
    const empty = evaluateVueTypes(clean, baseline, { minFiles: 1 })
    assertEq(empty.ok, false, '空跑必须红')
    assertEq(empty.reason, 'no-files', 'reason=no-files')
    // 工程级错误（TS18003 没有文件位置）必须红
    const positionless = collectVueTypeErrors("error TS18003: No inputs were found in config file 'x'")
    const badConfig = evaluateVueTypes(positionless, baseline, { minFiles: 0 })
    assertEq(badConfig.ok, false, '工程级错误必须红')
    assertEq(badConfig.reason, 'positionless', 'reason=positionless')
    // 按文件加重必须红
    const worse = collectVueTypeErrors('src/A.vue(1,2): error TS2322: x')
    const files = new Map()
    for (const [k, v] of worse.files) files.set(k, { count: 3, samples: v.samples })
    const regressed = evaluateVueTypes({ files, positionless: [], total: 3 }, baseline, { minFiles: 1 })
    assertEq(regressed.ok, false, '同文件 3>2 必须红')
    assertEq(regressed.reason, 'regressions', 'reason=regressions')
    // 新文件有错必须红（基线里没有 → allowed 0）
    const newFile = collectVueTypeErrors('src/New.vue(1,2): error TS2322: x')
    assertEq(evaluateVueTypes(newFile, baseline, { minFiles: 1 }).ok, false, '新文件有错必须红')
    // 比基线干净 → 通过且提示 cleaner
    const cleaner = collectVueTypeErrors('src/A.vue(1,2): error TS2322: x')
    const okResult = evaluateVueTypes(cleaner, baseline, { minFiles: 1 })
    assertEq(okResult.ok, true, '减少错误应通过')
    assertEq(okResult.reason, 'cleaner', 'reason=cleaner')
    return '空跑/工程级/加重/新文件/变干净 判定均正确'
  })

  await r.check('V3', '基线更新纪律：上调必须 --allow-raise --note；空跑拒绝写入', async () => {
    const compare = await import(pathToFileURL(join(repoRoot, 'scripts', 'vue-types-compare.mjs')).href)
    const { collectVueTypeErrors, evaluateUpdate } = compare
    const baseline = { total: 2, files: { 'src/A.vue': 2 } }
    const worse = collectVueTypeErrors('src/A.vue(1,2): error TS1: a\nsrc/A.vue(2,3): error TS1: b\nsrc/A.vue(3,4): error TS1: c')
    const refused = evaluateUpdate(worse, baseline, ['--update'])
    assertEq(refused.ok, false, '上调不带 --allow-raise --note 必须拒绝')
    assertEq(refused.reason, 'raise-without-note', 'reason=raise-without-note')
    const allowed = evaluateUpdate(worse, baseline, ['--update', '--allow-raise', '--note', '修 tsconfig 引入 1 条新错'])
    assertEq(allowed.ok, true, '带理由允许上调')
    assertEq(allowed.reason, 'raise-allowed', 'reason=raise-allowed')
    const tighten = evaluateUpdate(collectVueTypeErrors('src/A.vue(1,2): error TS1: a'), baseline, ['--update'])
    assertEq(tighten.ok, true, '下调不需要理由')
    assertEq(tighten.reason, 'tighten', 'reason=tighten')
    assertEq(evaluateUpdate(collectVueTypeErrors(''), baseline, ['--update']).ok, false, '空跑拒绝写基线')
    const positionless = collectVueTypeErrors("error TS18003: No inputs were found")
    assertEq(evaluateUpdate(positionless, baseline, ['--update']).ok, false, '工程级错误拒绝写基线')
    return '上调需理由 + 空跑拒绝'
  })

  await r.check('V4', '坏配置必须红（真跑门禁）：include 指向不存在的目录 → exit 1', async () => {
    const broken = join(repoRoot, 'test', '.tmp', 'vue-tsconfig-broken.json')
    mkdirSync(dirname(broken), { recursive: true })
    writeFileSync(broken, JSON.stringify({ extends: './tsconfig.web.json', include: ['no-such-dir/**/*'], compilerOptions: { noEmit: true, composite: false } }))
    const res = spawnSync(process.execPath, [script], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 10 * 60 * 1000,
      env: { ...process.env, UMI_VUE_TSCONFIG: 'test/.tmp/vue-tsconfig-broken.json' }
    })
    const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
    assert(res.status !== 0, `坏配置必须 exit != 0（实际 ${res.status}）`)
    assert(/空转|工程级/.test(out), `输出要说明为什么红：${out.slice(-400)}`)
    return '坏配置红'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-vue-types.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
