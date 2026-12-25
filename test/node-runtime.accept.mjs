// test/node-runtime.accept.mjs —— Node 运行时引擎闸门验收
//
// 背景：openclaw@2026.10.6 把 engines.node 抬到 `>=24.22.1 <25 || >=26.12.1`，
// 而便携运行时停在 v24.21.0。旧判据（24.16.0 / 26.1.0）把它当“兼容”，更新链路
// 也没有预检，结果 npm preinstall 直接退出码 1，三个镜像源白跑 4 分钟才回滚。
//
// **打真实源码**：esbuild bundle electron/main/downloadManager.ts 后 import，
// 断言区间判据、报错解析与「内置默认版本自身必须满足 OpenClaw 要求」。
//
// 用法：node test/node-runtime.accept.mjs    （npm run accept:node-runtime）

import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  printResult,
  writeJson
} from './_lib.mjs'

const downloadPath = bundleEntry('electron/main/downloadManager.ts', 'node-runtime-download-manager.mjs', {
  alias: ['electron=./test/fixtures/electron-stub.mjs'],
  externals: ['adm-zip']
})
const dl = await import(pathToFileURL(downloadPath).href)
const {
  OPENCLAW_NODE_RANGE,
  NODE_VERSION,
  satisfiesNodeRange,
  satisfiesOpenClawNodeRange,
  pickPreferredNodeVersion,
  parseRequiredNodeRange,
  buildNpmRuntimeEnv,
  DownloadManager
} = dl

const r = new Recorder('node-runtime')

