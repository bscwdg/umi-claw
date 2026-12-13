// test/imagegen.accept.mjs —— M3a：配图适配器（复用 byted-ark-seedream-skill + 显式降级）
//
// 为什么这套必须存在：配图会**花真钱**，还会把 Key 交给外部脚本。这里锁五件事：
//   ① 命令行/环境里不得出现任何拼写的 api-key / save-api-key（前者进进程命令行、后者写进配置）；
//      且子进程 env 只允许白名单（不把宿主其它密钥递给外部脚本）；
//   ② 落盘目录必须被强制指到 `<dataDir>/plugins/marketing/assets/<runId>`（否则写用户桌面）；
//   ③ **真实 skill 的 stdout 是多行 beautify JSON**（对抗审查 B1 复现：逐行 parse 永远失败），
//      所以夹具必须用 `JSON.stringify(obj, null, 2)` 生成——否则这套只是自欺；
//   ④ 任何前提不满足都**显式降级**成提示词卡（L3 + reason），不静默失败、不换兜底图；
//   ⑤ `asset:read` 对 runId 与 relPath 双重校验（含 `..`/绝对路径/UNC/盘符/软链）。
//
// 零 npm 依赖：只用 node: 内置 + test/_lib.mjs；spawn/exists/时钟/Key 全部注入。

import { mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, assertDeepEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const modPath = bundleEntry('plugins/marketing/domain/imageGen.ts', 'marketing-image-gen.mjs')
const {
  createImageGenService,
  IMAGE_MAX_COUNT,
  IMAGE_GEN_MAX_TIMEOUT_MS,
  IMAGE_GEN_REASONS,
  pickImageApiKey,
  isArkKey,
  SINGLE_PROMPT_NOTE
} = await import(pathToFileURL(modPath).href)

// 宿主侧「从模型配置挑 Ark Key」是纯函数：一起打真源码验回退规则
const modelConfigPath = bundleEntry('electron/main/modelConfig.ts', 'marketing-model-config.mjs')
const { pickArkApiKeyFromConfig, describeImageModelFromConfig } = await import(pathToFileURL(modelConfigPath).href)

/** 截取顶层函数体（从 `function name(` 到下一个顶层 `\nfunction `）：避免 [\s\S]*? 跨函数匹配造成假锁 */
function sliceFn(source, name) {
  const start = source.indexOf(`function ${name}(`)
  if (start < 0) return ''
  const end = source.indexOf('\nfunction ', start + 1)
  return source.slice(start, end < 0 ? source.length : end)
}

const tmpAssets = join(repoRoot, 'test', '.tmp', 'imagegen-assets')
const dataDir = join(tmpAssets, 'data')
const runId = 'img-run-1'
const assetsRoot = join(dataDir, 'plugins', 'marketing', 'assets', runId)

/** 造一个可注入的假子进程：按脚本吐 stderr/stdout，再 close。
 *  plan 可以是单个计划，也可以是**按调用顺序**排列的计划数组（逐张生成 = N 次 spawn，测试要能区分每次结果）。 */
function fakeSpawn(plan) {
  const plans = Array.isArray(plan) ? plan : [plan]
  const calls = []
  let callIndex = 0
  const spawnImpl = (cmd, args, options) => {
    calls.push({ cmd, args, env: options?.env ?? {} })
    const current = plans[Math.min(callIndex, plans.length - 1)]
    callIndex += 1
    const listeners = { stdout: [], stderr: [], error: [], close: [] }
    if (typeof current.onSpawn === 'function') current.onSpawn(cmd, args)
    const child = {
      stdout: { on: (_ev, cb) => listeners.stdout.push(cb) },
      stderr: { on: (_ev, cb) => listeners.stderr.push(cb) },
      on: (ev, cb) => listeners[ev]?.push(cb),
      kill: () => undefined
    }
    queueMicrotask(() => {
      for (const line of current.stderr ?? []) for (const cb of listeners.stderr) cb(line)
      for (const cb of listeners.stdout) cb(current.stdout ?? '')
      if (current.error) {
        for (const cb of listeners.error) cb(new Error(current.error))
        return
      }
      for (const cb of listeners.close) cb(current.code ?? 0)
    })
    return child
  }
  return { spawnImpl, calls }
}

/** 从 argv 取最终 prompt：必须是单个 `--prompt=<text>` token。
 *  为什么单 token：skill 的 parseArgv 只把「下一个不以 -- 开头的 token」当作 --prompt 的值；
 *  用户词若以 -- 开头，分两 token 传会被丢成 flag（实测 skill 实际发送 "true"）。 */
function promptOf(args) {
  const token = args.find((item) => typeof item === 'string' && item.startsWith('--prompt='))
  return token === undefined ? undefined : token.slice('--prompt='.length)
}

function makeService(overrides = {}) {
  return createImageGenService({
    dataDir,
    nodePath: 'node',
    skillDirs: [join(tmpAssets, 'skills', 'byted-ark-seedream-skill')],
    existsImpl: () => true,
    readApiKey: async () => 'ark-test-key',
    ...overrides
  })
}

/** 真实 skill 的输出形态：multi-line beautify（generate.js 用 JSON.stringify(out, null, 2)） */
const OK_OUTPUT = {
  success: true,
  images: [
    { url: 'https://x/1.jpg', local_path: join(assetsRoot, '2026-11-28', 'a.jpg'), download_success: true },
    { url: 'https://x/2.jpg', local_path: join(assetsRoot, '2026-11-28', 'b.jpg'), download_success: false }
  ],
  metadata: { generation_time: 12.5, image_count: 2 }
}
const OK_STDOUT = JSON.stringify(OK_OUTPUT, null, 2)
// 真实场景里 stdout 前可能混日志：确保解析器不被前缀干扰
const NOISY_STDOUT = `[info] 正在优化提示词…\n${OK_STDOUT}\n`

const r = new Recorder('imagegen（M3a：skill 适配 + 降级阶梯 + 资产读取）')

try {
  await r.check('I1', 'argv 不含任何拼写的 api-key / save-api-key；Key 只经 env', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 1 })
    assertEq(calls.length, 1, '应调用一次 skill')
    const args = calls[0].args.join(' ')
    // skill 同时接受 --api-key / --api_key / --apiKey 与 --save-api-key 的变体，断言要按语义查
    assert(!/api[-_]?key/i.test(args), `argv 不得出现 api-key（实际：${args}）`)
    assert(!/save[-_]?api[-_]?key/i.test(args), 'argv 不得出现 save-api-key（会把 Key 写进配置）')
    assertEq(calls[0].env.ANTHROPIC_AUTH_TOKEN, 'ark-test-key', 'Key 只经 env 注入')
    return 'argv/env 均合规'
  })

  await r.check('I1b', '用户提示词以 -- 开头也原样进入单 token --prompt=<text>，不产生额外 flag', async () => {
    for (const text of ['--api-key', '--save-api-key', '--ar 3:4 一只猫']) {
      const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
      await makeService({ spawnImpl }).generate({ runId, prompts: [text], count: 1 })
      const args = calls[0].args
      assert(!args.includes('--api-key'), `argv 不得出现独立 --api-key（实际：${args.join(' ')}）`)
      assert(!args.includes('--save-api-key'), 'argv 不得出现独立 --save-api-key')
      assertEq(promptOf(args), `${text}。${SINGLE_PROMPT_NOTE}`, '以 -- 开头的提示词必须原样作为 --prompt 值')
      assertEq(args.filter((item) => item.startsWith('--prompt')).length, 1, '--prompt 只能出现一次')
    }
    return '单 token --prompt= 阻断 flag 注入'
  })

  await r.check('I2', '落盘目录强制指到 assets/<runId>；Key 缺失不注入空值；env 走白名单', async () => {
    const leakKey = 'ACP_HOST_UMI_ACCEPT_SHOULD_NOT_LEAK'
    process.env[leakKey] = 'super-secret'
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 2 })
    assertEq(calls.length, 2, 'N=2 逐张调用 → 2 次 spawn（旧实现一次调用传 --sequential 被 skill 拒）')
    assertEq(calls[0].env.ARK_SEEDREAM_SAVE_PATH, assetsRoot, '保存路径必须是 assets/<runId>')
    // skill 自带 HTTP 超时必须与「本次单张预算」同口径（默认 300s，而不是固定 120s）
    const skillTimeout = Number(calls[0].env.ARK_SEEDREAM_TIMEOUT_MS)
    assert(Number.isFinite(skillTimeout) && skillTimeout > 0, 'ARK_SEEDREAM_TIMEOUT_MS 必须是正数')
    assert(skillTimeout <= 300_000, `单张预算不应超过 IMAGE_GEN_TIMEOUT_MS（实际 ${skillTimeout}）`)
    assertEq(calls[0].env[leakKey], undefined, '宿主其它环境变量不得递给外部 skill')
    delete process.env[leakKey]

    const noKey = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    await makeService({ spawnImpl: noKey.spawnImpl, readApiKey: async () => null }).generate({
      runId,
      prompts: ['一只猫'],
      count: 1
    })
    assertEq(noKey.calls[0].env.ANTHROPIC_AUTH_TOKEN, undefined, '没 Key 时不注入')
    return '保存路径受控 + env 白名单'
  })

  await r.check('I3', 'skill 未安装 / 关闭 / 无 Key：三种前提各自显式降级，reason 可分支', async () => {
    const missing = await makeService({
      existsImpl: () => false,
      spawnImpl: () => {
        throw new Error('should-not-spawn')
      }
    }).generate({ runId, prompts: ['猫'], count: 3 })
    assertEq(missing.level, 'L3', '未安装 → L3')
    assertEq(missing.reason, IMAGE_GEN_REASONS.skillMissing, 'reason=skill-not-installed')

    const disabled = await makeService({ enabled: false }).generate({ runId, prompts: ['猫'], count: 1 })
    assertEq(disabled.reason, IMAGE_GEN_REASONS.disabled, '关闭 → imagery-disabled')

    // 真实 skill 无 Key 时：exit!=0、stdout 空、stderr 含「未检测到…API Key」
    const noKeySpawn = fakeSpawn({
      stderr: ['❌ 未检测到有效的 Agent Plan API Key\n'],
      stdout: '',
      code: 1
    })
    const noKey = await makeService({ spawnImpl: noKeySpawn.spawnImpl, readApiKey: async () => null }).generate({
      runId,
      prompts: ['猫'],
      count: 1
    })
    assertEq(noKey.reason, IMAGE_GEN_REASONS.noApiKey, '没 Key 必须单独报（不能混成 skill-failed）')
    return '三种降级 reason 各自正确'
  })

  await r.check('I4', '真实多行 beautify JSON 能解析成 L1（B1 回归）；stderr 进度照常解析', async () => {
    const { spawnImpl } = fakeSpawn({
      stderr: ['[生成中] ██████░░░ 50% (1/1) · 12.3s\n', '🖼️  第 2 张图已生成！\n'],
      stdout: OK_STDOUT,
      code: 0
    })
    const res = await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 1 })
    assertEq(res.level, 'L1', '多行 JSON 必须解析成功（否则真实调用 100% 降级）')
    assertEq(res.images.length, 2, '应解析出 2 张')
    assert(res.progress.includes('1/1'), `stderr 进度应解析出 1/1（实际 ${JSON.stringify(res.progress)}）`)

    const noisy = await makeService({ spawnImpl: fakeSpawn({ stderr: [], stdout: NOISY_STDOUT, code: 0 }).spawnImpl }).generate(
      { runId, prompts: ['猫'], count: 1 }
    )
    assertEq(noisy.level, 'L1', 'stdout 前混日志也要能解析（平衡括号块）')
    return 'multi-line/前缀日志都能解析'
  })

  await r.check('I5', 'stdout：下载失败保留 url；skill 报失败/空结果各自降级', async () => {
    const ok = await makeService({ spawnImpl: fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 }).spawnImpl }).generate({
      runId,
      prompts: ['猫'],
      count: 2
    })
    assertEq(ok.images[1].downloadOk, false, '下载失败标记保留')
    assertEq(ok.images[1].url, 'https://x/2.jpg', '下载失败时 url 必须回传')
    assert(ok.images[0].assetRel && !ok.images[0].assetRel.includes('..'), '受控目录内的相对路径')

    const failed = await makeService({
      spawnImpl: fakeSpawn({ stderr: [], stdout: JSON.stringify({ success: false }, null, 2), code: 0 }).spawnImpl
    }).generate({ runId, prompts: ['猫'], count: 1 })
    assertEq(failed.reason, IMAGE_GEN_REASONS.skillFailed, 'success=false → skill-failed')

    const empty = await makeService({
      spawnImpl: fakeSpawn({ stderr: [], stdout: JSON.stringify({ success: true, images: [] }, null, 2), code: 0 })
        .spawnImpl
    }).generate({ runId, prompts: ['猫'], count: 1 })
    assertEq(empty.reason, IMAGE_GEN_REASONS.emptyResult, '成功但 0 张 → empty-result')

    const nonzero = await makeService({ spawnImpl: fakeSpawn({ stderr: [], stdout: '', code: 2 }).spawnImpl }).generate({
      runId,
      prompts: ['猫'],
      count: 1
    })
    assertEq(nonzero.level, 'L3', '非 0 退出 → 降级')
    return '失败分支齐全'
  })

  await r.check('I6', 'N≥2 逐张生成：N 次单图调用，不带 --sequential/--count；逐张提示词按序；卡片逐张一条', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const res = await makeService({ spawnImpl }).generate({ runId, prompts: ['春', '夏', '秋'], count: 3 })
    assertEq(calls.length, 3, 'N 张必须调用 N 次（v5.2.6 内置模型不支持 sequential，不能一次调用传 count）')
    for (const call of calls) {
      const args = call.args
      const joined = args.join(' ')
      assert(!args.includes('--sequential'), `不得传 --sequential（实际 ${joined}）`)
      assert(!args.includes('--count'), `不得传 --count（实际 ${joined}）`)
      assertEq(args[args.indexOf('--optimize') + 1], 'false', '关闭 skill 侧隐藏 optimize：确认页看到的就是实际请求')
      assert(promptOf(args).includes('3:4'), '每张都追加画面句（raw 模式）')
    }
    const sent = calls.map((call) => promptOf(call.args))
    assert(sent[0].includes('春') && sent[1].includes('夏') && sent[2].includes('秋'), `逐张提示词要按顺序（实际 ${JSON.stringify(sent)}）`)
    assertEq(res.composedPrompts.length, 3, '回传逐张实际发送值')
    assertEq(res.cards.length, 3, '提示词卡逐张一条（逐张生成后不再是整组一张卡）')
    assert(res.cards.every((card) => card.prompt.includes('3:4')), '卡片内容是最终提示词')
    assertEq(res.failedCount, 0, '全部成功 failedCount=0')
    return '逐张调用参数/提示词/卡片正确'
  })

  await r.check('I6b', '兼容：只传 1 条描述但选 3 张 → 循环取用，仍逐张调用', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const res = await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 3 })
    assertEq(calls.length, 3, 'N=3 仍逐张调用')
    assert(calls.every((call) => promptOf(call.args).includes('一只猫')), '不足 count 时循环同一描述')
    assertEq(res.composedPrompts.length, 3)
    return '单描述循环取用兼容'
  })

  await r.check('I7', '单张（N=1）：不传 --sequential/--count，prompt 追加画面句；卡片一张', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const res = await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 1 })
    assertEq(calls.length, 1, '单张只调用一次')
    const args = calls[0].args
    const prompt = promptOf(args)
    assert(!args.includes('--sequential'), '单张不该带 --sequential')
    assert(!args.includes('--count'), '单张不该带 --count')
    assert(prompt.includes('3:4'), '单张提示里给竖版建议')
    assertEq(res.cards.length, 1, '单张一张卡')
    assertEq(res.composedPrompts.length, 1, 'composedPrompts 长度 1')
    return '单张参数正确'
  })

  await r.check('I20', 'composedPrompt 回传：UI 的「本次发送提示词」必须等于实际传给 skill 的 --prompt', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const single = await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 1 })
    const singlePrompt = promptOf(calls[0].args)
    assertEq(single.composedPrompt, singlePrompt, '单张：composedPrompt = 实际 --prompt（含比例/构图句）')
    assert(single.composedPrompt.includes('3:4'), 'composedPrompt 要含自动追加的比例句')

    const { spawnImpl: spawnSeq, calls: callsSeq } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const group = await makeService({ spawnImpl: spawnSeq }).generate({ runId, prompts: ['春', '夏', '秋'], count: 3 })
    assertEq(callsSeq.length, 3, '逐张调用 3 次')
    for (let i = 0; i < callsSeq.length; i += 1) {
      assertEq(group.composedPrompts[i], promptOf(callsSeq[i].args), `第 ${i + 1} 张回传值要等于实际 --prompt`)
    }
    assertEq(group.composedPrompt, group.composedPrompts.join('\n\n'), 'composedPrompt 多张时是逐张拼接（老 UI 兜底）')
    return '实际发送提示词可回传给 UI'
  })

  await r.check('I22', 'promptMode=final：确认页里用户确认的提示词原样发送，不重复追加画面句', async () => {
    const finals = ['用户确认的最终提示词 A', '用户确认的最终提示词 B']
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const res = await makeService({ spawnImpl }).generate({ runId, prompts: finals, count: 2, promptMode: 'final' })
    assertEq(calls.length, 2, 'final 模式也逐张调用')
    const sent = calls.map((call) => promptOf(call.args))
    assertDeepEq(sent, finals, 'final 模式必须原样发送（不能二次追加）')
    assert(!sent[0].includes('3:4'), 'final 模式不得再自动追加画面句')
    assertDeepEq(res.composedPrompts, finals, '回传值就是用户确认值')
    return 'final 模式原样发送'
  })

  await r.check('I23', '逐张部分失败：保留成功图并回传 failedCount；全失败才整批降级', async () => {
    const partial = fakeSpawn([
      { stderr: ['boom'], stdout: '', code: 2 },
      { stderr: [], stdout: OK_STDOUT, code: 0 }
    ])
    const res = await makeService({ spawnImpl: partial.spawnImpl }).generate({ runId, prompts: ['甲', '乙'], count: 2 })
    assertEq(res.level, 'L1', '至少一张成功就不能整批降级（否则用户已花的那张白花）')
    assertEq(res.failedCount, 1, '失败张数回传 UI')
    assertDeepEq(res.failedIndexes, [0], '失败张下标回传（UI 用来标「未生成」）')
    assert(res.images.length >= 1, '成功图必须保留')
    assert(res.images.every((img) => img.promptIndex === 1), '成功图要带自己的提示词下标（不能按成功顺序错位）')

    const allFail = fakeSpawn([{ stdout: '', code: 2 }, { stdout: '', code: 2 }])
    const failed = await makeService({ spawnImpl: allFail.spawnImpl }).generate({ runId, prompts: ['甲', '乙'], count: 2 })
    assertEq(failed.level, 'L3', '全失败才降级')
    assertEq(failed.reason, IMAGE_GEN_REASONS.skillFailed, '原因可分支')
    assertEq(failed.cards.length, 2, 'L3 提示词卡逐张一条')
    assertEq(failed.failedCount, 2, '全失败 failedCount = 全部张数')
    assertDeepEq(failed.failedIndexes, [0, 1], '全失败 failedIndexes = 全部下标')
    return '部分失败保留成果；全失败降级'
  })

  await r.check('I24', 'final 模式 prompts 条数必须等于 count（否则静默循环/丢弃 = 重复付费）', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    let code = null
    let reason = null
    try {
      await makeService({ spawnImpl }).generate({ runId, prompts: ['只有一条'], count: 3, promptMode: 'final' })
    } catch (e) {
      code = e?.code ?? null
      reason = e?.details?.reason ?? null
    }
    assertEq(code, 'VALIDATION_ERROR', '条数不一致必须显式拒绝')
    assertEq(reason, 'image-final-count-mismatch', 'reason 可分支')
    assertEq(calls.length, 0, '校验失败不能 spawn（不能先花钱）')
    return 'final 条数契约生效'
  })

  await r.check('I25', '空/仅标点提示词与超长提示词：入口拒绝，不 spawn', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const svc = makeService({ spawnImpl })
    for (const prompts of [['。'], ['  。  ']]) {
      let code = null
      try {
        await svc.generate({ runId, prompts, count: 1 })
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `仅标点 ${JSON.stringify(prompts)} 必须拒绝`)
    }
    // 长度口径与 skill 一致：UTF-16 length，不是 code point（1600 个 emoji = 3200 > 3000）
    let longCode = null
    try {
      await svc.generate({ runId, prompts: ['🎨'.repeat(1600)], count: 1 })
    } catch (e) {
      longCode = e?.code ?? null
    }
    assertEq(longCode, 'VALIDATION_ERROR', '超长（UTF-16 口径）必须拒绝')
    // final 是生产路径：纯标点/纯符号/纯 emoji 也必须拒绝（之前只修了 raw，final 会花钱 spawn 一次）
    for (const prompts of [['。'], ['...'], [' ，。 '], ['——'], ['…'], ['🎨']]) {
      let finalCode = null
      try {
        await svc.generate({ runId, prompts, count: 1, promptMode: 'final' })
      } catch (e) {
        finalCode = e?.code ?? null
      }
      assertEq(finalCode, 'VALIDATION_ERROR', `final 纯标点/符号 ${JSON.stringify(prompts)} 必须拒绝`)
    }
    assertEq(calls.length, 0, '全部校验失败都不应 spawn')
    return '空/超长/纯标点入口拒绝'
  })

  await r.check('I26', '总预算 = 单张超时 × N 且封顶 900s：预算耗尽不再 spawn，剩余张记失败', async () => {
    assertEq(IMAGE_GEN_MAX_TIMEOUT_MS, 900_000, '总预算封顶常量必须与实现一致')
    let tick = 0
    const fakeClock = () => {
      tick += 1
      // 第 1 次是 startedAt（0）；后续每次 now() 都跳到 10000ms，第一次循环就超预算
      return tick === 1 ? 0 : 10_000
    }
    const svc = createImageGenService({
      dataDir,
      nodePath: 'node',
      skillDirs: [join(tmpAssets, 'skills', 'byted-ark-seedream-skill')],
      existsImpl: () => true,
      readApiKey: async () => null,
      timeoutMs: 100,
      now: fakeClock,
      spawnImpl: () => {
        throw new Error('should-not-spawn')
      }
    })
    const res = await svc.generate({ runId, prompts: ['甲', '乙', '丙'], count: 3 })
    assertEq(res.level, 'L3', '预算耗尽应降级')
    assertEq(res.failedCount, 3, '剩余 3 张全部记失败')
    assertDeepEq(res.failedIndexes, [0, 1, 2], 'failedIndexes 覆盖全部未执行下标')
    return '预算耗尽短路正确'
  })
  await r.check('I27', '参考图：大 base64 走配置文件 + runner（不占命令行）；非法参考图入口拒绝', async () => {
    const ref = 'data:image/png;base64,' + 'A'.repeat(9000)
    const spawns = []
    const cfgs = []
    const { spawnImpl } = fakeSpawn({
      stderr: [],
      stdout: OK_STDOUT,
      code: 0,
      onSpawn: (cmd, args) => {
        spawns.push({ cmd, args })
        if (args[0] === '-e') cfgs.push(JSON.parse(readFileSync(args[3], 'utf8')))
      }
    })
    const res = await makeService({ spawnImpl }).generate({
      runId,
      prompts: ['一只猫'],
      count: 1,
      referenceImages: [[ref]]
    })
    assertEq(res.level, 'L1', '带参考图应正常生成')
    assertEq(spawns.length, 1, '只 spawn 一次')
    assertEq(spawns[0].args[0], '-e', '大参考图必须走 runner（-e），不能直接塞命令行')
    assert(!spawns[0].args.join(' ').includes('A'.repeat(100)), '命令行不得出现大块 base64')
    assertEq(cfgs.length, 1, 'runner 配置文件可读')
    const refArgIndex = cfgs[0].args.indexOf('--reference_images')
    assert(refArgIndex > 0, '配置里必须有 --reference_images')
    const refs = JSON.parse(cfgs[0].args[refArgIndex + 1])
    assertDeepEq(refs, [ref], '参考图原样进 skill 参数')

    // 非法参考图（非图片 data URL）：入口拒绝，不 spawn
    const bad = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    let code = null
    try {
      await makeService({ spawnImpl: bad.spawnImpl }).generate({
        runId,
        prompts: ['一只猫'],
        count: 1,
        referenceImages: [['not-an-image']]
      })
    } catch (e) {
      code = e?.code ?? null
    }
    assertEq(code, 'VALIDATION_ERROR', '非法参考图必须拒绝')
    assertEq(bad.calls.length, 0, '非法参考图不能 spawn')
    return '参考图走 runner + 入口校验正确'
  })

  await r.check('I21', '索引落库：第一张实际发送值 + 逐张提示词/promptIndex 都要进索引', async () => {
    const entryRel = 'test/.tmp/image-ipc-entry2.ts'
    const entryAbs = join(repoRoot, entryRel)
    mkdirSync(dirname(entryAbs), { recursive: true })
    writeFileSync(
      entryAbs,
      [
        "export { registerImageIpc, MARKETING_IMAGE_CHANNELS, setImageAssetsStore } from '../../plugins/marketing/main/ipc/image'",
        "export { setChannelRegistrar } from '../../plugins/marketing/main/ipc/channelRegistrar'"
      ].join('\n')
    )
    const ipcMod2 = await import(pathToFileURL(bundleEntry(entryRel, 'marketing-image-ipc2.mjs')).href)
    const handlers3 = new Map()
    ipcMod2.setChannelRegistrar({
      handle: (channel, fn) => handlers3.set(channel, fn),
      handleEvent: (channel, fn) => handlers3.set(channel, fn)
    })
    const adds = []
    const generateArgs = []
    ipcMod2.setImageAssetsStore({
      add: async (projectId, contentId, record) => { adds.push({ projectId, contentId, record }) },
      list: async () => []
    })
    ipcMod2.registerImageIpc({
      generate: async (request) => {
        generateArgs.push(request)
        return {
          level: 'L1',
          reason: null,
          images: [
            { url: 'https://x/1.jpg', localPath: null, assetRel: '2026-11-29/1.jpg', downloadOk: true, promptIndex: 0 },
            { url: 'https://x/2.jpg', localPath: null, assetRel: '2026-11-29/2.jpg', downloadOk: true, promptIndex: 2 }
          ],
          cards: [],
          composedPrompt: `一只猫。${SINGLE_PROMPT_NOTE}\n\n一只狗。${SINGLE_PROMPT_NOTE}\n\n一只鸟。${SINGLE_PROMPT_NOTE}`,
          composedPrompts: [`一只猫。${SINGLE_PROMPT_NOTE}`, `一只狗。${SINGLE_PROMPT_NOTE}`, `一只鸟。${SINGLE_PROMPT_NOTE}`],
          progress: [],
          durationMs: 1,
          failedCount: 0,
          failedIndexes: []
        }
      },
      readAsset: () => ({ dataUrl: 'data:image/png;base64,AA==' })
    })
    ipcMod2.setChannelRegistrar(null)
    const channels2 = ipcMod2.MARKETING_IMAGE_CHANNELS
    const ref = 'data:image/png;base64,AA=='
    const res = await handlers3.get(channels2.generate)('p1', {
      runId: 'img-test-1',
      prompts: [`一只猫。${SINGLE_PROMPT_NOTE}`, `一只狗。${SINGLE_PROMPT_NOTE}`, `一只鸟。${SINGLE_PROMPT_NOTE}`],
      count: 3,
      promptMode: 'final',
      references: [[ref], [], []],
      contentId: 'c1'
    })
    assertEq(res.ok, true, 'generate 成功')
    assertEq(generateArgs[0]?.referenceImages?.[0]?.[0], ref, '合法参考图要透传到 domain')
    // 非法参考图：IPC 入口拒绝，不把脏字符串交给 domain/skill
    const badRef = await handlers3.get(channels2.generate)('p1', {
      runId: 'img-test-2',
      prompts: ['一只猫'],
      count: 1,
      references: [['not-an-image']],
      contentId: 'c1'
    })
    assertEq(badRef.ok, false, '非法参考图必须拒绝')
    assertEq(badRef.error.code, 'VALIDATION_ERROR', '非法参考图走校验码')
    // 对抗审查 F2：renderer 传 count=Infinity + references 曾会让主进程死循环（循环边界吃未校验 count）
    const badCount = await handlers3.get(channels2.generate)('p1', {
      runId: 'img-test-3',
      prompts: ['一只猫'],
      count: Infinity,
      references: [[]],
      contentId: 'c1'
    })
    assertEq(badCount.ok, false, 'count=Infinity 必须拒绝')
    assertEq(badCount.error.code, 'VALIDATION_ERROR', 'count 越界走校验码（不能进循环）')
    assertEq(adds.length, 1, 'L1 + contentId 要落索引')
    assertEq(adds[0].record.prompt, `一只猫。${SINGLE_PROMPT_NOTE}`, '索引 run 级兜底=第一张实际发送值')
    // 逐张提示词 + promptIndex 必须原样进索引（删掉 image.ts 的 prompts/promptIndex 接线要红）
    assertDeepEq(adds[0].record.prompts, [`一只猫。${SINGLE_PROMPT_NOTE}`, `一只狗。${SINGLE_PROMPT_NOTE}`, `一只鸟。${SINGLE_PROMPT_NOTE}`], '索引要带逐张提示词')
    assertDeepEq(adds[0].record.images.map((img) => img.promptIndex), [0, 2], '索引图片要带 promptIndex（部分失败不错位）')
    // 回填还原：索引里的附加句剥掉后等于原草稿
    const sharedMod = await import(pathToFileURL(bundleEntry('plugins/marketing/shared/promptText.ts', 'prompt-text.mjs')).href)
    assertEq(sharedMod.stripComposedPrompt(adds[0].record.prompts[0]), '一只猫', '历史回填要能还原用户草稿（P7 不叠加）')
    return '索引存实际发送值 + 逐张提示词，且可还原草稿'
  })

  await r.check('I8', `张数越界（0 / ${IMAGE_MAX_COUNT + 1}）与非法 runId → VALIDATION_ERROR`, async () => {
    const service = makeService({
      spawnImpl: () => {
        throw new Error('should-not-spawn')
      }
    })
    for (const count of [0, IMAGE_MAX_COUNT + 1]) {
      let code = null
      try {
        await service.generate({ runId, prompts: ['猫'], count })
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `count=${count} 必须拒绝`)
    }
    for (const bad of ['', '.', '..', '../x', 'a/b', 'C:evil']) {
      let code = null
      try {
        await service.generate({ runId: bad, prompts: ['猫'], count: 1 })
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `runId=${JSON.stringify(bad)} 必须拒绝`)
    }
    return '越界与非法 runId 显式拒绝'
  })

  await r.check('I9', 'asset:read：受控目录内可读；runId/relPath 穿越、绝对路径、UNC 一律 VALIDATION_ERROR', async () => {
    mkdirSync(join(assetsRoot, '2026-11-28'), { recursive: true })
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    writeFileSync(join(assetsRoot, '2026-11-28', 'a.png'), png)
    const service = makeService()
    const ok = service.readAsset(runId, '2026-11-28/a.png')
    assert(ok.dataUrl.startsWith('data:image/png;base64,'), 'dataURL mime 正确')
    assertEq(ok.bytes, png.length, '字节数回传')

    // runId 穿越（对抗审查 B2 的真实洞）：必须 VALIDATION_ERROR，不能「碰巧找不到」
    let runIdCode = null
    try {
      service.readAsset('../../../..', 'claw-desktop/package.json')
    } catch (e) {
      runIdCode = e?.code ?? null
    }
    assertEq(runIdCode, 'VALIDATION_ERROR', 'runId 穿越必须是 VALIDATION_ERROR')

    for (const bad of ['../../../../etc/passwd', '/abs/x.png', '\\\\127.0.0.1\\c$\\x.png', 'C:/Windows/win.ini', '../other/x.png']) {
      let code = null
      try {
        service.readAsset(runId, bad)
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', `越界路径必须 VALIDATION_ERROR：${bad}（实际 ${code}）`)
    }

    // 软链：受控目录里指向外部的链必须被 realpath 守卫挡住（无权限建链时跳过并显式记 SKIP）
    const link = join(assetsRoot, '2026-11-28', 'evil.png')
    try {
      symlinkSync(join(repoRoot, 'package.json'), link, 'file')
      let code = null
      try {
        service.readAsset(runId, '2026-11-28/evil.png')
      } catch (e) {
        code = e?.code ?? null
      }
      assertEq(code, 'VALIDATION_ERROR', '软链指向外部必须拒绝')
    } catch (e) {
      r.skip('I9b', '软链守卫', `当前环境无法创建符号链接：${e?.message ?? e}`)
    }
    rmSync(tmpAssets, { recursive: true, force: true })
    return '读图受控 + 穿越/软链拒绝'
  })

  await r.check('I10', '异常注入：spawn 同步抛、exists 抛错、超时，都不能把主进程打挂', async () => {
    const spawnThrows = await makeService({
      spawnImpl: () => {
        throw new Error('spawn EACCES')
      }
    }).generate({ runId, prompts: ['猫'], count: 1 })
    assertEq(spawnThrows.level, 'L3', 'spawn 抛错 → 降级')
    assertEq(spawnThrows.reason, IMAGE_GEN_REASONS.skillMissing, 'spawn 失败按 skill 缺失处理')

    const existsThrows = await makeService({
      existsImpl: () => {
        throw new Error('EACCES')
      }
    }).generate({ runId, prompts: ['猫'], count: 1 })
    assertEq(existsThrows.level, 'L3', 'exists 抛错 → 降级（不抛裸错）')

    // 超时：注入极短超时 + 永不 close 的假子进程
    const hang = createImageGenService({
      dataDir,
      nodePath: 'node',
      skillDirs: [join(tmpAssets, 'skills', 'x')],
      existsImpl: () => true,
      timeoutMs: 20,
      spawnImpl: () => ({
        stdout: { on: () => undefined },
        stderr: { on: () => undefined },
        on: () => undefined,
        kill: () => undefined
      })
    })
    const timedOut = await hang.generate({ runId, prompts: ['猫'], count: 1 })
    assertEq(timedOut.level, 'L3', '超时 → 降级')
    return '异常路径全部降级不崩'
  })

  // ── Key 设置入口 + 模型配置回退（用户要求：没设置就复用模型配置页的 Key） ──
  await r.check('I11', 'Key 裁决优先级：插件单独配置 > 模型配置回退 > 无；ark- 形态校验', async () => {
    const pluginFirst = pickImageApiKey('ark-plugin-key-123', 'ark-model-key-456')
    assertEq(pluginFirst.source, 'plugin', '两处都有时用插件配置')
    assertEq(pluginFirst.key, 'ark-plugin-key-123', '取插件 Key')

    const fallback = pickImageApiKey(null, 'ark-model-key-456')
    assertEq(fallback.source, 'model', '没单独配置 → 复用模型配置')
    assertEq(fallback.key, 'ark-model-key-456', '取模型 Key')

    const none = pickImageApiKey('  ', undefined)
    assertEq(none.source, 'none', '两处都没有 → none')
    assertEq(none.key, null, '不返回空串')
    assertEq(pickImageApiKey('ark-a-1', null).source, 'plugin', '空白模型 Key 不影响插件优先')

    // 口径贴 skill generate.js:184：`ark-` + 至少 1 位主体（不是我们自己发明的 ≥8）
    assertEq(isArkKey('ark-12345678'), true, '合法 ark Key')
    assertEq(isArkKey('ark-123'), true, '只要主体非空就算（与 skill 一致）')
    assertEq(isArkKey('ark-'), false, '没有主体不算')
    assertEq(isArkKey('sk-1234567890'), false, '非 ark 前缀不算')
    assertEq(isArkKey(''), false, '空串不算')
    assertEq(isArkKey('ark-12 3'), false, '内部空白不算（与 skill 正则一致）')
    return 'plugin/model/none 三态正确'
  })

  await r.check('I12', 'pickArkApiKeyFromConfig：优先激活 provider 的 ark Key，其次任一 ark Key，普通 key 不回退', async () => {
    const activeArk = pickArkApiKeyFromConfig({
      activeProvider: 'volc',
      providers: [
        { id: 'deepseek', apiKey: 'sk-deepseek-xxx' },
        { id: 'volc', apiKey: 'ark-active-key-1' }
      ]
    })
    assertEq(activeArk, 'ark-active-key-1', '激活 provider 是 ark → 用它')

    const otherArk = pickArkApiKeyFromConfig({
      activeProvider: 'deepseek',
      providers: [
        { id: 'deepseek', apiKey: 'sk-deepseek-xxx' },
        { id: 'volc', apiKey: 'ark-other-key-2' }
      ]
    })
    assertEq(otherArk, 'ark-other-key-2', '激活不是 ark 但别的 provider 有 ark → 用它')

    const noArk = pickArkApiKeyFromConfig({
      activeProvider: 'deepseek',
      providers: [{ id: 'deepseek', apiKey: 'sk-deepseek-xxx' }]
    })
    assertEq(noArk, null, '只有普通 key → 不回退（否则 skill 只会 401）')
    assertEq(pickArkApiKeyFromConfig(null), null, '空配置安全')
    return '模型配置回退规则正确'
  })

  await r.check('I12b', 'describeImageModelFromConfig：判断 provider 是否方舟系 + 是否有 ark- Key', async () => {
    const ark = describeImageModelFromConfig({
      activeProvider: 'volc',
      providers: [{ id: 'volc', model: 'doubao-seedream-5.0-lite', apiKey: 'ark-k-1', baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3' }]
    })
    assertEq(ark.arkProvider, true, '方舟 provider 应识别为 arkProvider')
    assertEq(ark.hasArkKey, true, '有 ark- Key')
    assertEq(ark.provider, 'volc', '回 provider id')
    assertEq(ark.model, 'doubao-seedream-5.0-lite', '回 model')

    const plain = describeImageModelFromConfig({
      activeProvider: 'deepseek',
      providers: [{ id: 'deepseek', model: 'deepseek-chat', apiKey: 'sk-deepseek-xxx' }]
    })
    assertEq(plain.arkProvider, false, 'DeepSeek 不是方舟系')
    assertEq(plain.hasArkKey, false, '普通 Key 不算 ark- Key')

    const otherArk = describeImageModelFromConfig({
      activeProvider: 'deepseek',
      providers: [
        { id: 'deepseek', model: 'deepseek-chat', apiKey: 'sk-x' },
        { id: 'ark', model: 'doubao-pro', apiKey: 'ark-k-2' }
      ]
    })
    assertEq(otherArk.hasArkKey, true, '别的 provider 有 ark- Key 也算可复用')
    assertEq(
      otherArk.arkProvider,
      false,
      '激活的是 DeepSeek：arkProvider 不能因为别的 provider 有 ark Key 就为真（否则 UI 会自相矛盾）'
    )
    assertEq(describeImageModelFromConfig(null).hasArkKey, false, '空配置安全')
    return '方舟判定与 Key 复用判定正确'
  })

  await r.check('I14', '行为：按 preload 的真实参数形状调用 key:set（单参）能保存；非法 Key 被拒', async () => {
    // 用真实 image.ts + 真实 channelRegistrar：注入假 registrar 捕获 handler，再按渲染端形状调用
    const entryRel = 'test/.tmp/image-ipc-entry.ts'
    const entryAbs = join(repoRoot, entryRel)
    mkdirSync(dirname(entryAbs), { recursive: true })
    writeFileSync(
      entryAbs,
      [
        "export { registerImageIpc, MARKETING_IMAGE_CHANNELS } from '../../plugins/marketing/main/ipc/image'",
        "export { setChannelRegistrar } from '../../plugins/marketing/main/ipc/channelRegistrar'"
      ].join('\n')
    )
    const ipcMod = await import(pathToFileURL(bundleEntry(entryRel, 'marketing-image-ipc.mjs')).href)
    const handlers = new Map()
    ipcMod.setChannelRegistrar({
      handle: (channel, fn) => handlers.set(channel, fn),
      handleEvent: (channel, fn) => handlers.set(channel, fn)
    })
    const saved = []
    ipcMod.registerImageIpc(
      {
        generate: async () => ({ level: 'L3', reason: 'skill-not-installed', images: [], cards: [], progress: [], durationMs: 0 }),
        readAsset: () => ({ dataUrl: 'data:image/png;base64,AA==' })
      },
      {
        available: () => true,
        status: async () => ({ configured: true, source: 'plugin', capability: null }),
        set: async (value) => {
          saved.push(value)
        },
        clear: async () => {
          saved.push(null)
        }
      }
    )
    ipcMod.setChannelRegistrar(null)

    const channels = ipcMod.MARKETING_IMAGE_CHANNELS
    const keySet = handlers.get(channels.keySet)
    assert(typeof keySet === 'function', 'keySet 必须注册')

    // 关键：preload 发的是**一个**参数（value），handler 必须按单参解析
    const okRes = await keySet('ark-12345678')
    assertEq(okRes.ok, true, `单参调用应成功（实际 ${JSON.stringify(okRes)}）`)
    assertEq(saved[0], 'ark-12345678', '保存的是 trim 后的 Key')

    const badRes = await keySet('sk-not-ark-key')
    assertEq(badRes.ok, false, '非法前缀必须拒绝')
    assertEq(badRes.error.code, 'VALIDATION_ERROR', '错误码 VALIDATION_ERROR')
    assert(!JSON.stringify(badRes).includes('sk-not-ark-key'), '错误信封不得回显 Key 本体')

    const statusRes = await handlers.get(channels.keyStatus)()
    assertEq(statusRes.data.source, 'plugin', 'status 走 keyStore')
    const clearRes = await handlers.get(channels.keyClear)()
    assertEq(clearRes.ok, true, 'clear 成功')

    // safeStorage 不可用：保存/清除都必须显式失败（不能「假成功」）
    const handlers2 = new Map()
    ipcMod.setChannelRegistrar({
      handle: (channel, fn) => handlers2.set(channel, fn),
      handleEvent: (channel, fn) => handlers2.set(channel, fn)
    })
    ipcMod.registerImageIpc(
      {
        generate: async () => ({
          level: 'L3',
          reason: 'imagery-disabled',
          images: [],
          cards: [],
          progress: [],
          durationMs: 0
        }),
        readAsset: () => ({ dataUrl: '' })
      },
      {
        available: () => false,
        status: async () => ({ configured: false, source: 'none', capability: null }),
        set: async () => undefined,
        clear: async () => undefined
      }
    )
    ipcMod.setChannelRegistrar(null)
    const unavailable = await handlers2.get(channels.keySet)('ark-12345678')
    assertEq(unavailable.ok, false, 'safeStorage 不可用时保存必须失败')
    assertEq(unavailable.error.code, 'PLUGIN_OPERATION_FAILED', '错误码指向环境不支持')
    assertEq(unavailable.error.details?.reason, 'secrets-unavailable', 'reason 可分支')
    const unavailableClear = await handlers2.get(channels.keyClear)()
    assertEq(unavailableClear.ok, false, 'clear 也不能假装成功（否则 Key 会复活）')
    return '单参契约 + 非法拒绝 + 不回显 + 不可用显式失败'
  })
  await r.check('I15', '门禁行为：hostOps 的「读模型 Key」能力只给 marketing，work/第三方拿不到', async () => {
    const gatePath = bundleEntry('electron/main/services/pluginHostOps.ts', 'plugin-host-ops.mjs')
    const { hostOpsForPlugin } = await import(pathToFileURL(gatePath).href)
    const base = {
      notify: () => undefined,
      resolveImageApiKey: async () => 'ark-model-key',
      describeImageModel: async () => ({ arkProvider: true, provider: 'volc', model: 'm', hasArkKey: true })
    }
    const marketing = hostOpsForPlugin('marketing', base)
    assert(typeof marketing.resolveImageApiKey === 'function', 'marketing 保留 resolveImageApiKey')
    assert(typeof marketing.describeImageModel === 'function', 'marketing 保留 describeImageModel')

    for (const id of ['work', 'hello', 'third.party.plugin']) {
      const gated = hostOpsForPlugin(id, base)
      assertEq(gated.resolveImageApiKey, undefined, id + ' 不得拿到 resolveImageApiKey')
      assertEq(gated.describeImageModel, undefined, id + ' 不得拿到 describeImageModel')
      assert(typeof gated.notify === 'function', id + ' 其它 hostOps 能力照常保留')
    }

    // 宿主没实现这两个可选能力时，marketing 也不应该凭空多出来（不能抛）
    const bare = hostOpsForPlugin('marketing', { notify: () => undefined })
    assertEq(bare.resolveImageApiKey, undefined, '宿主未实现时不注入')
    return 'marketing 有 / work 与第三方没有 / 缺省安全'
  })

  await r.check('I16', 'M3c-1 资产索引：生成后落索引、重开能列、删内容级联清索引与目录', async () => {
    const modPath = bundleEntry('plugins/marketing/domain/contentImages.ts', 'marketing-content-images.mjs')
    const { createContentImagesStore, CONTENT_IMAGES_MAX } = await import(pathToFileURL(modPath).href)
    const dir = join(repoRoot, 'test', '.tmp', 'content-images')
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const assetsRoot = join(dir, 'assets')
    mkdirSync(join(assetsRoot, 'img-a'), { recursive: true })
    mkdirSync(join(assetsRoot, 'img-b'), { recursive: true })
    const mem = new Map()
    const kv = {
      get: async (k) => mem.get(k) ?? null,
      set: async (k, v) => { if (v === null) mem.delete(k); else mem.set(k, v) }
    }
    const removed = []
    const store = createContentImagesStore({
      kv,
      assetsRoot,
      exists: () => true,
      removeDir: (d) => removed.push(d),
      now: () => 1700000000000
    })
    const fresh = await store.add('p1', 'c1', {
      runId: 'img-a',
      prompt: '一只猫',
      images: [
        { assetRel: '2026-11-28/a.png', localPath: '/x/a.png', url: 'https://x/a.png' },
        { assetRel: null, localPath: null, url: 'https://x/b.png' }
      ]
    })
    assertEq(fresh.length, 1, '只索引可回显的受控路径（无 assetRel 的跳过）')
    const listed = await store.list('p1', 'c1')
    assertEq(listed.length, 1, '重开后能列出同一条内容的配图（刷新不丢）')
    assertEq(listed[0].runId, 'img-a', 'runId 落库（assets 目录名）')
    assertEq(listed[0].assetRel, '2026-11-28/a.png', 'assetRel 落库')
    assertEq(listed[0].createdAt, 1700000000000, '时间可注入（测试确定性）')
    assertEq((await store.list('p1', 'other')).length, 0, '按内容隔离')

    // 同一条内容再生成一次 → 追加而不是覆盖
    await store.add('p1', 'c1', { runId: 'img-b', prompt: '', images: [{ assetRel: 'b.png', localPath: null, url: '' }] })
    assertEq((await store.list('p1', 'c1')).length, 2, '多次生成是追加索引')

    // 删除内容级联：清索引 + 删对应 runId 目录
    const del = await store.removeForContent('p1', 'c1')
    assertEq(del.records, 2, '级联删 2 条索引')
    assertEq(del.dirs, 2, '级联删 2 个 assets/<runId> 目录')
    assertEq(removed.length, 2, '目录删除被调用')
    assertEq((await store.list('p1', 'c1')).length, 0, '索引已清空')

    // runId 穿越必须拒绝（它会拼进删除路径）
    let code = null
    try {
      await store.add('p1', 'c1', { runId: '../evil', prompt: '', images: [{ assetRel: 'a.png', localPath: null, url: '' }] })
    } catch (e) { code = e?.code ?? null }
    assertEq(code, 'VALIDATION_ERROR', 'runId 穿越拒绝')

    // KV 不可用：索引功能关闭但不报错（不能因为宿主没注入 kv 就把生成搞挂）
    const noKv = createContentImagesStore({ kv: null, assetsRoot })
    assertEq(noKv.isEnabled(), false, '未注入 kv 时索引关闭')
    assertEq((await noKv.list('p1', 'c1')).length, 0, '读不到就返回空')
    await noKv.add('p1', 'c1', { runId: 'img-a', prompt: '', images: [{ assetRel: 'a.png', localPath: null, url: '' }] })
    rmSync(dir, { recursive: true, force: true })
    return '索引写入/读取/级联/穿越/KV 缺省都正确'
  })

  await r.check('I17', 'M3c-1 接线：索引通道/生成落库/删除级联/历史回显都在生产代码里', async () => {
    const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')
    const manifest = JSON.parse(read('plugins/marketing/plugin.json'))
    assert(Array.isArray(manifest.inject) && manifest.inject.includes('kv'), 'manifest 必须 inject kv（否则索引写入会被注册期校验拦住）')
    const imageSrc = read('plugins/marketing/main/ipc/image.ts')
    assert(imageSrc.includes("'marketing:content:images:list'"), 'IPC 要有历史配图 list 通道')
    assert(/setImageAssetsStore/.test(imageSrc), '索引通过 setter 注入')
    assert(/imageAssets\.add\(projectId, contentId/.test(imageSrc), '生成成功后要落索引')
    const contentSrc = read('plugins/marketing/main/ipc/content.ts')
    assert(/removeForContent\(projectId, id\)/.test(contentSrc), '删内容要级联清配图')
    const preloadSrc = read('electron/preload/index.ts')
    assert(preloadSrc.includes('marketing:content:images:list'), 'preload 暴露历史配图通道')
    const storeSrc = read('plugins/marketing/ui/store.ts')
    assert(/listContentImages/.test(storeSrc), 'store 有历史配图读取')
    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    assert(/contentId: c\.id/.test(pageSrc), '生成配图要带上归属内容')
    assert(/loadImageHistory/.test(pageSrc), '打开内容要回显历史配图')
    return 'manifest/IPC/级联/preload/store/UI 全部接线'
  })

  await r.check('I18', '内容中心体验项：归档恢复 / 版本对比 / a11y / 分页 / 重新生成收弹窗', async () => {
    const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')
    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    // #3 归档可恢复（没有恢复入口时，误归档只能改库）
    assert(/恢复为草稿/.test(pageSrc) && /setStatus\('draft'\)/.test(pageSrc), '归档内容要有「恢复为草稿」入口')
    // #4 版本对比：接的是可测纯函数，不是内联拼接
    assert(/from '\.\.\/versionDiff'/.test(pageSrc), '页面要用 versionDiff 模块做对比')
    assert(/toggleDiff\(v\)/.test(pageSrc) && /diffRows/.test(pageSrc), '版本行要有对比入口与 diff 渲染')
    // 版本全文展开原先从没被赋值（死代码）：现在要有按钮驱动，且与对比互斥
    assert(/toggleVersionBody\(v\)/.test(pageSrc), '版本行要有「查看全文」入口')
    // #5 a11y：已收进插件内 ModalShell（页面不再自己挂 window 监听）
    const modalSrc = read('plugins/marketing/ui/components/ModalShell.vue')
    const a11ySrc = read('plugins/marketing/ui/modalA11y.ts')
    for (const needle of ['role="dialog"', 'aria-modal="true"', 'aria-labelledby']) {
      assert(modalSrc.includes(needle), `ModalShell 要有 ${needle}`)
    }
    assert(/role="presentation"/.test(modalSrc), '遮罩要标记 presentation')
    // 挂载即打开：不能再用 watch(visible)（v-if 挂载时 visible 已 true，watch 无 immediate 从不执行）
    assert(/onMounted\(\(\) => \{[\s\S]{0,120}a11y\.open\(\)/.test(modalSrc), 'ModalShell 挂载时要真的接上 a11y')
    assert(/addEventListener\('keydown'/.test(modalSrc) && /removeEventListener\('keydown'/.test(modalSrc), 'ModalShell 必须真的注册/摘掉 keydown')
    assert(/panelRef\.value\?\.focus\(\)/.test(modalSrc), '打开要聚焦面板')
    assert(/instanceof HTMLElement\) target\.focus\(\)/.test(modalSrc), '关闭要真的归还焦点')
    assert(/onBeforeUnmount\(\(\) => \{[\s\S]{0,80}a11y\.close\(\)/.test(modalSrc), 'ModalShell 卸载时要摘监听并归还焦点')
    assert(!/watch\(\s*\(\) =>/.test(modalSrc), 'ModalShell 不得再用 watch(visible) 接线')
    assert(/event\.isComposing/.test(a11ySrc), 'ESC 要跳过输入法组合键（modalA11y）')
    assert(/focusBefore/.test(a11ySrc), '关闭弹窗要归还焦点（modalA11y）')
    assert(/removeKeydown/.test(a11ySrc) && /restoreFocus/.test(a11ySrc), '关闭要摘监听 + 归还焦点')
    // 2026-12 收口：遮罩点击不关闭（点遮罩误触会丢未保存内容），关闭只走右上角 ✕ / ESC / 调用方按钮
    assert(!/@click\.self/.test(modalSrc), '遮罩点击不得绑定关闭（防误触）')
    assert(/class="[^"]*\bms-close\b/.test(modalSrc) && /@click="emit\('close'\)"/.test(modalSrc), '右上角 ✕ 关闭钮必须在位')
    assert(/<ModalShell v-if="editor"/.test(pageSrc) && /@close="onModalClose\(\)"/.test(pageSrc), '内容中心用 v-if 挂载 ModalShell，关闭先过确认框')
    // #6 分页：渲染端切片 + 页码条
    assert(/pagedContents/.test(pageSrc) && /PAGE_SIZE/.test(pageSrc), '列表要按页切片')
    assert(/第 \{\{ page \}\} \/ \{\{ totalPages \}\} 页/.test(pageSrc), '要有「第 x/y 页」提示')
    // #2 弹窗内重新生成：先落库再生成，随后收弹窗让三路面板可见
    assert(/draftPatch\(e\)/.test(sliceFn(pageSrc, 'regenOnEditor')), '重新生成前要把当前编辑落库')
    assert(/closeEditor\(\)/.test(sliceFn(pageSrc, 'regenOnEditor')), '重新生成后要收起弹窗（否则看不到流式结果）')
    return '体验项接线齐全'
  })

  await r.check('I13', '接线：Key 通道/设置入口/优先级都在生产代码里（静态锁）', async () => {
    const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')
    const ipcSrc = read('plugins/marketing/main/ipc/image.ts')
    for (const channel of [
      "'marketing:content:images:key:status'",
      "'marketing:content:images:key:set'",
      "'marketing:content:images:key:clear'"
    ]) {
      assert(ipcSrc.includes(channel), `IPC 应声明 ${channel}`)
    }
    assert(/isArkKey\(key\)/.test(ipcSrc), '写入前校验 ark- 形态')
    assert(!/apiKey.*message/i.test(ipcSrc), '不把 Key 拼进错误文案')

    const mainSrc = read('plugins/marketing/main.ts')
    assert(/secrets\.get\('imageApiKey'\)/.test(mainSrc), '插件单独配置读取')
    assert(/hostOps\??\.resolveImageApiKey/.test(mainSrc), '模型配置回退读取')
    assert(/pickImageApiKey\(pluginKey, modelKey\)/.test(mainSrc), '优先级由纯函数裁决')
    assert(/registerImageIpc\(marketing\.images, imageKeyStore\)/.test(mainSrc), 'Key 存储已注入 IPC')

    const preloadSrc = read('electron/preload/index.ts')
    for (const channel of [
      'marketing:content:images:key:status',
      'marketing:content:images:key:set',
      'marketing:content:images:key:clear'
    ]) {
      assert(preloadSrc.includes(channel), `preload 应暴露 ${channel}`)
    }

    const pageSrc = read('plugins/marketing/ui/pages/ContentCenter.vue')
    assert(/配图 Key/.test(pageSrc), '内容中心有 Key 设置入口')
    assert(/getImageKeyStatus/.test(pageSrc), '进页面读 Key 来源')
    assert(/复用模型配置里的 Ark Key/.test(pageSrc), 'UI 明示「复用模型配置」')
    assert(/火山方舟 Seedream 5\.0（默认 Flash，可切 Pro）/.test(pageSrc), 'UI 明示 Seedream 走火山方舟，且不写已下线的 Lite')
    assert(!/doubao-seedream-5\.0-lite/.test(pageSrc), 'UI 不得再出现已下线的 Lite 型号')
    assert(/source === 'none'/.test(pageSrc), '非方舟警告只在「未配置」时出现（已单独配置/复用时不打脸）')
    assert(/type="password"/.test(pageSrc), 'Key 输入框是 password')
    // 2026-12-11 用户要求：配图 Key 默认折叠；状态用括号小字，展开用最右侧 ^ 符号（不是按钮）
    assert(/imageKeyExpanded = ref\(false\)/.test(pageSrc), '配图 Key 默认折叠')
    assert(/class="image-key-caret"/.test(pageSrc), '展开/收起入口是最右侧的 ^ 符号（不是按钮）')
    assert(/>\s*\^\s*</.test(pageSrc), '折叠/展开统一用 ^ 符号，不切换字符')
    assert(/is-expanded/.test(pageSrc), '展开状态靠 class 旋转同一个符号')
    assert(/imageKeyStatusBrief/.test(pageSrc) && /复用模型 Key/.test(pageSrc), '折叠态只显示括号小字状态')
    assert(/v-if="imageKeyExpanded"/.test(pageSrc), 'Key 输入区只在展开时渲染')
    assert(/本机无法单独保存/.test(pageSrc), 'safeStorage 不可用时有明确提示')
    assert(/available\(\)/.test(ipcSrc), 'IPC 显式查 safeStorage 可用性')
    assert(/hostOpsForPlugin/.test(read('electron/main/services/pluginHostOps.ts')), '收窄逻辑集中在一个纯函数里')

    // 用户反馈「看不到配图/配图 Key」：这两块必须在弹窗顶部（正文 textarea 之前），否则要滚动才看见
    // 注意：确认页自己也用 form-textarea，所以定位正文框要用它独有的 rows="12"（不能用类名）
    assert(
      pageSrc.indexOf('配图 Key') > 0 && pageSrc.indexOf('配图 Key') < pageSrc.indexOf('class="form-textarea" rows="12"'),
      '配图区（含 Key 行）必须在正文编辑框之前，打开弹窗就能看到'
    )
    assert(/function resetImageState\(\)/.test(pageSrc), '配图状态有统一重置函数（避免 A 的图串到 B）')
    // 必须按「函数体」断言：用 /*[sS]*?*/ 跨函数匹配会命中后面 resetImageState 自身的声明，是假锁
    assert(sliceFn(pageSrc, 'closeEditor').includes('resetImageState()'), '关闭弹窗要清配图状态')
    assert(sliceFn(pageSrc, 'openEditor').includes('resetImageState()'), '打开另一条内容要清配图状态')
    assert(/v-for="n in 4"/.test(pageSrc), '1–4 张选择器必须在（用户投诉的就是看不到它）')
    const doGenerateBody = sliceFn(pageSrc, 'doGenerate')
    assert(doGenerateBody.includes('await reload()'), '普通生成后要 reload：否则新草稿不出现')
    assert(
      doGenerateBody.indexOf('await reload()') > 0 &&
        doGenerateBody.indexOf('await reload()') < doGenerateBody.indexOf('catch (e)'),
      'reload 必须在成功分支（不能只在失败分支刷新）'
    )
    const retryBody = sliceFn(pageSrc, 'retryRun')
    assert(retryBody.includes('await reload()'), '重试生成后也要刷新内容列表')
    const watchBody = sliceFn(pageSrc, 'setFilter') // 切商家逻辑在 watch 回调里，用 loadRuns 出现次数兜底
    assert(/watch\(/.test(pageSrc) && (pageSrc.match(/void loadRuns\(\)/g) ?? []).length >= 3, '切商家/重试/生成后都要刷新生成记录')
    void watchBody

    // 2026-11-29 页面整体核对：这几条是真实修过的 bug，锁住防回归
    // 结构化判定：rejectAndRewrite 函数体内不得出现裸 revision 标识符（revision_count / nextRevision 不算）
    const rejectBody = sliceFn(pageSrc, 'rejectAndRewrite')
    assert(!/\brevision\b/.test(rejectBody), '驳回函数体内不得出现未定义变量 revision（曾导致 ReferenceError）')
    assert(/feedback: note/.test(pageSrc), '驳回意见要随生成请求下发')
    // 二次确认必须是插件内联实现：import 宿主 ConfirmDialog 会把 pluginUiHostImport 从 4 顶到 5（全量 accept 会红）
    assert(sliceFn(pageSrc, 'askRemoveItem').includes('openConfirm('), '删除内容必须二次确认（AGENTS §4.3）')
    assert(/@click\.stop="askRemoveItem\(c\)"/.test(pageSrc), '列表删除按钮必须接 askRemoveItem（接线锁）')
    assert(sliceFn(pageSrc, 'requestCloseEditor').includes('openConfirm('), '未保存修改关闭时必须二次确认')
    assert(sliceFn(pageSrc, 'runConfirm').includes('action?.()'), '确认框要真的执行待确认动作')
    assert(!/ConfirmDialog/.test(pageSrc), '不得 import 宿主确认组件（pluginUiHostImport ratchet 4/4）')
    assert(sliceFn(pageSrc, 'formatTime').includes('Number.isNaN(date.getTime())'), 'formatTime 必须防非法时间')
    assert(sliceFn(pageSrc, 'executeImageGeneration').includes('seq !== imageSeq'), '在途配图响应必须按序号丢弃（防串台）')
    // 2026-12 用户反馈：配图要先展示实际提示词给用户确认/修改后再生成
    assert(/imagePromptConfirmDrafts/.test(pageSrc), '要有生成前提示词确认页（逐张可编辑）')
    assert(/openImagePromptConfirm\(\)/.test(pageSrc), '「生成配图」先打开确认页，不直接花钱生成')
    assert(/promptMode: 'final'/.test(pageSrc), '确认后按 final 原样发送（不再二次追加）')
    assert(/确认生成/.test(pageSrc), '要有「确认生成」按钮')
    assert(/@click="confirmGenerateImages\(\)"/.test(pageSrc), '确认按钮要接 confirmGenerateImages')
    assert(sliceFn(pageSrc, 'doGenerate').includes("filterStatus.value = ''"), '非「全部」筛选下生成后要复位筛选')
    assert(/@close="onModalClose\(\)"/.test(pageSrc), 'ModalShell 关闭要经 onModalClose')
    assert(/@click\.self="closeEditor\(\)"/.test(pageSrc) === false, '不得有绕过确认的遮罩直关')
    // 头部固定：关闭按钮必须在独立 header 里（body 滚动不会带走它）
    const modalShellSrc = read('plugins/marketing/ui/components/ModalShell.vue')
    assert(/ms-head/.test(modalShellSrc) && /ms-close/.test(modalShellSrc), 'ModalShell 要有固定头部与右上角关闭')

    // M1 修订次数链路：store 映射 → EditorState → 预判（任一环断掉，UI 预判就永远第 1 次）
    const storeSrc = read('plugins/marketing/ui/store.ts')
    assert(sliceFn(storeSrc, 'toContentItem').includes('revision_count'), 'store 必须把 revision_count 映射进 ContentItem')
    assert(pageSrc.includes('revision_count: c.revision_count'), '打开编辑器要带出 revision_count')

    // 状态类动作必须连同正文一起提交：只发 status 会让服务端用旧正文发布/审核
    for (const fn of ['setStatus', 'markPublished', 'rejectAndRewrite']) {
      assert(sliceFn(pageSrc, fn).includes('draftPatch('), `${fn} 必须连同正文改动一起持久化（防发布旧稿）`)
    }

    // 版本加载必须走统一入口（token 守卫覆盖所有写入点，不只 openEditor）
    assert(sliceFn(pageSrc, 'persistEditor').includes('loadVersionsFor('), '保存后版本刷新走统一入口')
    assert(sliceFn(pageSrc, 'saveAsUserVersion').includes('loadVersionsFor('), '存版本后走统一入口')
    assert(sliceFn(pageSrc, 'refreshEditorFromDb').includes('loadVersionsFor('), '采纳后刷新走统一入口')

    // 生成记录切商家不能串：seq + 项目身份双校验
    assert(sliceFn(pageSrc, 'loadRuns').includes('seq === runsSeq'), '生成记录要按 seq 丢弃迟到响应')

    const hostSrc = read('electron/main/index.ts')
    assert(/resolveImageApiKey: async \(\) => pickArkApiKeyFromConfig/.test(hostSrc), '宿主注入模型配置回退')

    // 安全边界：能力收窄在 services/pluginHostOps（纯函数，I15 有行为测试），pluginRuntime 只做委托
    const runtimeSrc = read('electron/main/services/pluginRuntime.ts')
    assert(
      /hostOpsForPlugin\(info\.id, deps\.hostOps\(\)\)/.test(runtimeSrc),
      'pluginRuntime 委托 hostOpsForPlugin 收窄'
    )
    assert(/from '\.\/pluginHostOps'/.test(runtimeSrc), '收窄逻辑在独立纯函数里（可行为测试）')
    return '通道/入口/优先级均已接线'
  })

  await r.check('I28', '只出封面 CoverStudio：独立弹窗存在，调 generateImages 不传 contentId（不建内容记录）', async () => {
    const read = (rel) => readFileSync(join(repoRoot, rel), 'utf-8')
    let coverSrc = ''
    try {
      coverSrc = read('plugins/marketing/ui/components/CoverStudio.vue')
    } catch (e) {
      throw new Error(`CoverStudio.vue 不存在：${e?.message ?? e}`)
    }
    assert(/<ModalShell/.test(coverSrc), 'CoverStudio 用 ModalShell 渲染弹窗')
    assert(!/defineProps/.test(coverSrc), '对外契约：无 props')
    assert(/defineEmits<\{ \(e: 'close'\): void \}>\(\)/.test(coverSrc), '对外契约：emit close')
    // 关闭统一走 requestClose：生成中拒绝关闭（否则已计费的在途请求结果被丢弃、留下孤儿图）
    assert(/@close="requestClose"/.test(coverSrc), '关闭统一走 requestClose（生成中可拦截）')
    assert(/function requestClose\(\): void \{[\s\S]{0,260}?generating\.value[\s\S]{0,260}?emit\('close'\)/.test(coverSrc), 'requestClose：生成中拦截、否则 emit close')
    assert(/useMarketingStore/.test(coverSrc), '依赖 marketing store')
    assert(/from '\.\.\/coverStudio'/.test(coverSrc), '提示词组装走纯逻辑 coverStudio')
    assert(/createCoverRunId\(\)/.test(coverSrc), 'runId 由纯函数按 cover-<base36>-<random> 生成')
    assert(/listLearnedImageStyles\(/.test(coverSrc), '风格下拉要含已学风格')
    assert(/getImageStyleLock\(/.test(coverSrc), '有项目锁定默认风格时默认选中')
    assert(/getImageKeyStatus\(/.test(coverSrc), '展示配图 Key 状态')
    assert(/type="file"/.test(coverSrc), '参考图上传')
    assert(/navigator\.clipboard\.write\(/.test(coverSrc), '复制图片（PNG）到剪贴板')
    assert(/readImageAsset\(/.test(coverSrc), 'L1 结果用 readImageAsset 读回 dataURL')
    assert(/localPath/.test(coverSrc), '无 assetRel 时展示本地路径')
    assert(/result\.level === 'L3'/.test(coverSrc), 'L3 提示词卡分支')
    // 图上文字提示：从最终提示词解析（与发送内容同源），压缩/改词时明确告知用户
    assert(/parsePromptTextSection/.test(coverSrc), '确认页要解析提示词里的图文字')
    assert(coverSrc.includes('图上文字'), '确认页要显示「图上文字」预览')
    assert(/pageTextHints/.test(coverSrc), '逐页图上文字提示状态在位')
    const callBody = sliceFn(coverSrc, 'confirmGenerate')
    assert(callBody.includes('generateImages('), '确认后调 store.generateImages')
    assert(/promptMode: 'final'/.test(callBody), '确认词按 final 原样发送')
    assert(/references:/.test(callBody), '逐页参考图透传')
    assert(!/contentId\s*:/.test(callBody), '生成调用不得传 contentId（不建内容记录）')
    assert(!/contentId/.test(coverSrc), '组件源码不出现 contentId')
    assert(!/\b(createContent|updateContent|generateContent)\(/.test(coverSrc), '不写文案/不建内容记录')
    const logicSrc = read('plugins/marketing/ui/coverStudio.ts')
    assert(/defaultRolesForCount\(/.test(logicSrc), '复用 imagePlan 的默认用途编排')
    assert(/composePagePrompt\(/.test(logicSrc), '复用 imagePlan 的提示词组装')
    return 'CoverStudio 接线正确且不建内容记录'
  })

  // ── I29 IPC 序列化：Vue reactive Proxy 不能过 structured clone ──────────────
  await r.check(
    'I29',
    '生图 payload 先转 plain 再 IPC：Vue reactive Proxy 会被 structuredClone 拒绝（否则渲染端只报兜底错、主进程无日志）',
    async () => {
      const storeMod = await import(
        pathToFileURL(bundleEntry('plugins/marketing/ui/store.ts', 'marketing-store-plain.mjs')).href
      )
      assertEq(typeof storeMod.toIpcPlainImagePayload, 'function', 'store 导出 toIpcPlainImagePayload')
      // 前置：Proxy 确实不能 structuredClone（否则本用例无意义）
      const proxied = new Proxy(['data:image/png;base64,AAA'], {})
      let cloneErr = null
      try {
        structuredClone({ references: [proxied] })
      } catch (e) {
        cloneErr = e
      }
      assert(cloneErr && /clone/i.test(String(cloneErr.message)), '前置：Proxy 不能被 structuredClone')
      // 行为：转 plain 后可 clone，且数据不丢（references 逐页逐张）
      const plain = storeMod.toIpcPlainImagePayload({
        runId: 'cover-a-b',
        prompts: ['猫'],
        count: 1,
        promptMode: 'final',
        references: [new Proxy(['data:image/png;base64,AAA'], {})],
        contentId: null
      })
      const cloned = structuredClone(plain)
      assertDeepEq(cloned.references, [['data:image/png;base64,AAA']], 'references 深拷为 plain 数组且内容不丢')
      assertEq(cloned.runId, 'cover-a-b', 'runId 保留')
      assertEq(cloned.count, 1, 'count 保留')
      assertEq(cloned.contentId, undefined, 'contentId=null 不放进 payload')
      // 结构锁：generateImages / 学风格都必须先转 plain（防止以后又直接 invoke reactive 值）
      const storeSrc = readFileSync(join(repoRoot, 'plugins/marketing/ui/store.ts'), 'utf-8')
      assert(
        /async function generateImages[\s\S]{0,900}?toIpcPlainImagePayload\(payload\)/.test(storeSrc),
        'generateImages 必须先转 plain 再 IPC'
      )
      assert(
        /async function learnImageStyle[\s\S]{0,500}?map\(\(item\) => String/.test(storeSrc),
        '学风格 images 也要转 plain'
      )
      return 'payload plain 化 + IPC 可克隆 ✓'
    }
  )
} catch (e) {
  console.error('验收脚本自身异常:', e)
  await r.check('X', '脚本意外中断', async () => {
    throw e
  })
}

const result = r.toJSON()
writeJson(join(repoRoot, 'test', 'accept-result-imagegen.json'), result)
printResult(result)
process.exit(result.failed === 0 && result.total > 0 ? 0 : 1)
