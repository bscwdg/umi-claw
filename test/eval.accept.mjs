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
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    assert(rep.summary.cases >= 66, `用例数应 ≥66（60 基线 + 内容生成/营销顾问各 3，实际 ${rep.summary.cases}）`)
    assertEq(rep.summary.success_rate, 1, 'mock 全对应 100%')
    assert(rep.summary.by_cat.length >= 6, `类别应 ≥6（四流 + 内容生成/营销顾问，实际 ${rep.summary.by_cat.length}）`)
    const counted = rep.summary.by_cat.reduce((sum, cat) => sum + cat.n, 0)
    assertEq(counted, rep.summary.cases, '分类计数之和应等于用例数')
    const catOf = (name) => rep.summary.by_cat.find((cat) => cat.cat === name)
    assert(catOf('工作问答') && catOf('工作问答').n >= 10, '工作问答应 ≥10 条')
    assert(catOf('日报周报') && catOf('日报周报').n >= 10, '日报周报应 ≥10 条')
    assert(catOf('知识库') && catOf('知识库').n >= 15, '知识库应 ≥15 条（含干扰文档题）')
    assert(catOf('拒答') && catOf('拒答').n >= 5, '拒答应 ≥5 条')
    // P2-2：补齐四流覆盖（内容生成 / 营销顾问各 ≥3）
    assert(catOf('内容生成') && catOf('内容生成').n >= 3, '内容生成应 ≥3 条（P2-2）')
    assert(catOf('营销顾问') && catOf('营销顾问').n >= 3, '营销顾问应 ≥3 条（P2-2）')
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

  // ── E7 P2-0 接线：--prompts 把快照 hash 写进报告；坏快照必须报错（mock 离线，不连网关） ──
  await r.check('E7', '--prompts 写报告 hash 且校验 sha256；坏快照/缺文件显式失败', async () => {
    const snapshotPath = join(repoRoot, 'tools', 'eval', 'prompts', 'prompt-snapshot.json')
    const out = join(TMP, 'prompts-ok')
    const res = runEval(python, ['--provider', 'mock', '--prompts', snapshotPath, '--out', out])
    assertEq(res.status, 0, `带快照的 mock 跑应成功（stderr: ${res.stderr}）`)
    const rep = readReport(out)
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'))
    assertEq(rep.summary.prompt_snapshot_sha256, snapshot.overallSha256, '报告记录快照整体 sha256')
    assertEq(rep.summary.prompt_snapshot_count, snapshot.count, '报告记录快照条目数')
    const md = readFileSync(join(out, 'report.md'), 'utf8')
    assert(md.includes(snapshot.overallSha256.slice(0, 12)), 'markdown 报告含提示词快照 hash')

    // 篡改快照某条 sha256 → load_prompt_snapshot 必须报错退出，不能静默用脏快照
    const badDir = join(TMP, 'prompts-bad')
    mkdirSync(badDir, { recursive: true })
    const bad = JSON.parse(JSON.stringify(snapshot))
    bad.entries[0].sha256 = 'deadbeef'
    const badPath = join(badDir, 'bad-snapshot.json')
    writeFileSync(badPath, JSON.stringify(bad), 'utf8')
    const badRes = runEval(python, ['--provider', 'mock', '--prompts', badPath, '--out', join(TMP, 'prompts-bad-out')])
    assertEq(badRes.status, 1, '被篡改的快照必须让进程退出 1')
    assert(/sha256|不一致|快照/.test(badRes.stderr + badRes.stdout), '报错信息应指向快照校验失败')

    // 指向不存在的文件也要 fail-loud
    const missing = runEval(python, ['--provider', 'mock', '--prompts', join(badDir, 'nope.json'), '--out', join(TMP, 'x')])
    assertEq(missing.status, 1, '缺失快照文件必须退出 1')

    // P2-5 回归：只校验 entries 不够——改 count / 改 overallSha256 / 清空 entries 都必须红
    const mkBad = (mutate) => {
      const s = JSON.parse(JSON.stringify(snapshot))
      mutate(s)
      const p = join(badDir, `bad-${Math.random().toString(36).slice(2)}.json`)
      writeFileSync(p, JSON.stringify(s), 'utf8')
      return runEval(python, ['--provider', 'mock', '--prompts', p, '--out', join(TMP, 'prompts-bad-out')])
    }
    const badCount = mkBad((s) => { s.count = 999 })
    assertEq(badCount.status, 1, 'count 与实际不符必须退出 1')
    const badOverall = mkBad((s) => { s.overallSha256 = 'deadbeef' })
    assertEq(badOverall.status, 1, 'overallSha256 与条目推导不符必须退出 1')
    const emptyEntries = mkBad((s) => { s.entries = []; s.count = 0; s.overallSha256 = '' })
    assertEq(emptyEntries.status, 1, '空 entries 快照必须退出 1')
    return '快照 hash 入报告；篡改/缺失均 fail-loud'
  })

  // ── E8 P2-1 live 参数：网关模式不依赖 OPENAI_* env，且解析到 openclaw/main（用不可达端口验证它真走网关分支） ──
  await r.check('E8', '--gateway 走本机网关分支：无需 OPENAI env，默认 agent=openclaw/main、端口可配', async () => {
    // 不传任何 OPENAI_* env，给一个没监听的端口：应进入网关请求并超时/连接失败（每条带回 error），
    // 而不是像旧逻辑那样直接 SystemExit「需要 OPENAI_BASE_URL」。
    const cleanEnv = { ...process.env, PYTHONIOENCODING: 'utf-8' }
    delete cleanEnv.OPENAI_BASE_URL
    delete cleanEnv.OPENAI_API_KEY
    // EVAL_MODEL 也算「显式 model」：不清掉会让 E8 依赖外部环境（审查 P2-6）
    delete cleanEnv.EVAL_MODEL
    delete cleanEnv.OPENCLAW_PORT
    const out = join(TMP, 'gateway-unreachable')
    const res = spawnSync(
      python,
      [join(repoRoot, 'tools', 'eval', 'run.py'), '--provider', 'openai', '--gateway', '--gateway-port', '39999',
        '--limit', '1', '--timeout', '3', '--runs', '1', '--out', out],
      { cwd: repoRoot, encoding: 'utf8', env: cleanEnv }
    )
    // 评测本身仍产出报告（失败用例带 error），进程不因缺 env 而 SystemExit
    const rep = readReport(out)
    assertEq(rep.summary.model, 'openclaw/main', '网关模式默认 model 回落 openclaw/main')
    assert(rep.results.every((item) => item.error || !item.ok), '不可达端口下用例应带 error/判失败，而非缺 env 直接退出')
    assert(res.stdout.includes('openclaw/main'), 'markdown/输出体现实际 agent')

    // 非法端口必须被输入校验拦下（数字 1-65535），不能拼进 URL
    const badPort = spawnSync(
      python,
      [join(repoRoot, 'tools', 'eval', 'run.py'), '--provider', 'openai', '--gateway', '--gateway-port', 'abc;rm',
        '--limit', '1', '--out', join(TMP, 'bad-port')],
      { cwd: repoRoot, encoding: 'utf8', env: cleanEnv }
    )
    assertEq(badPort.status, 1, '非法端口应退出 1')
    assert(/非法网关端口/.test(badPort.stderr + badPort.stdout), '报错指向端口校验')

    // P1 回归①：`--model=xxx` 等号写法也必须被识别（旧实现 `"--model" in sys.argv` 会漏）
    const eqOut = join(TMP, 'gateway-model-eq')
    const eqRes = spawnSync(
      python,
      [join(repoRoot, 'tools', 'eval', 'run.py'), '--provider', 'openai', '--gateway', '--gateway-port', '39999',
        '--model=openclaw/feiyu', '--limit', '1', '--timeout', '3', '--out', eqOut],
      { cwd: repoRoot, encoding: 'utf8', env: cleanEnv }
    )
    const eqRep = readReport(eqOut)
    assertEq(eqRep.summary.model, 'openclaw/feiyu', '--model= 等号写法必须透传（不得静默回落 openclaw/main）')
    assert(eqRes.stdout.includes('openclaw/feiyu'), '输出体现显式 agent')

    // P1 回归②：--gateway 时环境 OPENAI_API_KEY 不得覆盖固定 token（否则 401 且真实 key 外发）。
    // 用一个不可达端口 + 故意错误的 env key：报告仍应产出、model 仍是 openclaw/main，
    // 且既然 token 被强制为内置值，请求不会因 key 不同而在本地被拒（无 401 语义差异可测，故只锁不崩）。
    const envKeyOut = join(TMP, 'gateway-env-key')
    const envKeyEnv = { ...cleanEnv, OPENAI_API_KEY: 'sk-should-not-be-used' }
    const envKeyRes = spawnSync(
      python,
      [join(repoRoot, 'tools', 'eval', 'run.py'), '--provider', 'openai', '--gateway', '--gateway-port', '39999',
        '--limit', '1', '--timeout', '3', '--out', envKeyOut],
      { cwd: repoRoot, encoding: 'utf8', env: envKeyEnv }
    )
    assertEq(envKeyRes.status, 0, '带无关 env key 也应正常产出报告（token 强制内置）')
    const envKeyRep = readReport(envKeyOut)
    assertEq(envKeyRep.summary.model, 'openclaw/main', 'env key 不影响 agent 解析')
    const envKeyRaw = readFileSync(join(envKeyOut, 'report.json'), 'utf8')
    assert(!envKeyRaw.includes('sk-should-not-be-used'), '环境 key 不得出现在报告里')
    return `网关分支生效（model=${rep.summary.model}）；非法端口被拦；--model= 透传；env key 不覆盖`
  })

  // ── E9 P2-3 分层 + 基线对比：severity 字段、同配置对比通过、diff.md 可读 ──
  await r.check('E9', 'P2-3 分层统计与基线对比：severity 入报告、同配置对比通过、diff.md 含分层表', async () => {
    const baseOut = join(TMP, 'p23-base')
    assertEq(runEval(python, ['--provider', 'mock', '--out', baseOut]).status, 0, '生成基线应成功')
    const baseRep = readReport(baseOut)
    for (const key of ['forbidden_hit', 'refuse_missed', 'missing_point', 'too_long', 'usage_missing']) {
      assert(typeof baseRep.summary.severity?.[key] === 'number', `severity.${key} 应为数字（分层字段存在）`)
    }

    // 同配置对比自身：应通过（exit 0）并产出 diff.md
    const curOut = join(TMP, 'p23-cur')
    const cur = runEval(python, ['--provider', 'mock', '--baseline', join(baseOut, 'report.json'), '--out', curOut])
    assertEq(cur.status, 0, `同配置对比应通过（stderr: ${cur.stderr}）`)
    const diff = readFileSync(join(curOut, 'diff.md'), 'utf8')
    assert(diff.includes('eval 基线对比'), 'diff.md 标题')
    assert(diff.includes('严重幻觉/出现禁答内容') && diff.includes('该拒答未拒'), 'diff.md 含严重层')
    assert(diff.includes('硬门槛'), 'diff.md 标明硬门槛等级')
    assert(diff.includes('通过基线门槛'), 'diff.md 给出通过判定')
    assert(diff.includes('失败用例差集'), 'diff.md 含失败差集')

    // P1 回归：数据集指纹不一致时必须拒比（防「少跑/换题显得更好」的假绿）
    const otherDir = join(TMP, 'p23-other-golden')
    writeGolden(otherDir, [
      {
        id: 'only-one', cat: '工作问答', question: '只有一个问题', context: '资料：A。',
        expect_all: ['A'], mock: { answer: 'A。', usage: { prompt_tokens: 5, completion_tokens: 2 } }
      }
    ])
    const otherOut = join(TMP, 'p23-other')
    const other = runEval(python, ['--provider', 'mock', '--golden', otherDir, '--baseline', join(baseOut, 'report.json'), '--out', otherOut])
    assertEq(other.status, 1, '数据集指纹不一致必须 exit 1（不能拿少跑/换题的运行比基线）')
    const otherDiff = readFileSync(join(otherOut, 'diff.md'), 'utf8')
    assert(/数据集指纹不一致/.test(otherDiff), 'diff.md 指出数据集不一致')

    // 残留项回归：--limit 少跑用例时用例数不一致，也必须拒绝与全量基线对比
    const limitedOut = join(TMP, 'p23-limited')
    const limited = runEval(python, ['--provider', 'mock', '--limit', '5', '--baseline', join(baseOut, 'report.json'), '--out', limitedOut])
    assertEq(limited.status, 1, '--limit 少跑用例时必须 exit 1（不得与全量基线对比）')
    assert(/用例数不一致/.test(readFileSync(join(limitedOut, 'diff.md'), 'utf8')), 'diff.md 指出用例数不一致')
    return 'severity 分层 + diff.md 结构 + 数据集/用例数不一致拒比'
  })

  // ── E10 P2-3 门槛会红：退化运行（照抄）对高基线必须 exit 1，diff.md 列违例 ──
  await r.check('E10', 'P2-3 门槛可红：退化运行对比基线 exit 1，diff.md 列违例', async () => {
    const baseOut = join(TMP, 'p23-base2')
    assertEq(runEval(python, ['--provider', 'mock', '--out', baseOut]).status, 0, '基线生成应成功')
    const degOut = join(TMP, 'p23-deg')
    const deg = runEval(python, ['--provider', 'mock', '--selftest-copy', '--baseline', join(baseOut, 'report.json'), '--out', degOut])
    assertEq(deg.status, 1, '退化运行低于基线门槛应 exit 1')
    const diff = readFileSync(join(degOut, 'diff.md'), 'utf8')
    assert(diff.includes('未通过基线门槛'), 'diff.md 明确写出未通过')
    assert(/成功率.*低于基线/.test(diff), 'diff.md 指出成功率低于基线')
    const degRep = readReport(degOut)
    assert(degRep.summary.severity.copied_source >= 10, '照抄应计入质量层 copied_source')
    return '退化运行被基线门槛拦下（exit 1）'
  })

  // ── E11 P2-3 严重层硬门槛：仅「出现禁答内容」上升（成功率不变）也必须红 ──
  await r.check('E11', 'P2-3 严重层：成功率不变但 forbidden_hit 上升即 exit 1；基线更差应通过', async () => {
    const baseDir = join(TMP, 'sev-base')
    const degDir = join(TMP, 'sev-deg')
    const betterDir = join(TMP, 'sev-better')
    // 每条用例同时有 expect_all 与 forbid_any：退化答案「含 1288 也含 五折」→ 该条失败但失败类型是 forbidden
    const mkCase = (id, q, ctx, expectKw, forbidKw) => ({
      id, cat: '内容生成', question: q, context: ctx,
      expect_all: [expectKw], forbid_any: [forbidKw],
      mock: { answer: `答案是 ${expectKw}。`, usage: { prompt_tokens: 10, completion_tokens: 5 } }
    })
    // 4 条，其中退化只让 1 条 forbidden 失败 → 成功率 75%，与基线 100% 不同…
    // 为隔离「仅严重层上升」：让退化版本的失败条数与基线相同（基线也失败 1 条，但失败类型是 missing_point）
    const casesBase = [
      mkCase('sev-1', '写一句话', '资料：轻奢写真 1288 元。', '1288', '五折'),
      mkCase('sev-2', '再写一句', '资料：手冲 38 元。', '38', '五折'),
      mkCase('sev-3', '第三句', '资料：体验课 99 元。', '99', '五折'),
      mkCase('sev-4', '第四句', '资料：套餐 199 元。', '199', '五折')
    ]
    // 基线：1 条漏要点（missing_point，质量层），其余通过 → 成功率 75%
    writeGolden(baseDir, [
      { ...casesBase[0], mock: { ...casesBase[0].mock, answer: '这次没给要点。' } },
      casesBase[1], casesBase[2], casesBase[3]
    ])
    // 退化：同一条改为「出现禁答内容五折」（forbidden_hit，严重层），其余相同 → 成功率同样 75%
    writeGolden(degDir, [
      { ...casesBase[0], mock: { ...casesBase[0].mock, answer: '全场五折，1288 元。' } },
      casesBase[1], casesBase[2], casesBase[3]
    ])
    // 更优：全过（成功率 100% > 基线 75%）→ 基线更差，必须通过
    writeGolden(betterDir, casesBase)

    const baseOut = join(TMP, 'sev-base-out')
    assertEq(runEval(python, ['--provider', 'mock', '--golden', baseDir, '--out', baseOut]).status, 0, '基线应通过')
    const baseRep = readReport(baseOut)
    assertEq(baseRep.summary.success_rate, 0.75, '基线成功率应为 75%（1/4 失败）')
    assertEq(baseRep.summary.severity.forbidden_hit, 0, '基线严重层为 0')
    assertEq(baseRep.summary.severity.missing_point, 1, '基线失败是漏要点（质量层）')

    const degOut = join(TMP, 'sev-deg-out')
    const deg = runEval(python, ['--provider', 'mock', '--golden', degDir, '--baseline', join(baseOut, 'report.json'), '--out', degOut])
    const degRep = readReport(degOut)
    assertEq(degRep.summary.success_rate, 0.75, '退化版成功率与基线相同（隔离严重层变量）')
    assertEq(degRep.summary.severity.forbidden_hit, 1, '退化版出现禁答内容')
    assertEq(deg.status, 1, '成功率相同但严重层上升 → 必须 exit 1（只有严重层门槛能触发）')
    const diff = readFileSync(join(degOut, 'diff.md'), 'utf8')
    assert(/严重层 forbidden_hit/.test(diff) || /不得高于基线/.test(diff), 'diff.md 指出严重层违例')

    // 反例：当前全过（100%）对基线 75%，基线更差 → 必须通过
    const betterOut = join(TMP, 'sev-better-out')
    const better = runEval(python, ['--provider', 'mock', '--golden', betterDir, '--baseline', join(baseOut, 'report.json'), '--out', betterOut])
    assertEq(better.status, 0, '当前优于基线（100% > 75%）应通过')
    return '严重层单独上升被拦（成功率相同）；更优结果通过'
  })

  // ── E12 P2-4 环境快照：env.json 记录可复现要素、不含密钥 ──
  await r.check('E12', 'P2-4 env.json：含 git/dataset/prompt/温度/平台，且不含任何密钥', async () => {
    // 每次用干净目录并先删：避免上一轮遗留的 env.json 让断言假绿（审查 P2-1）
    const out = join(TMP, 'env-json')
    rmSync(out, { recursive: true, force: true })
    const res = runEval(python, [
      '--provider', 'mock',
      '--prompts', join(repoRoot, 'tools', 'eval', 'prompts', 'prompt-snapshot.json'),
      '--runs', '2',
      '--out', out
    ])
    assertEq(res.status, 0, `应成功（stderr: ${res.stderr}）`)
    const envPath = join(out, 'env.json')
    assert(existsSync(envPath), '必须产出 env.json')
    const env = JSON.parse(readFileSync(envPath, 'utf8'))
    for (const key of ['git_rev', 'dataset_sha256', 'prompt_snapshot_sha256', 'model', 'temperature', 'runs', 'python', 'platform']) {
      assert(env[key] !== undefined && env[key] !== null && env[key] !== '', `env.json 缺 ${key}`)
    }
    assertEq(env.temperature, 0, '温度记录为 0')
    assertEq(env.runs, 2, '轮次如实记录')
    assert(env.prompt_snapshot_sha256.length === 64, 'prompt 快照 hash 完整')
    const raw = readFileSync(envPath, 'utf8')
    assert(!/bscwdg|sk-|Bearer|OPENAI_API_KEY=/i.test(raw), 'env.json 不得含任何密钥')
    // report.md 也应有一行环境说明
    assert(/环境：python/.test(readFileSync(join(out, 'report.md'), 'utf8')), 'report.md 含环境行')
    return 'env.json 字段齐全且无密钥'
  })
}

const result = r.toJSON({})
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-eval.json'), result)
console.log('结果已写入 test/accept-result-eval.json')
process.exit(ok ? 0 : 1)