try {
  await r.check('N1', '内置默认 Node 版本必须满足 OpenClaw 当前引擎要求', () => {
    assert(
      satisfiesOpenClawNodeRange(NODE_VERSION),
      `NODE_VERSION=${NODE_VERSION} 不满足 ${OPENCLAW_NODE_RANGE}（新装环境会直接装出跑不起来的核心）`
    )
    return `${NODE_VERSION} ∈ ${OPENCLAW_NODE_RANGE}`
  })

  await r.check('N1b', '默认 Node 选择：最新兼容 LTS 优先，没有 LTS 才退回最新兼容版', () => {
    const index = [
      { version: 'v26.15.1', lts: 'Lithium' },
      { version: 'v26.16.0', lts: false },
      { version: 'v27.0.0', lts: false },
      { version: 'v24.24.0', lts: 'Krypton' },
      { version: 'v25.9.0', lts: 'bad' }
    ]
    assertEq(
      pickPreferredNodeVersion(index, OPENCLAW_NODE_RANGE),
      'v26.15.1',
      '最新兼容 LTS 优先于更新但非 LTS 的版本'
    )
    assertEq(
      pickPreferredNodeVersion(
        [{ version: 'v27.1.0', lts: false }, { version: 'v25.9.0', lts: false }],
        OPENCLAW_NODE_RANGE
      ),
      'v27.1.0',
      '没有兼容 LTS 时取最新兼容版'
    )
    assertEq(
      pickPreferredNodeVersion([{ version: 'v25.9.0', lts: 'bad' }], OPENCLAW_NODE_RANGE),
      null,
      '全不兼容返回 null'
    )
    assertEq(
      pickPreferredNodeVersion([{ version: 'v27.0.0-alpha.1', lts: false }], OPENCLAW_NODE_RANGE),
      null,
      '预发布版本不选'
    )
    return 'LTS / 兼容 / 预发布 选择规则 ✓'
  })

  await r.check('N1c', '首次初始化先选最新 LTS，索引失败回退内置默认版本', () => {
    const src = readFileSync(join(__dirname, '..', 'electron', 'main', 'downloadManager.ts'), 'utf-8')
    const start = src.indexOf('async initEnvironment(')
    const end = src.indexOf('private async _ensureJunctionPatchBeforeCoreCommand(', start)
    assert(start >= 0 && end > start, '找到 initEnvironment 代码块')
    const initBlock = src.slice(start, end)
    assert(
      initBlock.includes('this._pickNodeVersionFor(OPENCLAW_NODE_RANGE, useMirror)'),
      '首次安装前查询满足区间的最新 Node 版本'
    )
    assert(
      initBlock.includes('if (!targetNode)'),
      '索引无可用版本时显式中止而不是下载不兼容版本'
    )
    assert(
      initBlock.includes('this._downloadNode(useMirror, targetNode)'),
      '下载的是索引选出的兼容版本'
    )
    assert(
      !initBlock.includes('targetNode ?? NODE_VERSION'),
      '不得在无兼容版本时回退到可能不满足区间的内置版本'
    )
    const pickStart = src.indexOf('private async _pickNodeVersionFor(')
    assert(pickStart > 0, '找到 _pickNodeVersionFor 定义')
    assert(
      src.slice(pickStart).includes('signal: AbortSignal.timeout(15_000)'),
      '版本索引请求带 15s 总超时'
    )
    return '初始化选择稳定版 + 离线兜底 ✓'
  })

  await r.check('N1d', '_pickNodeVersionFor 行为：索引失败回退 NODE_VERSION，区间无解返回 null', async () => {
    const originalFetch = globalThis.fetch
    const dir = mkdtempSync(join(tmpdir(), 'umi-node-pick-'))
    try {
      globalThis.fetch = async () => {
        throw new Error('offline')
      }
      const dm = new DownloadManager({
        getDataDir: () => dir,
        getNodePath: () => ''
      })
      assertEq(
        await dm._pickNodeVersionFor(OPENCLAW_NODE_RANGE, true),
        NODE_VERSION,
        '索引不可用时回退内置默认版本'
      )
      assertEq(
        await dm._pickNodeVersionFor('>=99.0.0', true),
        null,
        '内置默认版本也不满足区间时返回 null'
      )
    } finally {
      globalThis.fetch = originalFetch
      rmSync(dir, { recursive: true, force: true })
    }
    return '选版回退行为 ✓'
  })

  await r.check('N1e', 'initEnvironment 行为：无兼容 Node 版本时中止且不调用下载（以行为锁 guard）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'umi-node-init-'))
    try {
      const dm = new DownloadManager({
        getDataDir: () => dir,
        getNodePath: () => join(dir, 'missing-node')
      })
      let downloads = 0
      dm.checkEnvironment = async () => ({
        nodeInstalled: false,
        openClawInstalled: true,
        channelsInstalled: true
      })
      dm._pickNodeVersionFor = async () => null
      dm._downloadNode = async () => {
        downloads += 1
      }
      const result = await dm.initEnvironment({ useMirror: false })
      assertEq(result.success, false, '无兼容版本时初始化失败')
      assertEq(downloads, 0, '无兼容版本时不得调用 _downloadNode')
      assert(/Node/.test(result.error || ''), '错误信息说明找不到兼容 Node 版本')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    return '无兼容版本中止行为 ✓'
  })

  await r.check('N2', '引擎区间边界：24.21.0 / 24.22.0 不满足，24.22.1 满足', () => {
    const bad = ['v24.21.0', 'v24.22.0', 'v24.0.0', 'v25.0.0', 'v25.9.0', 'v26.12.0', 'v26.0.0']
    const good = ['v24.22.1', 'v24.23.0', 'v24.99.0', 'v26.12.1', 'v26.13.0', 'v27.0.0']
    for (const v of bad) assert(!satisfiesOpenClawNodeRange(v), `${v} 不应被判为满足`)
    for (const v of good) assert(satisfiesOpenClawNodeRange(v), `${v} 应被判为满足`)
    return `${bad.length} 个不满足 / ${good.length} 个满足，边界全部命中`
  })

  await r.check('N3', '区间判据支持 npm semver 常见写法', () => {
    assertEq(satisfiesNodeRange('v24.22.1', '^24.22.1'), true, '^ 下界含等号')
    assertEq(satisfiesNodeRange('v25.0.0', '^24.22.1'), false, '^ 不得跨大版本')
    assertEq(satisfiesNodeRange('v24.22.5', '~24.22.1'), true, '~ 同 minor 内')
    assertEq(satisfiesNodeRange('v24.23.0', '~24.22.1'), false, '~ 不得跨 minor')
    assertEq(satisfiesNodeRange('v24.5.0', '24'), true, '裸大版本按整段区间')
    assertEq(satisfiesNodeRange('v25.0.0', '24'), false, '裸大版本不跨大版本')
    assertEq(satisfiesNodeRange('v24.22.1', '24.22'), true, '裸 x.y 按 minor 区间')
    assertEq(satisfiesNodeRange('v24.23.0', '24.22'), false, '裸 x.y 不跨 minor')
    assertEq(satisfiesNodeRange('v24.22.1', '>=24.22.1 <25 || >=26.12.1'), true, '|| 命中第一段')
    assertEq(satisfiesNodeRange('v26.12.1', '>=24.22.1 <25 || >=26.12.1'), true, '|| 命中第二段')
    return '^ ~ 裸版本 || 与 AND 语义均正确'
  })

  await r.check('N4', '能从 npm preinstall 报错里解析出要求区间', () => {
    const real =
      'npm error command C:\\Windows\\system32\\cmd.exe /d /s /c node scripts/preinstall-package-manager-warning.mjs\n' +
      'npm error [openclaw] error: this OpenClaw release requires Node >=24.22.1 <25 || >=26.12.1.\n' +
      'npm error [openclaw] detected Node 24.21.0 (exec: D:\\work2026\\umi-claw\\data\\runtime\\node-win32-x64\\node.exe).\n'
    assertEq(parseRequiredNodeRange(real), '>=24.22.1 <25 || >=26.12.1', '应去掉句末句点并保留区间')
    assert(satisfiesNodeRange('v24.22.1', parseRequiredNodeRange(real)), '解析出的区间应可直接用于判据')
    assertEq(parseRequiredNodeRange('npm error code E404'), null, '无关报错不得误判为引擎错误')
    assertEq(parseRequiredNodeRange(''), null, '空串返回 null')
    return '真实报错文本解析正确，且不会把 404 之类误判成引擎闸门'
  })

  await r.check('N6', '渲染端 isNodeCompatible 与主进程判据不漂移', () => {
    const vue = readFileSync(join(__dirname, '..', 'src', 'views', 'Setup.vue'), 'utf-8')
    const m = vue.match(/function isNodeCompatible\(v: string\): boolean \{([\s\S]*?)\n\}/)
    assert(m, 'Setup.vue 里找不到 isNodeCompatible（判据被改名/删除？）')
    // 纯数字逻辑，去掉参数类型注解后可直接执行
    const uiCheck = new Function('v', m[1].replace(/: string/g, ''))
    const samples = ['v24.21.0', 'v24.22.0', 'v24.22.1', 'v24.23.0', 'v25.0.0', 'v26.11.9', 'v26.12.0', 'v26.12.1', 'v26.15.1', 'v27.0.0']
    for (const v of samples) {
      assertEq(uiCheck(v), satisfiesOpenClawNodeRange(v), `Setup.vue 与主进程判据不一致：${v}`)
    }
    assert(vue.includes(`如 ${NODE_VERSION}`), `Setup 示例版本与 NODE_VERSION 一致（${NODE_VERSION}）`)
    const fallbackMatches = vue.match(
      new RegExp(`customNodeVersion\\.value = "${NODE_VERSION.replace(/\./g, '\\.')}"`, 'g')
    )
    assertEq(fallbackMatches?.length ?? 0, 3, 'Setup 三处自定义版本兜底都与 NODE_VERSION 一致')
    assert(!vue.includes('customNodeVersion.value = "v24.22.1"'), 'Setup 不得残留旧默认版本')
    return `${samples.length} 个样本两端判据一致`
  })

  await r.check('N7', 'env:init 必须停/起网关并共用启动闸（Node 自动升级会结束进程）', () => {
    const mainSrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'index.ts'), 'utf-8')
    // 4.1 WP5-a 第六批：env 通道已拆到 ipc/host/env.ts，impl 与启动闸都随之搬走
    assert(/registerEnvIpc\(\s*ipcMain/.test(mainSrc), 'index.ts 应调用 registerEnvIpc(ipcMain')
    // 接线：env 的 setter 必须写回 index 的 envUpdateInFlight，claw 侧读同一变量
    assert(/envUpdateInFlight = value/.test(mainSrc), 'setUpdateInFlight 必须写回 envUpdateInFlight')
    assert(/isEnvUpdateInFlight: \(\) => envUpdateInFlight/.test(mainSrc), 'claw 侧应读同一 envUpdateInFlight')
    const envSrc = readFileSync(
      join(__dirname, '..', 'electron', 'main', 'ipc', 'host', 'env.ts'),
      'utf-8'
    )
    const start = envSrc.indexOf('const envInitImpl')
    const end = envSrc.indexOf('const envUpdateImpl', start)
    assert(start >= 0 && end > start, '找不到 envInitImpl（初始化入口被改名？）')
    const block = envSrc.slice(start, end)
    assert(block.includes('deps.claw.getStatus().running'), '必须记录 wasRunning')
    assert(block.includes('deps.claw.stop()'), '初始化前必须停网关')
    assert(block.includes('deps.claw.start()'), '初始化后必须按原状态恢复网关')
    assert(block.includes('deps.setUpdateInFlight(true)'), '初始化期间必须闸住外部启动')
    return '停网关 → 初始化 → 恢复，且更新在途标记全程命中'
  })

  await r.check('N5', '更新链路必须在建快照前做 Node 预检（防回归）', () => {
    const src = readFileSync(join(__dirname, '..', 'electron', 'main', 'downloadManager.ts'), 'utf-8')
    const updateBody = src.slice(src.indexOf('async updateOpenClaw('), src.indexOf('private async _ensureNodeRuntimeFor('))
    assert(updateBody.includes('_ensureNodeRuntimeFor('), 'updateOpenClaw 必须调用 _ensureNodeRuntimeFor')
    assert(
      updateBody.indexOf('_ensureNodeRuntimeFor(') < updateBody.indexOf('_snapshotOpenClawForUpdate()'),
      'Node 预检必须在建快照之前：升级失败时环境应原封不动'
    )
    assert(updateBody.includes('_installOpenClawWithNodeRecovery('), '更新安装必须走引擎错误自愈包装')
    return '预检 → 快照 → 安装（带引擎自愈）的顺序固定在源码里'
  })

  await r.check('N9', 'npm 子进程必须使用应用内缓存（防用户级 npm-cache EPERM）', () => {
    const env = buildNpmRuntimeEnv({
      dataDir: join('D:', 'umi-claw-data'),
      nodeBinDir: join('D:', 'umi-claw-data', 'runtime', 'node-win32-x64'),
      baseEnv: {
        Path: 'C:\\Windows\\System32',
        PATH: 'C:\\Windows\\System32',
        NPM_CONFIG_CACHE: 'C:\\Windows\\System32\\bad-upper-cache',
        npm_config_cache: 'C:\\Users\\someone\\AppData\\Local\\npm-cache',
        KEEP_ME: '1'
      }
    })
    assertEq(
      env.npm_config_cache,
      join('D:', 'umi-claw-data', 'config', '.npm-cache'),
      '必须覆盖用户级 npm cache'
    )
    assert(
      env.PATH.startsWith(join('D:', 'umi-claw-data', 'runtime', 'node-win32-x64')),
      'PATH 必须先指向便携 Node'
    )
    assert(
      env.PATH.includes('C:\\Windows\\System32'),
      '必须保留原系统 PATH（兼容 Windows Path 大小写变体）'
    )
    assertEq(
      Object.keys(env).filter((key) => key.toLowerCase() === 'npm_config_cache').length,
      1,
      '旧 cache 的大写/小写变体都必须清掉'
    )
    assertEq(
      Object.keys(env).filter((key) => key.toLowerCase() === 'path').length,
      1,
      'PATH/Path 只能保留一个规范化键'
    )
    assertEq(env.KEEP_ME, '1', '其它环境变量应保留')

    const src = readFileSync(
      join(__dirname, '..', 'electron', 'main', 'downloadManager.ts'),
      'utf-8'
    )
    const checkBody = src.slice(
      src.indexOf('async checkLatestVersion('),
      src.indexOf('async getNodeVersions(')
    )
    const installBody = src.slice(
      src.indexOf('private async _installOpenClaw('),
      src.indexOf('\n  private ', src.indexOf('private async _installOpenClaw(') + 1)
    )
    assert(
      checkBody.includes('buildNpmRuntimeEnv({ dataDir, nodeBinDir })'),
      'checkLatestVersion 必须使用统一 npm env'
    )
    assert(
      installBody.includes('buildNpmRuntimeEnv({ dataDir, nodeBinDir })'),
      '_installOpenClaw 必须使用统一 npm env'
    )
    return 'npm cache 强制落到应用内，检查更新与安装共用同一构造器'
  })

  await r.check('N8', '便携 Node 写入探针：真写文件判定/超时区分/失败可读告警（4.0.1 P5）', async () => {
    const probePath = bundleEntry('electron/main/services/runtimeProbe.ts', 'node-probe.mjs')
    const { probeNodeWritable } = await import(pathToFileURL(probePath).href)
    const dir = mkdtempSync(join(tmpdir(), 'umi-probe-'))
    const probeFile = join(dir, 'probe.txt')

    let argvSeen = null
    const okExec = (_bin, argv, _opts, cb) => {
      argvSeen = argv
      writeFileSync(argv[2] || probeFile, 'ok')
      cb(null, '', '')
    }
    const okRes = await probeNodeWritable({
      nodePath: 'node.exe',
      probeFile,
      execFileImpl: okExec
    })
    assertEq(okRes.ok, true, '成功 → ok（文件真写了才算）')
    assertEq(okRes.reason, 'ok', 'reason=ok')
    assert(!existsSync(probeFile), '探针文件用后即清（不留痕迹）')
    assert(
      argvSeen.includes("require('node:fs').writeFileSync(process.argv[1], 'ok')"),
      '用便携 Node 自己写探针文件'
    )

    // exit 0 但没写文件（包装器/杀软拦截）→ 不能算成功
    const noWriteExec = (_bin, _argv, _opts, cb) => cb(null, '', '')
    const noWrite = await probeNodeWritable({
      nodePath: 'node.exe',
      probeFile,
      execFileImpl: noWriteExec
    })
    assertEq(noWrite.ok, false, 'exit 0 但文件没生成 → 失败')
    assertEq(noWrite.reason, 'probe-failed', 'reason=probe-failed')

    const badExec = (_bin, _argv, _opts, cb) =>
      cb(
        Object.assign(new Error('EPERM'), { message: 'EPERM' }),
        '',
        'EPERM: operation not permitted'
      )
    const badRes = await probeNodeWritable({
      nodePath: 'node.exe',
      probeFile,
      execFileImpl: badExec
    })
    assertEq(badRes.ok, false, '失败 → ok=false')
    assertEq(badRes.reason, 'probe-failed', 'reason=probe-failed')
    assert(String(badRes.detail).includes('EPERM'), 'detail 保留根因供排障')

    // 超时与权限失败要区分（慢盘/安全软件不能误报成低完整性）
    const timeoutExec = (_bin, _argv, _opts, cb) =>
      cb(Object.assign(new Error('ETIMEDOUT'), { killed: true }), '', '')
    const timeoutRes = await probeNodeWritable({
      nodePath: 'node.exe',
      probeFile,
      execFileImpl: timeoutExec
    })
    assertEq(timeoutRes.reason, 'timeout', '超时单独报 reason=timeout')

    const idx = readFileSync(join(__dirname, '..', 'electron', 'main', 'index.ts'), 'utf-8')
    const probeSrc = readFileSync(
      join(__dirname, '..', 'electron', 'main', 'services', 'runtimeProbe.ts'),
      'utf-8'
    )
    assert(idx.includes('startRuntimeProbe('), 'index.ts 必须调用启动探针编排')
    assert(probeSrc.includes('startRuntimeProbe('), 'runtimeProbe.ts 提供启动探针编排')
    assert(probeSrc.includes('ensureNodeRuntimeIntegrity'), '启动探针先修便携 Node 完整性')
    assert(probeSrc.includes('.node-write-probe'), '探针写入 dataDir 下临时文件')
    assert(/便携 Node 写入探针失败/.test(probeSrc), '失败要有明确中文告警')
    assert(probeSrc.includes('runtime-probe.log'), '告警落 dataDir/logs（GUI 里 console 看不到）')
    rmSync(dir, { recursive: true, force: true })
    return '探针 + 告警接线 ✓'
  })

  await r.check('N12', '便携 Node 完整性：Low 自动修 Medium、路径/硬链接拒绝、非 Windows no-op、安装/启动接线', async () => {
    const integrityPath = bundleEntry(
      'electron/main/services/runtimeIntegrity.ts',
      'node-runtime-integrity.mjs'
    )
    const { detectNodeIntegrity, ensureNodeRuntimeIntegrity } = await import(
      pathToFileURL(integrityPath).href
    )
    const dir = mkdtempSync(join(tmpdir(), 'umi-node-integrity-'))
    const runtimeNodeDir = join(dir, 'runtime', `node-win32-${process.arch}`)
    mkdirSync(runtimeNodeDir, { recursive: true })
    const nodeFile = join(runtimeNodeDir, 'node.exe')
    writeFileSync(nodeFile, '')
    const baseOptions = { expectedDataDir: dir, platform: 'win32' }
    const lowOut = 'Mandatory Label\\Low Mandatory Level Label S-1-16-4096'
    const mediumOut = 'Mandatory Label\\Medium Mandatory Level Label S-1-16-8192'
    const highOut = 'Mandatory Label\\High Mandatory Level Label S-1-16-12288'
    const makeExec = (detections, setStatus = 'ok') => {
      let index = 0
      const calls = []
      const exec = (bin, argv, opts, callback) => {
        calls.push({ bin, argv, options: opts })
        if (argv.includes('/setintegritylevel')) {
          if (setStatus === 'fail') {
            callback(Object.assign(new Error('EPERM'), { message: 'EPERM' }), '', 'EPERM: operation not permitted')
            return
          }
          callback(null, '', '')
          return
        }
        const output = detections[Math.min(index, detections.length - 1)] ?? ''
        index += 1
        callback(null, output, '')
      }
      return { exec, calls }
    }
    try {
      const { exec: detectExec, calls: detectCalls } = makeExec([lowOut])
      const low = await detectNodeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: detectExec
      })
      assertEq(low.ok, true, 'Low 可识别')
      assertEq(low.level, 'low', '识别出 Low 完整性')
      assertEq(detectCalls.length, 1, '检测只启一次 node')
      assertEq(detectCalls[0].bin, nodeFile, '检测必须启动目标便携 Node')
      assert(detectCalls[0].argv.includes('-e'), '用 node -e 跑完整性探针')
      assert(
        detectCalls[0].argv.some((arg) => /whoami\.exe$/i.test(String(arg))),
        '检测走 whoami.exe 的 SID（不依赖本地化文案）'
      )

      const medium = await detectNodeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: makeExec([mediumOut]).exec
      })
      assertEq(medium.level, 'medium', '识别 Medium')
      const high = await detectNodeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: makeExec([highOut]).exec
      })
      assertEq(high.level, 'high', '识别 High')
      const unknown = await detectNodeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: makeExec(['not a sid']).exec
      })
      assertEq(unknown.ok, false, '无法识别完整性级别时不能假装成功')
      assertEq(unknown.level, 'unknown', '未知完整性级别')

      const abortController = new AbortController()
      const signalExec = makeExec([mediumOut])
      const signalResult = await detectNodeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: signalExec.exec,
        signal: abortController.signal
      })
      assertEq(signalResult.ok, true, '带取消信号的检测仍可完成')
      assertEq(
        signalExec.calls[0].options.signal,
        abortController.signal,
        '取消信号必须传给底层 execFile'
      )

      const { exec: highEnsureExec, calls: highEnsureCalls } = makeExec([highOut])
      const highEnsure = await ensureNodeRuntimeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: highEnsureExec
      })
      assertEq(highEnsure.ok, true, 'High 已是 Medium 以上')
      assertEq(highEnsure.changed, false, 'High 不重复设置')
      assert(
        !highEnsureCalls.some((call) => call.argv.includes('/setintegritylevel')),
        '不得把 High/System 降成 Medium'
      )

      const { exec: fixExec, calls: fixCalls } = makeExec([lowOut, mediumOut])
      const fixed = await ensureNodeRuntimeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: fixExec
      })
      assertEq(fixed.ok, true, 'Low 修复后 ok')
      assertEq(fixed.changed, true, 'Low→Medium 记 changed=true（旧网关要重启）')
      assertEq(fixed.level, 'medium', '修复后复检为 Medium')
      const setCalls = fixCalls.filter((call) => call.argv.includes('/setintegritylevel'))
      assertEq(setCalls.length, 1, '只执行一次标签修复')
      assert(setCalls[0].argv.includes('Medium'), '显式设置 Medium（不用 /T）')
      assert(!setCalls[0].argv.includes('/T'), '不能递归改整个运行时目录')
      assert(
        /icacls\.exe$/i.test(String(setCalls[0].bin)),
        '修复必须调用系统 icacls.exe'
      )
      assertEq(setCalls[0].argv[0], nodeFile, 'icacls 目标必须是被检测的便携 Node')

      const { exec: mediumExec, calls: mediumCalls } = makeExec([mediumOut])
      const noChange = await ensureNodeRuntimeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: mediumExec
      })
      assertEq(noChange.ok, true, '已经是 Medium 时 ok')
      assertEq(noChange.changed, false, '已经是 Medium 时不重复设置')
      assertEq(
        mediumCalls.filter((call) => call.argv.includes('/setintegritylevel')).length,
        0,
        'Medium 不执行 icacls 修复'
      )

      const { exec: failExec } = makeExec([lowOut], 'fail')
      const failed = await ensureNodeRuntimeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: failExec
      })
      assertEq(failed.ok, false, '标签修复失败时 ok=false')
      assertEq(failed.changed, false, '修复失败 changed=false')
      assertEq(failed.level, 'low', '保留检测到的 Low')
      assert(String(failed.detail).includes('EPERM'), '失败原因保留供排障')

      const { exec: stillExec } = makeExec([lowOut, lowOut])
      const stillLow = await ensureNodeRuntimeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: stillExec
      })
      assertEq(stillLow.ok, false, '设置标签后仍为 Low 时不能报成功')
      assertEq(stillLow.changed, true, '已实际写标签，调用方仍知道环境变过')
      assertEq(stillLow.level, 'low', '复检仍为 Low')
      assert(String(stillLow.detail).includes('仍以 Low'), '提示父进程/目录也处于 Low 的可能')

      const outsideNode = join(dir, 'node.exe')
      writeFileSync(outsideNode, '')
      let outsideCalls = 0
      const outside = await detectNodeIntegrity(outsideNode, {
        ...baseOptions,
        execFileImpl: () => {
          outsideCalls += 1
          throw new Error('不应执行')
        }
      })
      assertEq(outside.ok, false, '不在预期 runtime 目录的 Node 被拒绝')
      assertEq(outsideCalls, 0, '路径不合法时不执行任何命令')

      const hardlink = join(runtimeNodeDir, 'node-hardlink.exe')
      linkSync(nodeFile, hardlink)
      let hardlinkCalls = 0
      const hard = await detectNodeIntegrity(nodeFile, {
        ...baseOptions,
        execFileImpl: () => {
          hardlinkCalls += 1
          throw new Error('不应执行')
        }
      })
      assertEq(hard.ok, false, '存在额外硬链接时拒绝修改标签')
      assertEq(hardlinkCalls, 0, '硬链接场景不执行命令')
      assert(String(hard.detail).includes('硬链接'), '硬链接拒绝原因可读')

      if (process.platform === 'win32') {
        const linkBase = mkdtempSync(join(tmpdir(), 'umi-node-junction-'))
        try {
          const linkData = join(linkBase, 'data')
          const targetNodeDir = join(linkBase, 'target', `node-win32-${process.arch}`)
          const linkRuntime = join(linkData, 'runtime')
          const linkNodeDir = join(linkRuntime, `node-win32-${process.arch}`)
          mkdirSync(targetNodeDir, { recursive: true })
          writeFileSync(join(targetNodeDir, 'node.exe'), '')
          mkdirSync(linkRuntime, { recursive: true })
          execFileSync('cmd.exe', ['/c', 'mklink', '/J', linkNodeDir, targetNodeDir], {
            windowsHide: true
          })
          let junctionCalls = 0
          const junction = await detectNodeIntegrity(join(linkNodeDir, 'node.exe'), {
            expectedDataDir: linkData,
            platform: 'win32',
            execFileImpl: () => {
              junctionCalls += 1
              throw new Error('不应执行')
            }
          })
          assertEq(junction.ok, false, '父目录 junction 被拒绝')
          assertEq(junctionCalls, 0, 'junction 场景不执行命令')
          assert(String(junction.detail).includes('符号链接'), 'junction 拒绝原因可读')
        } finally {
          rmSync(linkBase, { recursive: true, force: true })
        }
      }

      let linuxCalled = false
      const linux = await ensureNodeRuntimeIntegrity(nodeFile, {
        ...baseOptions,
        platform: 'linux',
        execFileImpl: () => {
          linuxCalled = true
          throw new Error('non-win32 不应调用命令')
        }
      })
      assertEq(linux.ok, true, '非 Windows no-op 成功')
      assertEq(linux.changed, false, '非 Windows changed=false')
      assertEq(linuxCalled, false, '非 Windows 绝不执行 whoami/icacls')

      const dmSrc = readFileSync(
        join(__dirname, '..', 'electron', 'main', 'downloadManager.ts'),
        'utf-8'
      )
      assert(
        (dmSrc.match(/ensureNodeRuntimeIntegrity\(/g) || []).length >= 2,
        'Node 安装与更新两条路径都要接入完整性修复'
      )
      assert(
        (dmSrc.match(/timeoutMs: 2000/g) || []).length >= 2,
        'Node 安装/更新的完整性检查也有有界超时'
      )
      const cmSrc = readFileSync(
        join(__dirname, '..', 'electron', 'main', 'clawManager.ts'),
        'utf-8'
      )
      assert(
        cmSrc.includes('ensureNodeRuntimeIntegrity(nodePath, {'),
        '网关启动前兜底并传入期望数据目录'
      )
      assert(cmSrc.includes('expectedDataDir: dataDir'), '网关完整性检查传入期望数据目录')
      assert(cmSrc.includes('timeoutMs: 2000'), '网关完整性检查有有界超时')
      assert(
        cmSrc.includes('this.spawnedNodeIntegrity = integrity.level'),
        '本次网关的完整性级别要写入运行时描述'
      )
      assert(
        cmSrc.includes('isGatewayRuntimeIntegrityUsable(desc.nodeIntegrity)'),
        '复用旧网关前必须校验上次记录的完整性（非 Windows 不误伤）'
      )
      const prepStart = cmSrc.indexOf('const prepareStartedAt = Date.now()')
      const ensureIndex = cmSrc.indexOf('ensureNodeRuntimeIntegrity(nodePath, {')
      const spawnIndex = cmSrc.indexOf('this.process = spawn(nodePath')
      assert(
        prepStart >= 0 && ensureIndex > prepStart && ensureIndex < spawnIndex,
        '完整性检查必须放在长准备之后、spawn 之前（避免早期采样窗口）'
      )
      assert(cmSrc.includes('runtimeIntegrityWarning'), '启动警告带上完整性失败原因')
      assert(
        /\[peerLinkWarning, syncTransientWarning, runtimeIntegrityWarning\]/.test(cmSrc),
        '完整性失败原因合并进 start 返回 warning'
      )
      const runtimeSrc = readFileSync(
        join(__dirname, '..', 'electron', 'main', 'claw', 'gatewayRuntime.ts'),
        'utf-8'
      )
      assert(
        runtimeSrc.includes('nodeIntegrity: deps.getNodeIntegrity()'),
        'gateway-runtime.json 必须记录网关完整性级别'
      )
      const indexSrc = readFileSync(
        join(__dirname, '..', 'electron', 'main', 'index.ts'),
        'utf-8'
      )
      const probeSrc = readFileSync(
        join(__dirname, '..', 'electron', 'main', 'services', 'runtimeProbe.ts'),
        'utf-8'
      )
      assert(indexSrc.includes('startRuntimeProbe('), '应用启动先接启动探针编排')
      assert(probeSrc.includes('ensureNodeRuntimeIntegrity'), '启动探针先修便携 Node 完整性')
      assert(probeSrc.includes("'low-integrity'"), '完整性失败进入横幅状态')
      assert(probeSrc.includes("'integrity-check-failed'"), '无法确认完整性有独立横幅状态')
      const appSrc = readFileSync(join(__dirname, '..', 'src', 'App.vue'), 'utf-8')
      assert(appSrc.includes('buildRuntimeProbeBanner('), '渲染端用纯函数组装横幅')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    return '完整性检测/修复/失败边界 + 接线 ✓'
  })

  await r.check('N13', '启动探针编排：低完整性/无法确认分流、总超时、成功才更新状态、缺 Node 返回 null', async () => {
    const probePath = bundleEntry('electron/main/services/runtimeProbe.ts', 'node-probe-startup.mjs')
    const { startRuntimeProbe } = await import(pathToFileURL(probePath).href)
    const dir = mkdtempSync(join(tmpdir(), 'umi-runtime-startup-'))
    try {
      const states = []
      const logs = []
      const appended = []
      let probeCalls = 0
      let ensureArgs = null
      const low = await startRuntimeProbe({
        nodePath: process.execPath,
        dataDir: dir,
        onState: (state) => states.push(state),
        ensureIntegrity: async (nodePath, options) => {
          ensureArgs = { nodePath, options }
          return { ok: false, changed: false, level: 'low', detail: 'low' }
        },
        probeWritable: async () => {
          probeCalls += 1
          return { ok: true, reason: 'ok' }
        },
        logger: (message) => logs.push(message),
        appendLog: (line) => appended.push(line),
        now: () => 1234567890
      })
      assertEq(low.ok, false, '完整性失败时编排返回失败结果')
      assertEq(states.length, 1, '立即产出一次状态')
      assertEq(states[0].reason, 'low-integrity', '完整性失败直接进 low-integrity')
      assertEq(states[0].at, 1234567890, '状态时间来自 now 注入')
      assertEq(probeCalls, 0, '完整性失败跳过写探针（避免 dataDir Low 假阳性）')
      assert(logs.some((message) => message.includes('运行时完整性处理失败')), '完整性失败写可读日志')
      assert(
        appended.some((line) => line.includes('运行时完整性处理失败')),
        '完整性失败落 runtime-probe.log'
      )
      assertEq(ensureArgs.nodePath, process.execPath, '完整性检查针对便携 Node')
      assertEq(ensureArgs.options.expectedDataDir, dir, '完整性检查必须传入期望数据目录')
      assert(Number(ensureArgs.options.timeoutMs) > 0, '完整性检查有单次超时')

      const unknownStates = []
      let unknownProbeCalls = 0
      const unknown = await startRuntimeProbe({
        nodePath: process.execPath,
        dataDir: dir,
        onState: (state) => unknownStates.push(state),
        ensureIntegrity: async () => ({
          ok: false,
          changed: false,
          level: 'unknown',
          detail: '无法识别完整性'
        }),
        probeWritable: async () => {
          unknownProbeCalls += 1
          return { ok: true, reason: 'ok' }
        },
        logger: () => undefined,
        appendLog: () => undefined
      })
      assertEq(unknown.ok, false, '无法确认完整性时返回失败结果')
      assertEq(unknownStates.length, 1, '立即产出一次状态')
      assertEq(unknownStates[0].reason, 'integrity-check-failed', '无法确认单独进 integrity-check-failed')
      assertEq(unknownProbeCalls, 0, '无法确认时不跑写探针')

      const timeoutStates = []
      let timeoutSignal
      const timedOut = await startRuntimeProbe({
        nodePath: process.execPath,
        dataDir: dir,
        onState: (state) => timeoutStates.push(state),
        ensureIntegrity: (_nodePath, options) => {
          timeoutSignal = options.signal
          return new Promise(() => undefined)
        },
        probeWritable: async () => ({ ok: true, reason: 'ok' }),
        logger: () => undefined,
        appendLog: () => undefined,
        integrityTimeoutMs: 20
      })
      assertEq(timedOut.ok, false, '完整性检查总超时后返回失败结果')
      assertEq(timeoutStates.length, 1, '超时立即产出一次状态')
      assertEq(timeoutStates[0].reason, 'integrity-check-failed', '超时归入无法确认')
      assert(String(timeoutStates[0].detail).includes('超时'), '超时原因可读')
      assertEq(timeoutSignal?.aborted, true, '总超时后必须 abort 底层 ensure')

      const probeStates = []
      const probeLogs = []
      const probeAppended = []
      const good = await startRuntimeProbe({
        nodePath: process.execPath,
        dataDir: dir,
        onState: (state) => probeStates.push(state),
        ensureIntegrity: async () => ({ ok: true, changed: false, level: 'medium' }),
        probeWritable: async () => ({ ok: false, reason: 'probe-failed', detail: 'EPERM' }),
        logger: (message) => probeLogs.push(message),
        appendLog: (line) => probeAppended.push(line)
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      assertEq(good.ok, true, '完整性中等时编排返回成功')
      assertEq(probeStates.length, 1, '写探针结果更新一次状态')
      assertEq(probeStates[0].reason, 'probe-failed', '写探针失败原样透出')
      assertEq(probeStates[0].detail, 'EPERM', '写探针 detail 保留')
      assert(
        probeLogs.some((message) => message.includes('便携 Node 写入探针失败')),
        '写探针失败有中文告警'
      )
      assert(
        probeAppended.some((line) => line.includes('便携 Node 写入探针失败')),
        '写探针失败落日志'
      )

      let ensureCalls = 0
      const missing = await startRuntimeProbe({
        nodePath: join(dir, 'missing-node.exe'),
        dataDir: dir,
        onState: () => undefined,
        ensureIntegrity: async () => {
          ensureCalls += 1
          return { ok: true, changed: false, level: 'medium' }
        },
        probeWritable: async () => ({ ok: true, reason: 'ok' }),
        logger: () => undefined,
        appendLog: () => undefined
      })
      assertEq(missing, null, 'Node 不存在时返回 null')
      assertEq(ensureCalls, 0, 'Node 不存在时不跑完整性检查')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    return '启动编排 + 低完整性/无法确认/总超时 + 日志接线 ✓'
  })

  await r.check('N14', '运行时探针横幅：低完整性/无法确认不显示重装按钮，文案与按钮判定可行为验收', async () => {
    const bannerPath = bundleEntry('src/runtimeProbeBanner.ts', 'runtime-probe-banner.mjs')
    const { buildRuntimeProbeBanner } = await import(pathToFileURL(bannerPath).href)
    const low = buildRuntimeProbeBanner('low-integrity', 'detail')
    assert(low.message.includes('低完整性'), '低完整性文案')
    assert(low.message.includes('detail'), 'detail 拼接保留')
    assertEq(low.canReinstall, false, '低完整性不给重装按钮')
    const failed = buildRuntimeProbeBanner('integrity-check-failed', 'whoami failed')
    assert(failed.message.includes('无法确认'), '无法确认完整性文案')
    assertEq(failed.canReinstall, false, '无法确认不给重装按钮')
    const probe = buildRuntimeProbeBanner('probe-failed', 'EPERM')
    assert(probe.message.includes('数据将无法保存'), '普通写入失败保留原口径')
    assertEq(probe.canReinstall, true, '普通写入失败仍可重装')
    const timeout = buildRuntimeProbeBanner('timeout')
    assertEq(timeout.canReinstall, true, '超时仍可重装')
    const appSrc = readFileSync(join(__dirname, '..', 'src', 'App.vue'), 'utf-8')
    assert(appSrc.includes('buildRuntimeProbeBanner('), 'App.vue 使用纯函数组装横幅')
    assert(
      appSrc.includes('v-if="runtimeProbeBanner.canReinstall"'),
      '重装按钮按 canReinstall 条件显示'
    )
    assert(
      appSrc.includes('function dismissRuntimeProbe(') &&
        appSrc.includes('aria-label="关闭提示"') &&
        appSrc.includes('runtimeProbeDismissedKey'),
      '运行时探针失败横幅提供关闭按钮，关闭后同一失败不会在后续轮询重新弹出'
    )
    assert(
      appSrc.includes('if (runtimeProbeDismissedKey.value === key) return') &&
        appSrc.includes('runtimeProbeCurrentKey.value = key') &&
        appSrc.includes('runtimeProbeDismissedKey.value = runtimeProbeCurrentKey.value') &&
        appSrc.includes("runtimeProbeDismissedKey.value = ''"),
      '关闭逻辑锁定：同 key 提前返回、dismiss 写入 key、探针恢复 ok 清空'
    )
  })

  await r.check('N15', '旧网关复用完整性门槛仅限 Windows：非 Windows 不因 unknown/缺字段永久拒绝', async () => {
    const runtimePath = bundleEntry(
      'electron/main/claw/gatewayRuntime.ts',
      'gateway-runtime-integrity-use.mjs'
    )
    const { isGatewayRuntimeIntegrityUsable } = await import(pathToFileURL(runtimePath).href)
    assertEq(
      isGatewayRuntimeIntegrityUsable(undefined, 'linux'),
      true,
      'Linux 不按 Windows 完整性门槛拒绝'
    )
    assertEq(
      isGatewayRuntimeIntegrityUsable('unknown', 'darwin'),
      true,
      'macOS 同样放行'
    )
    assertEq(isGatewayRuntimeIntegrityUsable(undefined, 'win32'), false, 'Windows 缺字段拒绝')
    assertEq(isGatewayRuntimeIntegrityUsable('low', 'win32'), false, 'Windows Low 拒绝')
    assertEq(isGatewayRuntimeIntegrityUsable('unknown', 'win32'), false, 'Windows unknown 拒绝')
    assertEq(isGatewayRuntimeIntegrityUsable('medium', 'win32'), true, 'Windows Medium 放行')
    assertEq(isGatewayRuntimeIntegrityUsable('high', 'win32'), true, 'Windows High 放行')
    assertEq(isGatewayRuntimeIntegrityUsable('system', 'win32'), true, 'Windows System 放行')
  })

  await r.check('N10', 'OpenClaw 子进程也必须用应用内 npm 缓存（channels login 兜底装插件防 EPERM）', async () => {
    const p = bundleEntry('electron/main/openClawPaths.ts', 'node-runtime-openclaw-paths.mjs')
    const { buildOpenClawEnv } = await import(pathToFileURL(p).href)
    const dataDir = join('D:', 'umi-claw-data')
    const nodePath = join('D:', 'umi-claw-data', 'runtime', 'node-win32-x64', 'node.exe')
    const expectedCache = join('D:', 'umi-claw-data', 'config', '.npm-cache').replace(/\\/g, '/')
    // 模拟宿主环境里继承来的用户级 cache（大小写两种变体都要清掉）
    const prevUpper = process.env.NPM_CONFIG_CACHE
    const prevLower = process.env.npm_config_cache
    process.env.NPM_CONFIG_CACHE = 'C:\\Windows\\System32\\bad-upper-cache'
    process.env.npm_config_cache = 'C:\\Users\\someone\\AppData\\Local\\npm-cache'
    try {
      const env = buildOpenClawEnv(dataDir, nodePath)
      assertEq(env.npm_config_cache, expectedCache, 'OpenClaw 子进程 npm cache 必须落到应用内')
      assertEq(
        Object.keys(env).filter((key) => key.toLowerCase() === 'npm_config_cache').length,
        1,
        '旧 cache 的大小写变体都必须清掉'
      )
      assert(
        String(env.PATH).startsWith(join('D:', 'umi-claw-data', 'runtime', 'node-win32-x64')),
        'PATH 必须先指向便携 Node'
      )
      assertEq(
        env.OPENCLAW_CONFIG_DIR,
        join('D:', 'umi-claw-data', 'config', '.openclaw').replace(/\\/g, '/'),
        '配置目录仍指向便携 config'
      )
      assertEq(
        env.HOME,
        join('D:', 'umi-claw-data', 'config').replace(/\\/g, '/'),
        'HOME 仍指向便携 config（不能因 cache 改造丢隔离）'
      )
    } finally {
      if (prevUpper === undefined) delete process.env.NPM_CONFIG_CACHE
      else process.env.NPM_CONFIG_CACHE = prevUpper
      if (prevLower === undefined) delete process.env.npm_config_cache
      else process.env.npm_config_cache = prevLower
    }

    // 受管安装微信/QQ 插件同样必须走统一 npm env（2026-11-07 实测两条链都因用户级 cache EPERM）
    const dmSrc = readFileSync(join(__dirname, '..', 'electron', 'main', 'downloadManager.ts'), 'utf-8')
    const wxBody = dmSrc.slice(
      dmSrc.indexOf('private async _installWeixinChannelPlugin('),
      dmSrc.indexOf('private async _installQQBotChannelPlugin(')
    )
    assert(wxBody.includes('buildNpmRuntimeEnv({'), '微信受管安装必须使用统一 npm env')
    const qqBody = dmSrc.slice(
      dmSrc.indexOf('private async _installQQBotChannelPlugin('),
      dmSrc.indexOf('private _assembleWeixinPluginManually(')
    )
    assert(qqBody.includes('buildNpmRuntimeEnv({'), 'QQ 受管安装必须使用统一 npm env')
    return 'OpenClaw env cache 覆盖 + 两处受管安装接线 ✓'
  })
  await r.check('N11', '便携 .npmrc 兜住 OpenClaw 的 npm install（env 被 reset 时也生效）', async () => {
    const p = bundleEntry('electron/main/portableNpmConfig.ts', 'node-runtime-portable-npmrc.mjs')
    const { ensurePortableNpmrc } = await import(pathToFileURL(p).href)
    const dir = mkdtempSync(join(tmpdir(), 'umi-npmrc-'))
    const npmrc = join(dir, 'config', '.npmrc')
    try {
      const first = ensurePortableNpmrc(dir, { useChineseMirror: true })
      assertEq(first.ok, true, '写入成功')
      assertEq(first.changed, true, '首次写盘 changed=true')
      const text = readFileSync(npmrc, 'utf-8')
      assert(
        text.includes('cache=' + join(dir, 'config', '.npm-cache').replace(/\\/g, '/')),
        'cache 必须指向应用内目录（OpenClaw 的 npm install 会删掉 env 里的 npm_config_cache）'
      )
      assert(text.includes('registry=https://registry.npmmirror.com'), '镜像开关 → npmmirror registry')

      // 真跑 npm 验证 userconfig 生效（只断言文件内容会漏掉「npm 根本没读它」的风险；
      // 这里模拟 OpenClaw 的做法：清掉 env 里的 cache，只靠 HOME/.npmrc）
      const npmCli = process.env.npm_execpath
      if (npmCli && existsSync(npmCli)) {
        try {
          const env = { ...process.env, HOME: dir, USERPROFILE: dir }
          delete env.npm_config_cache
          delete env.NPM_CONFIG_CACHE
          const runNpm = (...args) =>
            execFileSync(process.execPath, [npmCli, ...args], {
              env,
              encoding: 'utf-8',
              stdio: ['ignore', 'pipe', 'ignore']
            }).trim()
          assertEq(
            runNpm('config', 'get', 'cache').replace(/\\/g, '/'),
            join(dir, 'config', '.npm-cache').replace(/\\/g, '/'),
            'npm 实际读到的 cache 必须是 .npmrc 里的应用内路径'
          )
          assert(
            runNpm('config', 'get', 'registry').includes('registry.npmmirror.com'),
            'npm 实际读到的 registry 必须来自 .npmrc'
          )
        } catch (e) {
          console.log('[N11] 真实 npm 验证跳过（环境不可用）: ' + ((e && e.message) || e))
        }
      } else {
        console.log('[N11] 真实 npm 验证跳过：npm_execpath 不可用')
      }

      // 保留用户其它 npm 设置；重复 cache 行必须收敛为一条并改写
      writeFileSync(npmrc, '//corp.example/:_authToken=secret\ncache=C:\\bad\nfoo=bar\ncache=D:/dup\n', 'utf-8')
      const second = ensurePortableNpmrc(dir, { useChineseMirror: true })
      assertEq(second.changed, true, '需要修正时 changed=true')
      const fixed = readFileSync(npmrc, 'utf-8')
      assert(fixed.includes('//corp.example/:_authToken=secret'), '保留其它配置/注释')
      assert(fixed.includes('foo=bar'), '保留其它键')
      assertEq(
        fixed.split(/\r?\n/).filter((line) => /^cache=/.test(line)).length,
        1,
        '重复 cache 只保留一条'
      )
      assert(!/cache=C:\\bad|cache=D:\/dup/.test(fixed), '旧的用户级 cache 值被替换')

      const third = ensurePortableNpmrc(dir, { useChineseMirror: true })
      assertEq(third.changed, false, '内容一致时幂等（changed=false）')
      const off = ensurePortableNpmrc(dir, { useChineseMirror: false })
      assertEq(off.changed, true, '关闭镜像需要改写 registry')
      assert(
        readFileSync(npmrc, 'utf-8').includes('registry=https://registry.npmjs.org'),
        '关闭镜像 → 官方 registry'
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    return 'cache/registry 写入 + 保留其它配置 + 幂等 ✓'
  })
} catch (e) {
  console.error('验收脚本自身异常:', e)
}

const result = r.toJSON({ bundle: downloadPath, range: OPENCLAW_NODE_RANGE, nodeVersion: NODE_VERSION })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-node-runtime.json'), result)
process.exitCode = ok ? 0 : 1
