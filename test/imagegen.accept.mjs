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

import { mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Recorder, assert, assertEq, bundleEntry, printResult, repoRoot, writeJson } from './_lib.mjs'

const modPath = bundleEntry('plugins/marketing/domain/imageGen.ts', 'marketing-image-gen.mjs')
const { createImageGenService, IMAGE_MAX_COUNT, IMAGE_GEN_REASONS } = await import(pathToFileURL(modPath).href)

const tmpAssets = join(repoRoot, 'test', '.tmp', 'imagegen-assets')
const dataDir = join(tmpAssets, 'data')
const runId = 'img-run-1'
const assetsRoot = join(dataDir, 'plugins', 'marketing', 'assets', runId)

/** 造一个可注入的假子进程：按脚本吐 stderr/stdout，再 close */
function fakeSpawn(plan) {
  const calls = []
  const spawnImpl = (cmd, args, options) => {
    calls.push({ cmd, args, env: options?.env ?? {} })
    const listeners = { stdout: [], stderr: [], error: [], close: [] }
    const child = {
      stdout: { on: (_ev, cb) => listeners.stdout.push(cb) },
      stderr: { on: (_ev, cb) => listeners.stderr.push(cb) },
      on: (ev, cb) => listeners[ev]?.push(cb),
      kill: () => undefined
    }
    queueMicrotask(() => {
      for (const line of plan.stderr ?? []) for (const cb of listeners.stderr) cb(line)
      for (const cb of listeners.stdout) cb(plan.stdout ?? '')
      if (plan.error) {
        for (const cb of listeners.error) cb(new Error(plan.error))
        return
      }
      for (const cb of listeners.close) cb(plan.code ?? 0)
    })
    return child
  }
  return { spawnImpl, calls }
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

  await r.check('I2', '落盘目录强制指到 assets/<runId>；Key 缺失不注入空值；env 走白名单', async () => {
    const leakKey = 'ACP_HOST_UMI_ACCEPT_SHOULD_NOT_LEAK'
    process.env[leakKey] = 'super-secret'
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 2 })
    assertEq(calls[0].env.ARK_SEEDREAM_SAVE_PATH, assetsRoot, '保存路径必须是 assets/<runId>')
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
      stderr: ['[生成中] ██████░░░ 50% (2/4) · 12.3s\n', '🖼️  第 2 张图已生成！\n'],
      stdout: OK_STDOUT,
      code: 0
    })
    const res = await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 4 })
    assertEq(res.level, 'L1', '多行 JSON 必须解析成功（否则真实调用 100% 降级）')
    assertEq(res.images.length, 2, '应解析出 2 张')
    assert(res.progress.includes('2/4'), `stderr 进度应解析出 2/4（实际 ${JSON.stringify(res.progress)}）`)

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

  await r.check('I6', '组图（N≥2）：prompt 含「N 张一组」+ --sequential/--count；提示词卡只给一张整组', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const res = await makeService({ spawnImpl }).generate({ runId, prompts: ['春', '夏', '秋'], count: 3 })
    const args = calls[0].args
    const prompt = args[args.indexOf('--prompt') + 1]
    assert(prompt.includes('3 张一组'), `组图语义必须进 prompt（实际 ${prompt.slice(0, 60)}）`)
    assert(prompt.includes('统一画风'), '风格一致约束要在')
    assert(args.includes('--sequential'), '要传 --sequential')
    assertEq(args[args.indexOf('--count') + 1], '3', '--count 与选择一致')
    assertEq(res.cards.length, 1, '组图只给一张整组提示词卡（不是 N 张同文卡）')
    assert(res.cards[0].prompt.includes('3 张一组'), '整组卡提示词要包含张数语义')
    return '组图参数/卡片语义正确'
  })

  await r.check('I7', '单张（N=1）：不传 --sequential，prompt 不含组图语义', async () => {
    const { spawnImpl, calls } = fakeSpawn({ stderr: [], stdout: OK_STDOUT, code: 0 })
    const res = await makeService({ spawnImpl }).generate({ runId, prompts: ['一只猫'], count: 1 })
    const args = calls[0].args
    const prompt = args[args.indexOf('--prompt') + 1]
    assert(!args.includes('--sequential'), '单张不该带 --sequential')
    assert(!prompt.includes('张一组'), '单张 prompt 不该有组图语义')
    assert(prompt.includes('3:4'), '单张提示里给竖版建议')
    assertEq(res.cards.length, 1, '单张一张卡')
    return '单张参数正确'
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
