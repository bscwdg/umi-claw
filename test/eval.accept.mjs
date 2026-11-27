// test/eval.accept.mjs —— golden set 评测 harness 验收（5.x P1 度量基建）
//
// 为什么测它：eval 是后续所有决策的尺子，尺子本身要能被证伪——
//   数据集字段拼错、判据漏配、复读被当满分、抖动被多数票吞、阈值不生效，
//   都必须在这里红；否则"成功率 96%"只是自证。
// 做法：spawn python 跑 tools/eval/run.py 的 mock 模式（不调模型、不花钱），
//   再用"故意答错/故意复读/故意违反负例"的夹具验证它真的会红。
//
// 依赖：本机 python 3.10+（npm run eval 的同一前置）。缺失时本套 **显式跳过**，
//   不阻断其它套件（跳过原因写进结果文件）。

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Recorder, __dirname, assert, assertEq, printResult, repoRoot, writeJson } from './_lib.mjs'

const TMP = join(__dirname, '.tmp', 'eval-accept')
mkdirSync(TMP, { recursive: true })

function findPython() {
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info[0])'], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
    })
    if (!probe.error && probe.status === 0 && String(probe.stdout).trim().startsWith('3')) return cmd
  }
  return null
}

function runEval(python, args) {
  return spawnSync(python, [join(repoRoot, 'tools', 'eval', 'run.py'), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
  })
}

function readReport(dir) {
  return JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'))
}

function writeGolden(dir, cases) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'golden.jsonl'), cases.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8')
}

const python = findPython()
const r = new Recorder('golden set 评测 harness（防复读 / 失败上报 / 阈值 / 坏数据 / 负例守卫）')

if (!python) {
  r.skip('E0', 'python 3.10+ 可用', '未找到 python：npm run eval 前置缺失，本套跳过')
} else {
  // ── E1 mock 全过：报告字段齐全、类别计数与用例数一致 ──
  await r.check('E1', 'mock 全过：失败清单为空，报告含数据集指纹/CI/flaky/成本字段', async () => {
    const out = join(TMP, 'pass')
    const res = runEval(python, ['--provider', 'mock', '--out', out])
    assertEq(res.status, 0, `mock 全过应退出 0（stderr: ${res.stderr}）`)
    const rep = readReport(out)
    assert(rep.summary.cases >= 60, `用例数应 ≥60（实际 ${rep.summary.cases}）`)
    assertEq(rep.summary.success_rate, 1, 'mock 全对应 100%')
    assert(rep.summary.by_cat.length >= 4, `类别应 ≥4（实际 ${rep.summary.by_cat.length}）`)
    const counted = rep.summary.by_cat.reduce((sum, cat) => sum + cat.n, 0)
    assertEq(counted, rep.summary.cases, '分类计数之和应等于用例数')
    const catOf = (name) => rep.summary.by_cat.find((cat) => cat.cat === name)
    assert(catOf('工作问答') && catOf('工作问答').n >= 10, '工作问答应 ≥10 条')
    assert(catOf('日报周报') && catOf('日报周报').n >= 10, '日报周报应 ≥10 条')
    assert(catOf('知识库') && catOf('知识库').n >= 15, '知识库应 ≥15 条（含干扰文档题）')
    assert(catOf('拒答') && catOf('拒答').n >= 5, '拒答应 ≥5 条')
    assertEq(rep.summary.flaky, 0, '单轮不应有 flaky')
    assertEq(rep.summary.usage_missing, 0, 'mock 用例都应带 usage')
    assert(/^[0-9a-f]{12}$/.test(rep.summary.dataset_sha256), '数据集指纹应为 12 位 sha256')
    assert(rep.summary.ci[0] < 1 && rep.summary.ci[1] === 1, `全过时 Wilson 上界应为 1，实际 ${rep.summary.ci}`)
    assert(rep.summary.p95_ms > 0, 'P95 延迟应为正数')
    assert(rep.summary.cost_usd > 0, '估算成本应为正数')
    const md = readFileSync(join(out, 'report.md'), 'utf8')
    assert(md.includes('95% CI'), '报告应写明置信区间口径')
    assert(md.includes('照抄'), '报告应写明防复读口径')
    return `${rep.summary.cases} 条 / ${rep.summary.by_cat.length} 类 / CI ${rep.summary.ci.map((x) => (x * 100).toFixed(1) + '%').join('–')}`
  })

  // ── E2 失败上报 + 阈值退出码 ──
  await r.check('E2', '故意答错 2 条：失败清单准确、--fail-under 退出 1', async () => {
    const out = join(TMP, 'fail')
    const res = runEval(python, ['--provider', 'mock', '--selftest-fail', '2', '--fail-under', '0.99', '--out', out])
    assertEq(res.status, 1, '低于阈值应退出 1')
    const rep = readReport(out)
    assert(rep.summary.success_rate < 0.99, `成功率应低于 99%，实际 ${rep.summary.success_rate}`)
    const failed = rep.results.filter((item) => !item.ok)
    assertEq(failed.length, 2, '失败数应等于故意答错的 2 条')
    assert(failed.every((item) => item.reasons.length > 0), '失败用例必须带原因')
    return `失败 ${failed.length} 条，阈值拦下`
  })

  // ── E3 数据格式守卫：坏 JSON 报行号、重复 id 即使 --limit 也要拦 ──
  await r.check('E3', '坏 JSON 报文件名行号；重复 id 不被 --limit 绕过', async () => {
    const limited = runEval(python, ['--provider', 'mock', '--limit', '5', '--out', join(TMP, 'limit')])
    assertEq(limited.status, 0, '--limit 5 应成功')
    assertEq(readReport(join(TMP, 'limit')).summary.cases, 5, '只跑 5 条')

    const badDir = join(TMP, 'bad')
    writeGolden(badDir, [{ id: 'bad-1', cat: 'x', question: 'q', expect_any: ['x'] }])
    const badFile = join(badDir, 'golden.jsonl')
    writeFileSync(badFile, readFileSync(badFile, 'utf8') + '这不是合法 JSON\n', 'utf8')
    const bad = runEval(python, ['--provider', 'mock', '--golden', badDir, '--out', join(TMP, 'bad-out')])
    assert(bad.status !== 0, '坏 JSON 必须失败')
    assert(String(bad.stderr).includes('golden.jsonl:2'), `错误信息应带文件名:行号（实际: ${bad.stderr}）`)

    const dupDir = join(TMP, 'dup')
    mkdirSync(dupDir, { recursive: true })
    const line = JSON.stringify({ id: 'dup-1', cat: 'x', question: 'q', expect_any: ['x'], mock: { answer: 'x' } })
    writeFileSync(join(dupDir, 'golden.jsonl'), `${line}\n${line}\n`, 'utf8')
    const dup = runEval(python, ['--provider', 'mock', '--golden', dupDir, '--limit', '1', '--out', join(TMP, 'dup-out')])
    assert(dup.status !== 0, '重复 id 即使带 --limit 也必须失败')
    assert(String(dup.stderr).includes('重复'), `错误信息应含「重复」（实际: ${dup.stderr}）`)
    return '坏 JSON 行号 / 重复 id 均被拦（--limit 不绕过）'
  })

  // ── E4 未知字段必须拒绝（否则 expect_all 拼错会静默永远通过）──
  await r.check('E4', '未知判据字段（如 expectAl）必须报错，不得静默通过', async () => {
    const dir = join(TMP, 'unknown-field')
    writeGolden(dir, [{ id: 'uf-1', cat: 'x', question: 'q', expectAl: ['x'], mock: { answer: 'x' } }])
    const res = runEval(python, ['--provider', 'mock', '--golden', dir, '--out', join(TMP, 'uf-out')])
    assert(res.status !== 0, '未知字段必须失败')
    assert(String(res.stderr).includes('未知字段'), `错误信息应含「未知字段」（实际: ${res.stderr}）`)
    return '拼错字段 → 直接报错'
  })

  // ── E5 复读 prompt 必须红（本轮对抗审查的 P0：复读曾能拿 100%）──
  await r.check('E5', '复读 question+context 的退化模型必须被判失败', async () => {
    const out = join(TMP, 'copy')
    const res = runEval(python, ['--provider', 'mock', '--selftest-copy', '--fail-under', '0.95', '--out', out])
    assertEq(res.status, 1, '复读应低于阈值并退出 1')
    const rep = readReport(out)
    assert(rep.summary.success_rate < 0.1, `复读成功率应 <10%（实际 ${rep.summary.success_rate}）`)
    const copied = rep.results.filter((item) => item.reasons.some((reason) => reason.includes('照抄')))
    assert(copied.length >= 10, `至少 10 条应因照抄被判失败（实际 ${copied.length}）`)
    return `复读成功率 ${(rep.summary.success_rate * 100).toFixed(1)}%，${copied.length} 条按照抄拦截`
  })

  // ── E6 负例守卫：拒答题给具体答案要红、引用干扰文档要红、缺 usage 要单列 ──
  await r.check('E6', '负例守卫：该拒答却给数字 / 引用了干扰文档 / 缺 usage 计数', async () => {
    const dir = join(TMP, 'negative')
    writeGolden(dir, [
      {
        id: 'n-refuse',
        cat: '拒答',
        question: '退款几天到账？',
        context: '知识库文档 KB-X《采购制度》：采购超过 2000 元需审批。',
        expect_refuse: true,
        forbid_any: ['7 个工作日'],
        mock: { answer: '7 个工作日内到账（来源：KB-X）。', latency_ms: 10 }
      },
      {
        id: 'n-cite',
        cat: '知识库',
        question: '报价多少？',
        context: '文档 KB-Y《定价》：标准版 9800 元。',
        cite_forbidden: ['KB-Y'],
        mock: { answer: '标准版 9800 元（来源：KB-Y）。', latency_ms: 10, usage: { prompt_tokens: 10, completion_tokens: 5 } }
      }
    ])
    const res = runEval(python, ['--provider', 'mock', '--golden', dir, '--fail-under', '1', '--out', join(TMP, 'negative-out')])
    assertEq(res.status, 1, '负例被违反时应退出 1')
    const rep = readReport(join(TMP, 'negative-out'))
    assertEq(rep.results.filter((item) => !item.ok).length, 2, '两条负例都应判失败')
    assertEq(rep.summary.usage_missing, 1, '缺 usage 的用例应单列计数')
    return '拒答给数字 / 引用干扰文档均红；缺 usage 单列'
  })
}

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-eval.json'), result)
console.log('结果已写入 test/accept-result-eval.json')
process.exit(ok ? 0 : 1)
