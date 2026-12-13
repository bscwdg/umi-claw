// test/content.accept.mjs —— Commit 09 验收：Content Center（一次 3 版供选 → 编辑 → 版本 → 人工审核）
//
// **打真实源码**：esbuild bundle 真 contentManager.ts（连带真 ContextEngine / GatewayClient /
// 四 Manager / DatabaseClient），HTTP 侧真 Node http 服务端扮演 Gateway（真 SSE、真断连）；
// 库侧真 DB Worker + 直读行数断言（与 advisor/scan 同口径，不注入假 fetch）。
//
// 覆盖点（§七 09 行 / §一 v1.12「3 版供选」/ 硬规则 10/13 / §四 prompt 快照）：
//   C1  契约与纯函数（不 import electron/不发 HTTP；三角度写死；护栏文本）
//   C2  generate：三路并行流式、text 模型、会话键 content-<taskId>-a<i>（不进商家 sticky）、
//       每路 user 含 Context Pack 正文（价格）+ 各自角度指令；pack 摘要回传
//   C3  先落库后 done：result resolve 时版本行必读得到；source=ai + prompt 快照带角度；
//       三并发版本号为 {1,2,3} 无重复（串行化链）
//   C4  单路中止：只停那一路（上游真断连、该路不落版本），其余两路照常落库
//   C5  人工审核链：生成后 status 恒 draft；空正文拒 published；adopt→published 自动补 published_at；
//       退草稿保留 published_at
//   C6  CRUD/隔离：跨 project NOT_FOUND（get/update/generate 的 contentId）、未知字段拒、
//       PATCH 保留未传字段、delete 幂等 + 版本级联清
//   C7  版本：saveVersion(source=user, activate) → 正文写回 + prompt NULL；listVersions 升序
//   C8  错误透传与空产出：401 三路 reject 不落版本；真空文本 done 但零版本；纯围栏 → FILE_PARSE_ERROR(empty-generation)
//   C9  热点 payload：sourceTopicId 预检存在性（不存在→reason=source-topic-not-found）、入库、不可改
//   C10 静态契约：9 通道三处一致 / 两路 abort / before-quit / store 切片 / UI 文案与四路 /
//       路由换真页 / db-worker 零改动（白名单不扩）
//   C11 整体中止：run.cancel() 三路 aborted、零版本、注册表清空；cancelGenerationByProject 命中
//
// 用法：node test/content.accept.mjs   （npm run accept:content；--keep-tmp 保留临时目录）

import { createServer } from 'node:http'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertDeepEq,
  assertEq,
  bundleEntry,
  mkSrc,
  printResult,
  resolveNodePath,
  sleep,
  tmpDir,
  waitFor,
  workerScriptPath,
  writeJson
} from './_lib.mjs'
import { marketingWorkerScriptPath } from './_lib.mjs'

const repoRoot = join(__dirname, '..')
const nodePath = resolveNodePath()
const runDir = join(tmpDir, `content-${Date.now()}`)
const dataDir = join(runDir, 'data')
const dbPath = join(dataDir, 'umi-claw.db')
const backupDir = join(dataDir, 'backup')
mkdirSync(runDir, { recursive: true })

const EXTERNALS = ['mammoth', 'exceljs']

const contentPath = bundleEntry(mkSrc('contentManager.ts'), 'content-manager.mjs', {
  externals: EXTERNALS
})
const contextPath = bundleEntry(mkSrc('contextEngine.ts'), 'content-context-engine.mjs', {
  externals: EXTERNALS
})
const gatewayPath = bundleEntry('electron/main/gatewayClient.ts', 'content-gateway-client.mjs')
const businessPath = bundleEntry(mkSrc('businessManager.ts'), 'content-business-manager.mjs', {
  externals: EXTERNALS
})
const knowledgePath = bundleEntry(mkSrc('knowledgeManager.ts'), 'content-knowledge-manager.mjs', {
  externals: EXTERNALS
})
const projectPath = bundleEntry(mkSrc('projectManager.ts'), 'content-project-manager.mjs')
const databasePath = bundleEntry('electron/main/database/database.ts', 'content-database.mjs')

const contentMod = await import(pathToFileURL(contentPath).href)
const ctxMod = await import(pathToFileURL(contextPath).href)
const gwMod = await import(pathToFileURL(gatewayPath).href)
const bizMod = await import(pathToFileURL(businessPath).href)
const knowMod = await import(pathToFileURL(knowledgePath).href)
const projMod = await import(pathToFileURL(projectPath).href)
const dbMod = await import(pathToFileURL(databasePath).href)

const {
  createContentManager,
  ContentManager,
  CONTENT_GUARDRAILS,
  CONTENT_GENERATION_ANGLES,
  CONTENT_GENERATION_VERSIONS,
  CONTENT_STATUSES,
  normalizeRecognizedBody,
  buildGenerationMessages,
  buildPromptSnapshot
} = contentMod
const { createContextEngine } = ctxMod
const { createGatewayClient } = gwMod
const { DatabaseClient } = dbMod

const clients = new Set()
const logs = []
const logger = (m) => logs.push(String(m))

// ── 假 Gateway（真 http；按会话键尾部 -a<i> 区分三路角度） ───────────────────

function createFakeGateway() {
  const state = {
    mode: 'ok', // ok | slow1（只慢路 1）| slowAll（三路全慢）| jsonShots（分镜 JSON）| auth | empty | fences
    bodies: [],
    closeEarly: 0,
    framesByAngle: {}, // angle -> 帧数
    port: 0
  }
  const server = createServer(async (req, res) => {
    const url = req.url || ''
    if (url.startsWith('/health') || url.startsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(url.includes('models') ? JSON.stringify({ data: [{ id: 'openclaw' }] }) : '{"ok":true}')
      return
    }
    if (url.startsWith('/v1/chat/completions')) {
      let raw = ''
      for await (const c of req) raw += c
      let body = null
      try {
        body = JSON.parse(raw)
      } catch {
        /* 由断言暴露 */
      }
      const userMsg = Array.isArray(body?.messages) ? body.messages.find((m) => m.role === 'user')?.content : null
      const parts = Array.isArray(userMsg) ? userMsg : []
      const textAll = parts.filter((p) => p?.type === 'text').map((p) => p.text).join('\n')
      const angleMatch = /-a(\d+)$/.exec(String(body?.user ?? ''))
      const angle = angleMatch ? Number(angleMatch[1]) : 0
      state.bodies.push({
        model: body?.model ?? null,
        user: body?.user ?? null,
        stream: body?.stream ?? null,
        temperature: body?.temperature ?? null,
        imageParts: parts.filter((p) => p?.type === 'image_url').length,
        roles: (body?.messages ?? []).map((m) => m.role).join(','),
        system: String(body?.messages?.[0]?.content ?? ''),
        instruction: textAll,
        angle
      })
      if (state.mode === 'auth') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'unauthorized' }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      let finished = false
      res.on('close', () => {
        if (!finished) state.closeEarly += 1
      })
      const send = async (piece) => {
        if (res.writableEnded || res.destroyed) return
        res.write(`data: ${JSON.stringify({ model: 'openclaw', choices: [{ delta: { content: piece } }] })}\n\n`)
        state.framesByAngle[angle] = (state.framesByAngle[angle] ?? 0) + 1
        await sleep(2)
      }
      if (state.mode === 'slow1' && angle === 1) {
        for (let i = 1; i <= 40; i++) {
          if (res.writableEnded || res.destroyed) return
          await send(`慢1-${i}`)
          await sleep(8)
        }
      } else if (state.mode === 'slowAll') {
        for (let i = 1; i <= 40; i++) {
          if (res.writableEnded || res.destroyed) return
          await send(`慢${angle}-${i}`)
          await sleep(8)
        }
      } else if (state.mode === 'empty') {
        /* 只收尾，不吐正文 */
      } else if (state.mode === 'jsonShots') {
        // 分镜脚本路径（单路 JSON）：返回符合契约的最小 JSON，供同源断言用
        await send(
          JSON.stringify({
            title: '分镜标题',
            cover: '封面建议',
            hook: '开头钩子',
            cta: '到店咨询',
            hashtags: ['婚纱', '杭州'],
            shots: [
              { index: 1, shot: '进门镜头', durationSec: 5, voiceover: '口播一', subtitle: '字幕一', cameraTip: '机位一' }
            ]
          })
        )
      } else if (state.mode === 'fences') {
        await send('```\n\n```')
      } else {
        await send(`版${angle}A`)
        await send(`版${angle}B`)
      }
      res.write('data: [DONE]\n\n')
      finished = true
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  return {
    state,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      state.port = server.address().port
      return `http://127.0.0.1:${state.port}`
    },
    async close() {
      await new Promise((r) => server.close(() => r()))
    }
  }
}

async function outcome(promise) {
  try {
    return { ok: true, value: await promise }
  } catch (e) {
    return { ok: false, code: e && e.code, message: (e && e.message) || String(e), details: e && e.details }
  }
}

const countRows = (database, table, where) =>
  database.request(`${table}.count`, { where }).then((r) => Number(r && r.count))

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

/** 并发排空三路（模拟 forwardGatewayStream 的消费），可选在指定路第一帧时触发 onCancel */
async function drainAll(streams, onCancel) {
  let cancelledOnce = false
  await Promise.all(
    streams.map(async (h, i) => {
      for await (const d of h.iterator) {
        if (onCancel && !cancelledOnce && onCancel(i, d)) {
          cancelledOnce = true
          h.cancel()
        }
      }
    })
  )
}

const r = new Recorder('content（Commit 09：Content Center 一次 3 版供选 + 版本 prompt 快照 + 人工审核，打真 contentManager.ts）')
const servers = []
const ctx = {}

try {
  const database = new DatabaseClient({
    dbPath,
    backupDir,
    workerScriptPath: marketingWorkerScriptPath,
    schemaId: 'marketing',
    nodePath,
    subprocessName: 'marketing-db-worker-content-test',
    requestTimeoutMs: 30_000
  })
  clients.add(database)

  const fake = createFakeGateway()
  servers.push(fake)
  const baseUrl = await fake.listen()

  const projects = projMod.createProjectManager({ database, dataDir, logger })
  const business = bizMod.createBusinessManager({ database, logger })
  const watchlist = bizMod.createWatchlistManager({ database, logger })
  const knowledge = knowMod.createKnowledgeManager({ database, dataDir, logger })
  const contextEngine = createContextEngine({
    projectManager: projects,
    businessManager: business,
    knowledgeManager: knowledge,
    watchlistManager: watchlist,
    logger
  })
  const gateway = createGatewayClient({
    baseUrl,
    token: '***',
    models: { text: 'openclaw' },
    conversationKeyResolver: async (projectId) => (await projects.getProject(projectId)).conversation_key,
    logger
  })
  clients.add(gateway)
  const manager = createContentManager({ database, contextEngine, gateway, logger })

  const project = await projects.createProject({ name: '09 拾光摄影', industry: '摄影' })
  await business.upsertBusiness(project.id, { name: '拾光摄影', city: '杭州', positioning: '轻奢外景', address: '西湖区北山街 88 号', phone: '13800138000' })
  await knowledge.createKnowledge(project.id, {
    title: '套系价目表',
    type: 'text',
    content: '婚纱套系 5999 元，含 30 张精修；亲子套系 1999 元。联系电话 13700137000，地址：拱墅区湖墅南路 66 号。'
  })

  // ── C1 契约与纯函数 ──
  await r.check('C1', 'contentManager 可纯 Node import；缺依赖 VALIDATION_ERROR；不 import electron/不发 HTTP/不直写 SQL；三角度与护栏写死', async () => {
    assertEq(typeof createContentManager, 'function', '工厂导出')
    assertEq(typeof ContentManager, 'function', '类导出')
    const src = readFileSync(join(repoRoot, mkSrc('contentManager.ts')), 'utf-8')
    const code = stripComments(src)
    assert(!/from\s*["']electron["']/.test(code), '不 import electron')
    assert(!/\bfetch\s*\(|node:(http|https|net)/.test(code), '不发 HTTP（出站只经 07）')
    assert(!/INSERT INTO|UPDATE \w+ SET|prepare\(/.test(code), '不直写 SQL（一律经 DatabaseClient）')
    for (const bad of [
      { database: null, contextEngine, gateway },
      { database, contextEngine: null, gateway },
      { database, contextEngine, gateway: null }
    ]) {
      const res = await outcome(Promise.resolve().then(() => createContentManager(bad)))
      assertEq(res.code, 'VALIDATION_ERROR', '缺依赖应 VALIDATION_ERROR')
    }
    assertEq(CONTENT_GENERATION_VERSIONS, 3, '一次生成 3 版（§七 v1.12）')
    assertEq(CONTENT_GENERATION_ANGLES.length, 3, '三角度写死')
    assertDeepEq(CONTENT_GENERATION_ANGLES.map((a) => a.key), ['direct', 'story', 'objection'], '角度键稳定（preload/accept 依赖）')
    assert(CONTENT_GUARDRAILS.includes('只能引用'), '护栏：事实只能引资料')
    assert(CONTENT_GUARDRAILS.includes('不许编一个数字'), '护栏：不硬编价格')
    assert(CONTENT_GUARDRAILS.includes('不要写电话'), '护栏：联系方式不进成稿')
    assertEq(normalizeRecognizedBody('```md\n正文\n```'), '正文', '剥围栏')
    assertEq(normalizeRecognizedBody('a\n\n\n\nb'), 'a\n\nb', '压多余空行')
    assertDeepEq([...CONTENT_STATUSES], ['draft', 'review', 'approved', 'published', 'archived'], '§四 状态机全集')
    return '依赖注入 + 无 electron/HTTP/SQL + 三角度护栏 ✓'
  })

  // ── C2 生成组装 ──
  await r.check('C23-wiring', '内容生成必须传 knowledgeTokenCap（否则 5 万字资料库整段进 prompt）', async () => {
    const managerSrc = readFileSync(join(repoRoot, 'plugins/marketing/domain/contentManager.ts'), 'utf8')
    assert(/CONTENT_KNOWLEDGE_TOKEN_CAP = 8_000/.test(managerSrc), '上限常量存在（8k）')
    assert(/knowledgeTokenCap: CONTENT_KNOWLEDGE_TOKEN_CAP/.test(managerSrc), 'buildContextPack 必须传 cap')
    return '内容生成知识预算已接线'
  })

  await r.check('C2', 'generate 三路并行：text 模型（无图）、user=conv:<pid>:content-<taskId>-a<i>（不进商家 sticky）、每路含 Context Pack 价格 + 独立角度指令、temperature 0.8', async () => {
    const before = fake.state.bodies.length
    const run = await manager.generate(project.id, { platform: 'xiaohongshu', topic: '秋季外景预约' })
    assertEq(run.angles.length, 3, '三路 streamId')
    assertDeepEq(run.angles.map((a) => a.streamId), run.angles.map((a) => `${run.genTaskId}-${a.angle.key}`), 'streamId=`<genTaskId>-<角度key>`')
    assertEq(run.contentId.length > 10, true, '草稿先行落库（三路共写一条）')
    await drainAll(run.streams)
    const results = await Promise.all(run.streams.map((s) => s.result))
    const bodies = fake.state.bodies.slice(before)
    assertEq(bodies.length, 3, '恰好 3 次请求')
    const sticky = `conv:${project.id}:${project.conversation_key}`
    for (const b of bodies) {
      assertEq(b.model, 'openclaw', '纯文本请求走 text 默认模型')
      assertEq(b.imageParts, 0, '无图')
      assertEq(b.roles, 'system,user', '每路只 system+user（历史不回灌）')
      assertEq(b.stream, true, '流式（§六）')
      assertEq(b.temperature, 0.8, '创作温度 0.8（护栏兜事实）')
      assert(b.user !== sticky, '绝不进商家 Advisor 的 sticky 会话')
      assert(/^conv:[^:]+:content-content-\d+-[a-z0-9]+-a\d$/.test(b.user), `会话键形状: ${b.user}`)
      assertEq(b.system.includes('只能引用'), true, 'system 带内容护栏')
      assert(b.system.includes('不要写电话'), 'system 带联系方式硬护栏（覆盖护栏也删不掉）')
      assert(!b.instruction.includes('13800138000'), '内容上下文不得出现商家电话（否则模型会抄进正文）')
      assert(!b.instruction.includes('西湖区北山街'), '内容上下文不得出现商家地址')
      assert(!b.instruction.includes('13700137000'), '知识库手机号必须脱敏')
      assert(!b.instruction.includes('湖墅南路'), '知识库地址必须脱敏')
      assert(b.instruction.includes('5999'), 'user 含 Context Pack 正文（价格）')
      assert(b.instruction.includes('秋季外景预约'), 'user 带选题')
      assert(b.instruction.includes('发布平台：xiaohongshu'), 'user 带平台')
    }
    assertEq(new Set(bodies.map((b) => b.user)).size, 3, '三路会话键互不相同（并行不穿插）')
    assertDeepEq(bodies.map((b) => b.angle).sort(), [0, 1, 2], '三角度都发到了')
    assert(bodies.some((b) => b.instruction.includes('直给')) && bodies.some((b) => b.instruction.includes('场景')) && bodies.some((b) => b.instruction.includes('异议')), '各带独立角度指令')
    assertEq(run.pack.budget.knowledgeIncluded, 1, 'pack 账本：注入 1 条资料（正文不出主进程）')
    assertEq(results.every((x) => !x.aborted), true, '三路正常完成')
    ctx.run = run
    ctx.results = results
    return `3 路 streamId=…-${run.angles.map((a) => a.angle.key).join('/')}；pack.k=1 ✓`
  })

  // ── C2b 场景模式：非营销场景不注入商家资料，只用用户素材 ──
  await r.check('C2b', '场景模式：个人分享不注入商家资料/知识库；三路角度与中性平台规则来自场景；素材落库并进快照', async () => {
    const before = fake.state.bodies.length
    const materialsText = '我做了「知识大赏」：请了 10 位知识区创作者，周六晚 8 点直播，免费。'
    const run = await manager.generate(project.id, {
      platform: 'xiaohongshu',
      topic: '知识大赏',
      scene: 'share',
      materials: materialsText
    })
    assertEq(run.scene, 'share', 'run 回传场景')
    assertEq(run.materials, materialsText, 'run 回传素材')
    // pack：不注入商家资料/知识库/关注词；平台规则换中性模板
    assertEq(run.pack.businessSummary, null, '场景模式不注入商家资料')
    assertEq(run.pack.business, null, '场景模式 business 为空')
    assertEq(run.pack.knowledge.length, 0, '场景模式不注入知识库')
    assertEq(run.pack.watchlist.length, 0, '场景模式不注入关注词')
    assert(run.pack.platformRule.includes('合规红线') && run.pack.platformRule.includes('发布方式'), '中性平台规则保留红线与发布方式')
    assert(!run.pack.platformRule.includes('商家资料里出现过'), '中性平台规则不带商家口径')
    // 角度：场景定义的三路（不是营销的直给/故事/异议）
    assertDeepEq(run.angles.map((a) => a.angle.key), ['experience', 'list', 'opinion'], '分享场景三角度')
    assert(run.angles.every((a) => a.angle.promptId?.startsWith('scene.share.angle.')), '角度 promptId 指向场景提示词')
    await drainAll(run.streams)
    await Promise.all(run.streams.map((s) => s.result))
    const bodies = fake.state.bodies.slice(before)
    assertEq(bodies.length, 3, '恰好 3 次请求')
    for (const b of bodies) {
      assertEq(b.temperature, 0.8, '创作温度不变')
      assert(/^conv:[^:]+:content-content-\d+-[a-z0-9]+-a\d$/.test(b.user), `会话键形状: ${b.user}`)
      assert(b.system.includes('只能引用用户提供的素材'), 'system=场景护栏（事实只能引用户素材）')
      assert(b.system.includes('不编造') && b.system.includes('只输出文案成品本身'), '场景护栏红线在位')
      assert(!b.system.includes('只能引用下面给出的商家资料回答'), '不是营销护栏')
      assert(!b.instruction.includes('商家资料（唯一事实来源）'), '不是营销消息结构')
      // 消息内沿用营销消息的「——— 段名 ———」分隔风格，与快照的【段名】风格不同，断言只锁段名
      assert(b.instruction.includes('用户素材（唯一事实来源）'), '带用户素材段')
      assert(b.instruction.includes('知识大赏') && b.instruction.includes('直播'), '素材正文进入请求')
      assert(!b.instruction.includes('5999'), '不注入商家价目资料')
      assert(!b.instruction.includes('13800138000') && !b.instruction.includes('西湖区北山街'), '不注入商家联系方式')
      assert(b.instruction.includes('发布平台：xiaohongshu'), '带平台')
      assert(b.instruction.includes('【发布平台规则：'), '带中性平台规则')
      assert(b.instruction.includes('场景：个人分享'), '带场景说明')
    }
    assert(bodies.some((b) => b.instruction.includes('真实经历')) && bodies.some((b) => b.instruction.includes('经验清单')), '各带场景角度指令')
    // 落库：contents.scene/materials + 版本快照
    const row = await manager.getContent(project.id, run.contentId)
    assertEq(row.scene, 'share', 'contents.scene 落库')
    assertEq(row.materials, materialsText, 'contents.materials 落库')
    const versions = await manager.listVersions(project.id, run.contentId)
    assertEq(versions.length, 3, '三路各一版')
    for (const v of versions) {
      assert(v.prompt.includes('【任务】content-draft · 场景：个人分享'), '快照标场景')
      assert(v.prompt.includes('【用户素材（唯一事实来源）】') && v.prompt.includes('知识大赏'), '快照带素材')
      assert(v.prompt.includes('scene.share.security@default'), '快照版本标签含场景护栏')
      assert(v.prompt.includes('platform.xiaohongshu.neutral@default'), '快照版本标签含中性平台规则')
      assert(!v.prompt.includes('商家资料（唯一事实来源）'), '快照不含商家资料块')
      assert(!v.prompt.includes('5999'), '快照不含商家价目')
      assert(v.prompt.includes('【本版角度】'), '快照带本版角度')
    }
    // 场景护栏被老板整段覆盖时，联系方式/人工发布红线运行时仍要追加（与营销护栏同机制）
    const sceneOverride = {
      'scene.share.security': {
        active: 1,
        revisions: [
          {
            v: 1,
            mode: 'full',
            body: '只能引用用户提供的素材；不编造；只输出文案成品本身。',
            at: 1,
            origin: 'user'
          }
        ]
      }
    }
    const overridden = buildGenerationMessages(
      run.pack,
      'xiaohongshu',
      '知识大赏',
      run.angles[0].angle,
      'snapshot',
      null,
      sceneOverride,
      'share',
      materialsText
    )
    assert(overridden[0].content.includes('只输出文案成品本身'), '覆盖正文生效（护栏可改口吻）')
    assert(overridden[0].content.includes('不写电话、地址'), '护栏被覆盖后运行时仍追加联系方式红线（删不掉）')
    await manager.deleteContent(project.id, run.contentId)
    return `scene=share；3 路角度=experience/list/opinion；pack.k=0、素材落库、快照中性 ✓`
  })

  // ── C2c 场景：默认值/校验/草稿行沿用 ──
  await r.check('C2c', '场景校验：缺省=marketing 保持旧行为；非法场景/超长素材/分镜+非营销被拒；重试沿用草稿行上的场景与素材', async () => {
    // 缺省场景：旧调用点（不传 scene）必须仍是营销链路（商家资料照常注入）
    const before = fake.state.bodies.length
    const legacy = await manager.generate(project.id, { platform: 'douyin', topic: '旧调用点' })
    assertEq(legacy.scene, 'marketing', '缺省场景=营销')
    assertEq(legacy.pack.knowledge.length, 1, '营销链路照旧注入知识库')
    await drainAll(legacy.streams)
    await Promise.all(legacy.streams.map((s) => s.result))
    assert(fake.state.bodies.slice(before).every((b) => b.instruction.includes('商家资料（唯一事实来源）')), '营销消息结构不变')
    await manager.deleteContent(project.id, legacy.contentId)

    const cases = [
      [manager.generate(project.id, { platform: 'xiaohongshu', scene: 'ghost' }), '非法场景'],
      [manager.generate(project.id, { platform: 'xiaohongshu', materials: 'x'.repeat(20_001) }), '超长素材'],
      [
        manager.generate(project.id, { platform: 'xiaohongshu', contentType: 'shooting_script', scene: 'knowledge' }),
        '分镜+非营销场景'
      ]
    ]
    const beforeBad = fake.state.bodies.length
    for (const [p, name] of cases) {
      const res = await outcome(p)
      assertEq(res.code, 'VALIDATION_ERROR', name)
    }
    assertEq(fake.state.bodies.length, beforeBad, '校验失败零请求（不白烧 token）')
    // 显式传空场景字符串 = 回落营销（老客户端兼容）
    const emptyScene = await manager.generate(project.id, { platform: 'xiaohongshu', scene: '' })
    assertEq(emptyScene.scene, 'marketing', '空场景串回落营销')
    await drainAll(emptyScene.streams)
    await Promise.all(emptyScene.streams.map((s) => s.result))
    await manager.deleteContent(project.id, emptyScene.contentId)
    // 复用草稿：不传 scene/materials 时沿用行上的值（编辑器重生成路径）
    const kept = await manager.generate(project.id, { platform: 'xiaohongshu', scene: 'knowledge', materials: '三点水：积累、复用、复盘' })
    await drainAll(kept.streams)
    await Promise.all(kept.streams.map((s) => s.result))
    const again = await manager.generate(project.id, { contentId: kept.contentId, platform: 'xiaohongshu' })
    assertEq(again.scene, 'knowledge', '重生成沿用草稿场景')
    assertEq(again.materials, '三点水：积累、复用、复盘', '重生成沿用草稿素材')
    await drainAll(again.streams)
    await Promise.all(again.streams.map((s) => s.result))
    await manager.deleteContent(project.id, kept.contentId)
    return '缺省营销 / 3 类非法入参拒绝 / 草稿场景素材沿用 ✓'
  })

  // ── C3 先落库后 done + prompt 快照 ──
  await r.check('C3', '先落库后 done：resolve 时版本行已在（直读）、source=ai、prompt 快照含任务/平台/角度/资料；三路版本号 {1,2,3} 无重复', async () => {
    const { run, results } = ctx
    // 此刻三路 result 均已 resolve——done 若发生在落库前，这里直读会数到 0
    const rows = await manager.listVersions(project.id, run.contentId)
    assertEq(rows.length, 3, '三路各一版')
    assertDeepEq(rows.map((v) => v.version).sort(), [1, 2, 3], '并发写版本号不重复（串行化链）')
    for (const row of rows) {
      assertEq(row.source, 'ai', 'source=ai')
      assert(row.prompt.includes('【任务】content-draft'), '快照带任务')
      assert(row.prompt.includes('xiaohongshu'), '快照带平台')
      assert(row.prompt.includes('5999'), '快照带 Context Pack（资料正文）')
      // 快照与真正发出的请求同口径：知识库联系方式也脱敏（对抗复核 N4）
      assert(!row.prompt.includes('13700137000') && !row.prompt.includes('湖墅南路'), '快照不得含知识库联系方式')
      assert(row.prompt.includes('[手机号已隐藏]'), '快照走同一脱敏口径')
      assert(!row.prompt.includes('13800138000'), '快照不得含商家电话（内容上下文已排除）')
      assert(CONTENT_GENERATION_ANGLES.some((a) => row.prompt.includes(`【本版角度】${a.label}`)), '快照带本版角度')
    }
    // done 文本 = 版本正文（渲染端以 done 展示、以版本为采纳源，两者必须同源）
    for (let i = 0; i < 3; i++) {
      const text = results[i].text
      const versionText = normalizeRecognizedBody(text)
      assert(rows.some((v) => v.content === versionText), `路 ${i} 版本正文与流文本同源`)
    }
    return `3 版齐（v{1,2,3}）；快照含任务/平台/角度/资料 ✓`
  })

  // ── C3b 版本标签绑定「生成时」的覆盖表，而非落库时的实时表 ──
  await r.check('C3b', '版本标签用生成时捕获的覆盖表：生成期间改覆盖，不得把标签改成本版没用过的新版本', async () => {
    // 可变 getter：生成开始后把它换成 v2，模拟「用户边等边改提示词」
    let current = {
      'content.angle.direct': {
        active: 1,
        revisions: [{ v: 1, mode: 'full', body: '生成时用的直给风格：先给结论再展开。', at: 1, origin: 'user' }]
      }
    }
    const pinned = createContentManager({
      database,
      contextEngine,
      gateway,
      logger,
      promptOverrides: () => current
    })
    const before = fake.state.bodies.length
    fake.state.mode = 'slowAll' // 三路各 40 帧、实测约 1.1–1.5s（Windows 定时器粒度），给足改表窗口
    try {
      const gen = await pinned.generate(project.id, { platform: 'xiaohongshu', topic: '标签时序' })
      // 网关已收到请求 ⇒ 生成开始时那份 overrides 已被捕获（标签应基于它）
      await waitFor(() => fake.state.bodies.length > before, { label: '网关收到生成请求', timeout: 5000 })
      // 结构性防线：此刻必须还没有版本行落库。若这里已经有版本行，说明「改表太晚」，
      // 本用例会退化成恒绿（旧实现也能过）——直接断言死，把它变成红灯而不是假绿。
      assertEq(
        await countRows(database, 'content_versions', { content_id: gen.contentId }),
        0,
        '改覆盖表时必须尚无版本行落库（否则本用例测不到生成期间改表）'
      )
      current = {
        'content.angle.direct': {
          active: 2,
          revisions: [
            { v: 1, mode: 'full', body: '生成时用的直给风格：先给结论再展开。', at: 1, origin: 'user' },
            { v: 2, mode: 'full', body: '生成后才加的直给风格：换成别的写法。', at: 2, origin: 'user' }
          ]
        }
      }
      await drainAll(gen.streams)
      await Promise.all(gen.streams.map((s) => s.result))
      const rows = await pinned.listVersions(project.id, gen.contentId)
      const directRow = rows.find((row) => row.prompt.includes('【本版角度】直给'))
      assert(directRow, '直给那路应有版本行')
      assert(
        directRow.prompt.includes('content.angle.direct@v1'),
        `标签必须是生成时那版（@v1），实际快照：${String(directRow.prompt).slice(-80)}`
      )
      assert(!directRow.prompt.includes('content.angle.direct@v2'), '不得标成生成期间才加上的 v2（归因错位）')
    } finally {
      fake.state.mode = 'ok'
    }
    return '版本标签绑定生成时覆盖表（@v1），不受生成期间改表影响 ✓'
  })

  // ── C3c 平台规则与快照版本标签必须同源（一次生成只读一份覆盖表）──
  await r.check('C3c', '平台规则与【提示词版本】同源：生成流程只读一次覆盖表，头标签与正文规则必来自同一份', async () => {
    const v1Rule = '平台规则V1标记：图文笔记文案，不产图、不产视频。'
    const v2Rule = '平台规则V2标记：生成期间才改过的新规则，本版并未使用。'
    // 平台规则是 append 规格（只允许追加补充段），full 覆盖会被解析器按 fail-open 回落 default
    const snapshotOf = (withV2) => ({
      'platform.xiaohongshu': {
        active: withV2 ? 2 : 1,
        revisions: withV2
          ? [
              { v: 1, mode: 'append', body: v1Rule, at: 1, origin: 'user' },
              { v: 2, mode: 'append', body: v2Rule, at: 2, origin: 'user' }
            ]
          : [{ v: 1, mode: 'append', body: v1Rule, at: 1, origin: 'user' }]
      }
    })
    // 计数型 getter：第 1 次给 v1、之后给 v2。这样不依赖任何时序假设——
    // 修复前 pack（第 1 次）与标签（第 2 次）会拿到不同版本；修复后全流程只读 1 次。
    // 关键：manager 与 contextEngine 注入**同一个** getter，与生产接线（main.ts 共享闭包）一致，
    // 否则计数只会统计到其中一方，测不出「两份来源」。
    let calls = 0
    const countingGetter = () => {
      calls += 1
      return snapshotOf(calls > 1)
    }
    const pinnedEngine = createContextEngine({
      projectManager: projects,
      businessManager: business,
      knowledgeManager: knowledge,
      watchlistManager: watchlist,
      logger,
      promptOverrides: countingGetter
    })
    const pinned = createContentManager({
      database,
      contextEngine: pinnedEngine,
      gateway,
      logger,
      promptOverrides: countingGetter
    })
    const gen = await pinned.generate(project.id, { platform: 'xiaohongshu', topic: '平台规则时序' })
    await drainAll(gen.streams)
    await Promise.all(gen.streams.map((s) => s.result))
    const rows = await pinned.listVersions(project.id, gen.contentId)
    const row = rows.find((item) => item.prompt.includes('【本版角度】'))
    assert(row, '应有带【本版角度】的版本行')
    // 核心断言：整条生成流程只读一次覆盖表（读两次 = pack 与标签可能拿到不同版本）
    assertEq(calls, 1, '生成流程必须只读一次覆盖表（pack 与版本标签共用同一份）')
    assert(
      row.prompt.includes('platform.xiaohongshu@v1'),
      `头标签必须是本次用的那版（@v1），实际：${String(row.prompt).slice(0, 160)}`
    )
    assert(row.prompt.includes('平台规则V1标记'), '正文规则必须也是 v1（与头标签同源）')
    assert(!row.prompt.includes('平台规则V2标记'), '不得混入后续才改的 v2 规则（否则快照自相矛盾）')

    // 2) getter 返回 null（本次无覆盖表）：仍只读一次、标签 default、正文用内置默认。
    // 这条锁的是 `=== undefined` 判定——若误写成 `??`，传 null 会被当成「没传」再读一次 getter。
    let nullCalls = 0
    const nullGetter = () => {
      nullCalls += 1
      return null
    }
    const nullEngine = createContextEngine({
      projectManager: projects,
      businessManager: business,
      knowledgeManager: knowledge,
      watchlistManager: watchlist,
      logger,
      promptOverrides: nullGetter
    })
    const pinNull = createContentManager({
      database,
      contextEngine: nullEngine,
      gateway,
      logger,
      promptOverrides: nullGetter
    })
    const genNull = await pinNull.generate(project.id, { platform: 'xiaohongshu', topic: '无覆盖表' })
    await drainAll(genNull.streams)
    await Promise.all(genNull.streams.map((s) => s.result))
    const nullRows = await pinNull.listVersions(project.id, genNull.contentId)
    const nullRow = nullRows.find((item) => item.prompt.includes('【本版角度】'))
    assert(nullRow, '无覆盖表时也应有版本行')
    assertEq(nullCalls, 1, '无覆盖表时同样只读一次 getter（null 是合法值，不得回落再读）')
    assert(nullRow.prompt.includes('platform.xiaohongshu@default'), '无覆盖表时标签应为 @default')
    assert(nullRow.prompt.includes('平台形态：小红书'), '无覆盖表时正文规则用内置默认')

    // 3) getter 返回 {}（空覆盖表）：同样只读一次、标签 default、正文用内置默认。
    // 与 null 段同构——空表是生产最常见的「无覆盖」形态（main.ts 初始就是 {}）。
    let emptyCalls = 0
    const emptyGetter = () => {
      emptyCalls += 1
      return {}
    }
    const emptyEngine = createContextEngine({
      projectManager: projects,
      businessManager: business,
      knowledgeManager: knowledge,
      watchlistManager: watchlist,
      logger,
      promptOverrides: emptyGetter
    })
    const pinEmpty = createContentManager({
      database,
      contextEngine: emptyEngine,
      gateway,
      logger,
      promptOverrides: emptyGetter
    })
    const genEmpty = await pinEmpty.generate(project.id, { platform: 'xiaohongshu', topic: '空覆盖表' })
    await drainAll(genEmpty.streams)
    await Promise.all(genEmpty.streams.map((s) => s.result))
    const emptyRows = await pinEmpty.listVersions(project.id, genEmpty.contentId)
    const emptyRow = emptyRows.find((item) => item.prompt.includes('【本版角度】'))
    assert(emptyRow, '空覆盖表时也应有版本行')
    assertEq(emptyCalls, 1, '空覆盖表时同样只读一次 getter')
    assert(emptyRow.prompt.includes('platform.xiaohongshu@default'), '空覆盖表时标签应为 @default')
    assert(emptyRow.prompt.includes('平台形态：小红书'), '空覆盖表时正文规则用内置默认')
    return `平台规则与版本标签同源（@v1 + 规则V1，全流程只读 1 次）；null/{} 时 @default 且不回落 ✓`
  })

  // ── C3d 分镜路径同源（shooting_script 也只读一份覆盖表）──
  await r.check('C3d', '分镜路径同源：一次分镜生成只读一次覆盖表，快照头标签与正文规则同源', async () => {
    const v1Rule = '分镜平台规则V1标记：口播脚本 + 标题 + 话题标签。'
    const v2Rule = '分镜平台规则V2标记：后续才改过，本版并未使用。'
    const snapshotOf = (withV2) => ({
      'platform.douyin': {
        active: withV2 ? 2 : 1,
        revisions: withV2
          ? [
              { v: 1, mode: 'append', body: v1Rule, at: 1, origin: 'user' },
              { v: 2, mode: 'append', body: v2Rule, at: 2, origin: 'user' }
            ]
          : [{ v: 1, mode: 'append', body: v1Rule, at: 1, origin: 'user' }]
      }
    })
    let calls = 0
    const countingGetter = () => {
      calls += 1
      return snapshotOf(calls > 1)
    }
    const sharedEngine = createContextEngine({
      projectManager: projects,
      businessManager: business,
      knowledgeManager: knowledge,
      watchlistManager: watchlist,
      logger,
      promptOverrides: countingGetter
    })
    const pinned = createContentManager({
      database,
      contextEngine: sharedEngine,
      gateway,
      logger,
      promptOverrides: countingGetter
    })
    fake.state.mode = 'jsonShots'
    try {
      const gen = await pinned.generate(project.id, {
        platform: 'douyin',
        topic: '分镜同源',
        contentType: 'shooting_script',
        businessLine: 'photography'
      })
      await drainAll(gen.streams)
      await Promise.all(gen.streams.map((s) => s.result))
      const rows = await pinned.listVersions(project.id, gen.contentId)
      assertEq(rows.length, 1, '分镜单路一版')
      const prompt = rows[0].prompt
      assertEq(calls, 1, '分镜生成也只读一次覆盖表（pack 与快照标签同源）')
      assert(
        prompt.includes('platform.douyin@v1'),
        `分镜头标签必须是本次用的 v1，实际：${String(prompt).slice(0, 200)}`
      )
      assert(prompt.includes('分镜平台规则V1标记'), '分镜正文规则必须也是 v1')
      assert(!prompt.includes('分镜平台规则V2标记'), '不得混入后续才改的 v2 规则')
    } finally {
      fake.state.mode = 'ok'
    }
    return '分镜路径同源（@v1 + 规则V1，全流程只读 1 次）✓'
  })

  // ── C4 单路中止 ──
  await r.check('C4', '只停第 1 路：上游真断（服务端观测 close）、该路 aborted 不落版本，其余两路照常落库', async () => {
    fake.state.mode = 'slow1'
    fake.state.closeEarly = 0
    fake.state.framesByAngle = {}
    try {
      // 计数必须在 generate **之前**取：generate 开头就落草稿（三路共写的载体），
      // 之后取基线再 +1 会把那条草稿重复计入（首轮实测：期望 3 实际 2）
      const contentsBefore = await countRows(database, 'contents', {})
      const run = await manager.generate(project.id, { platform: 'douyin', topic: '停一路测试' })
      const versionsBefore = await countRows(database, 'content_versions', {})
      await drainAll(run.streams, (i, d) => i === 1 && d.index === 2) // 第 1 路第二帧时 cancel 那一路
      const results = await Promise.all(run.streams.map((s) => s.result))
      assertEq(results[1].aborted, true, '第 1 路 aborted')
      assertEq(results[0].aborted, false, '第 0 路不受影响')
      assertEq(results[2].aborted, false, '第 2 路不受影响')
      // 异步收尾落库 + 服务端断连观测：用轮询代替固定 sleep（重负载下 150ms 会读早）
      await waitFor(
        async () => (await countRows(database, 'content_versions', {})) >= versionsBefore + 2,
        { timeout: 5000, label: 'C4 两路版本落库' }
      )
      await waitFor(() => fake.state.closeEarly >= 1, { timeout: 5000, label: 'C4 服务端断连' })
      assert(fake.state.closeEarly >= 1, `服务端应观测到断连，实际 ${fake.state.closeEarly}`)
      assert(fake.state.framesByAngle[1] < 40, '断连发生在流中途（非超时跑完）')
      assertEq(await countRows(database, 'content_versions', {}), versionsBefore + 2, '只落 2 版（中止路不落）')
      assertEq(await countRows(database, 'contents', {}), contentsBefore + 1, '中止不丢草稿（生成前先有载体）')
      const rows = await manager.listVersions(project.id, run.contentId)
      assertEq(rows.length, 2, '该草稿两版')
      assert(!rows.some((v) => v.content.includes('慢1')), '中止路文本不落库')
    } finally {
      fake.state.mode = 'ok'
    }
    return '断连观测 ✓；2 落 1 不落 ✓'
  })

  // ── C5 人工审核链（硬规则 10） ──
  await r.check('C5', '状态机全人工：生成后恒 draft；空正文不能 published；adopt→published 自动补 published_at；退回保留发布时刻', async () => {
    const { run } = ctx
    const row = await manager.getContent(project.id, run.contentId)
    assertEq(row.status, 'draft', '生成只造草稿，状态不自动推进（§十：无自动发布）')
    assertEq(row.platform, 'xiaohongshu', '平台落库')
    assertEq(row.topic, '秋季外景预约', '选题落库')

    // 空正文拒发布（另建一条）
    const bare = await manager.createContent(project.id, { title: '空稿', platform: 'douyin' })
    const bad = await outcome(manager.updateContent(project.id, bare.id, { status: 'published' }))
    assertEq(bad.code, 'VALIDATION_ERROR', '空正文不能发布')
    assertEq(bad.details.reason, 'publish-without-content', 'reason 可分支')

    // adopt 正文（模拟「采用为正文」）→ 发布
    const rows = await manager.listVersions(project.id, run.contentId)
    const adoptedRow = await manager.updateContent(project.id, run.contentId, { content: rows[0].content })
    assertEq(adoptedRow.status, 'draft', 'adopt 只写正文，不推状态')
    const published = await manager.updateContent(project.id, run.contentId, { status: 'published' })
    assertEq(published.status, 'published', '人工点发布成功')
    assert(Number(published.published_at) > 0, 'published_at 自动补（v1.13 唯一真相来源）')
    const back = await manager.updateContent(project.id, run.contentId, { status: 'draft' })
    assertEq(back.published_at, published.published_at, '退回 draft 保留最近发布时刻（不造第二个真相）')
    // 重新发布：approved/draft → published 要刷新发布时间（否则永远显示第一次发布时间）
    await sleep(5)
    const republished = await manager.updateContent(project.id, run.contentId, { status: 'published' })
    assert(
      Number(republished.published_at) > Number(back.published_at),
      '重新发布要刷新 published_at'
    )
    // 非法状态
    const bad2 = await outcome(manager.updateContent(project.id, run.contentId, { status: 'sent' }))
    assertEq(bad2.code, 'VALIDATION_ERROR', '状态白名单')
    await manager.deleteContent(project.id, bare.id)
    return 'draft→审核→发布→退回 全人工 ✓；published_at 语义 ✓'
  })

  // ── C6 CRUD / 隔离 ──
  await r.check('C6', '跨 Project 视同不存在（get/update/generate contentId）；未知字段硬拒；PATCH 保留未传字段；delete 幂等 + 版本级联', async () => {
    const other = await projects.createProject({ name: '09 别家', industry: '摄影' })
    const mine = await manager.createContent(project.id, { title: '隔离样本', platform: 'xiaohongshu' })
    const crossGet = await outcome(manager.getContent(other.id, mine.id))
    assertEq(crossGet.code, 'NOT_FOUND', '跨 project get → NOT_FOUND')
    const crossGen = await outcome(manager.generate(other.id, { contentId: mine.id, platform: 'douyin' }))
    assertEq(crossGen.code, 'NOT_FOUND', '拿别家草稿生成 → NOT_FOUND')
    // 对抗审查 P1-4：重试回落新建只允许「真的不存在」；别家 id 不能被静默当成已删除
    const crossRetry = await outcome(
      manager.generate(other.id, { contentId: mine.id, platform: 'douyin', allowMissingDraft: true })
    )
    assertEq(crossRetry.code, 'NOT_FOUND', '跨 project + allowMissingDraft 仍必须 NOT_FOUND（不串项目新建）')
    const crossUpd = await outcome(manager.updateContent(other.id, mine.id, { status: 'archived' }))
    assertEq(crossUpd.code, 'NOT_FOUND', '跨 project update → NOT_FOUND')

    const unknown = await outcome(manager.updateContent(project.id, mine.id, { content: 'x', id: 'hack' }))
    assertEq(unknown.code, 'VALIDATION_ERROR', '未知字段（含 id）硬拒')
    const badPlatform = await outcome(manager.createContent(project.id, { platform: 'weibo' }))
    assertEq(badPlatform.code, 'VALIDATION_ERROR', '平台白名单（§四 双平台）')

    await manager.updateContent(project.id, mine.id, { content: '正文只此一句' })
    const afterTitle = await manager.updateContent(project.id, mine.id, { title: '改标题' })
    assertEq(afterTitle.content, '正文只此一句', 'PATCH：未传的 content 保留（PUT 式清空会误删稿）')

    const list = await manager.listContents(project.id, { status: 'draft' })
    assert(list.some((c) => c.id === mine.id), 'status 过滤')
    const listP = await manager.listContents(project.id, { platform: 'douyin' })
    assert(!listP.some((c) => c.id === mine.id), 'platform 过滤')

    const del = await manager.deleteContent(project.id, mine.id)
    assertEq(del.deleted, true, '首次删除')
    const versionsLeft = await countRows(database, 'content_versions', { content_id: mine.id })
    assertEq(versionsLeft, 0, '版本随 FK 级联清除')
    const again = await manager.deleteContent(project.id, mine.id)
    assertEq(again.deleted, false, '幂等：重复删不报错')
    const badProject = await outcome(manager.createContent('no-such-project', { title: '孤儿' }))
    assertEq(badProject.code, 'NOT_FOUND', 'project 不存在 → NOT_FOUND（不落孤儿行）')
    return '隔离 ×3 + 白名单 + PATCH + 级联/幂等 ✓'
  })

  await r.check('C6b', '失败收尾：只删「无正文/无标题/无版本/0 修订」的空占位草稿；重试可回落新建', async () => {
    // ① 纯空占位草稿：可删，重复删幂等 false
    const empty = await manager.createContent(project.id, { platform: 'xiaohongshu', topic: '空占位' })
    assertEq(await manager.discardEmptyDraft(project.id, empty.id), true, '空占位草稿可清理')
    assertEq(await manager.discardEmptyDraft(project.id, empty.id), false, '已删再删幂等 false')
    assertEq((await outcome(manager.getContent(project.id, empty.id))).code, 'NOT_FOUND', '清理后确实不存在')

    // ② 有正文 / 有标题 / 有版本 / 有修订：一律不删（用户数据不能误伤）
    const withBody = await manager.createContent(project.id, { platform: 'xiaohongshu', topic: '有正文' })
    await manager.updateContent(project.id, withBody.id, { content: '已经写好的正文' })
    assertEq(await manager.discardEmptyDraft(project.id, withBody.id), false, '有正文不删')
    const withTitle = await manager.createContent(project.id, { platform: 'xiaohongshu', title: '有标题' })
    assertEq(await manager.discardEmptyDraft(project.id, withTitle.id), false, '有标题不删')
    const withVersion = await manager.createContent(project.id, { platform: 'xiaohongshu', topic: '有版本' })
    await manager.saveVersion(project.id, withVersion.id, { content: '一个版本', source: 'user' })
    assertEq(await manager.discardEmptyDraft(project.id, withVersion.id), false, '有版本不删')
    // 对抗审查 P1-1：版本查询失败必须 fail-closed，不能把「读不到」当成「没有版本」而删草稿
    const flakyEmpty = await manager.createContent(project.id, { platform: 'xiaohongshu', topic: '读库抖动' })
    const flakyManager = createContentManager({
      database: {
        request: (action, payload) =>
          action === 'content_versions.list' && payload?.where?.content_id === flakyEmpty.id
            ? Promise.reject(new Error('db down'))
            : database.request(action, payload)
      },
      contextEngine,
      gateway,
      logger
    })
    let flakyThrew = false
    try {
      await flakyManager.discardEmptyDraft(project.id, flakyEmpty.id)
    } catch {
      flakyThrew = true
    }
    assert(flakyThrew, '版本查询失败要抛错（不静默删）')
    assertEq(await countRows(database, 'contents', { id: flakyEmpty.id }), 1, '读库失败不得误删用户草稿')
    await manager.deleteContent(project.id, flakyEmpty.id)
    for (const id of [withBody.id, withTitle.id, withVersion.id]) await manager.deleteContent(project.id, id)

    // ③ 重试：cursor 里的草稿已被清理时——默认仍 NOT_FOUND，allowMissingDraft 才回落新建
    const staleId = empty.id
    const strict = await outcome(manager.generate(project.id, { contentId: staleId, platform: 'xiaohongshu' }))
    assertEq(strict.code, 'NOT_FOUND', '普通调用拿死 contentId 仍要显式失败')
    const retry = await manager.generate(project.id, {
      contentId: staleId,
      allowMissingDraft: true,
      platform: 'xiaohongshu',
      topic: '重试回落新建'
    })
    assert(retry.contentId && retry.contentId !== staleId, '重试应回落新建，而不是 NOT_FOUND')
    assertEq(retry.createdDraftId, retry.contentId, '本轮新建的草稿要标记 createdDraftId（失败清理只删本轮新建）')
    await Promise.all(retry.streams.map((s) => s.result.catch(() => null)))
    await manager.deleteContent(project.id, retry.contentId)
    return '空占位清理 + 用户数据保护 + 重试回落 ✓'
  })

  // ── C7 版本流 ──
  await r.check('C7', 'saveVersion(source=user,activate)：正文写回 + prompt=NULL；listVersions 升序；非法 source 拒', async () => {
    const { run } = ctx
    const rows0 = await manager.listVersions(project.id, run.contentId)
    const res = await manager.saveVersion(
      project.id,
      run.contentId,
      { content: '老板亲手改的定稿：加一句门店地址', source: 'user' },
      { activate: true }
    )
    assertEq(res.version.source, 'user', '手改版 source=user')
    assertEq(res.version.prompt, null, '§四：user 版 prompt 必为 NULL')
    assertEq(res.version.version, Math.max(...rows0.map((v) => v.version)) + 1, '版本递增')
    const after = await manager.getContent(project.id, run.contentId)
    assertEq(after.content, '老板亲手改的定稿：加一句门店地址', 'activate 写回正文（Learning 的「改了什么」样本）')
    const rows = await manager.listVersions(project.id, run.contentId)
    assertDeepEq(rows.map((v) => v.version), rows.map((v) => v.version).sort((a, b) => a - b), 'listVersions 升序')
    const bad = await outcome(manager.saveVersion(project.id, run.contentId, { content: 'x', source: 'ghost' }))
    assertEq(bad.code, 'VALIDATION_ERROR', 'source 白名单 ai/user')
    const emptyV = await outcome(manager.saveVersion(project.id, run.contentId, { content: '  ' }))
    assertEq(emptyV.code, 'VALIDATION_ERROR', '空正文不存版本')
    return 'user 版 + activate + 升序 + 白名单 ✓'
  })

  // ── C8 错误透传与空产出 ──
  await r.check('C8', '401 三路 reject OPENCLAW_AUTH_ERROR 零版本；真空文本 done 但零版本；纯围栏 → FILE_PARSE_ERROR(empty-generation)', async () => {
    fake.state.bodies.length = 0
    try {
      fake.state.mode = 'auth'
      const run = await manager.generate(project.id, { platform: 'xiaohongshu', topic: '鉴权失败' })
      const before = await countRows(database, 'content_versions', {})
      const settled = await Promise.all(run.streams.map((s) => outcome(s.result)))
      assertEq(settled.every((s) => !s.ok), true, '三路全失败')
      assertEq(settled.every((s) => s.code === 'OPENCLAW_AUTH_ERROR'), true, '07 原码透传（跨 bundle：不降级 DB_ERROR）')
      assertEq(await countRows(database, 'content_versions', {}), before, '失败不落版本')

      fake.state.mode = 'empty'
      const run2 = await manager.generate(project.id, { platform: 'douyin', topic: '空产出' })
      const settled2 = await Promise.all(run2.streams.map((s) => outcome(s.result)))
      assertEq(settled2.every((s) => s.ok), true, '空文本流正常收尾（不报错）')
      assertEq(settled2.every((s) => s.value.text === ''), true, 'text 空')
      assertEq(await countRows(database, 'content_versions', { content_id: run2.contentId }), 0, '没产出就不落版本（空版本位）')
      await manager.deleteContent(project.id, run2.contentId)

      fake.state.mode = 'fences'
      const run3 = await manager.generate(project.id, { platform: 'douyin', topic: '围栏脏输出' })
      const settled3 = await Promise.all(run3.streams.map((s) => outcome(s.result)))
      assertEq(settled3.every((s) => !s.ok && s.code === 'FILE_PARSE_ERROR'), true, '剥围栏后为空 → FILE_PARSE_ERROR')
      assertEq(settled3.every((s) => s.details.reason === 'empty-generation'), true, 'reason=empty-generation')
      assertEq(await countRows(database, 'content_versions', { content_id: run3.contentId }), 0, '脏输出不落空版本')
      await manager.deleteContent(project.id, run3.contentId)
    } finally {
      fake.state.mode = 'ok'
    }
    return '鉴权/空文本/纯围栏 三分支各得其所 ✓'
  })

  // ── C9 热点 payload 溯源 ──
  await r.check('C9', 'sourceTopicId：预检存在性（不存在→source-topic-not-found）、随草稿入库、生成带 payload、身份列不可改', async () => {
    const topicId = 'ht-09-test'
    const now = Date.now()
    await database.request('hot_topics.create', {
      data: {
        id: topicId,
        source_platform: 'douyin',
        source: 'fake-board',
        origin: 'board',
        title: '秋天的第一杯奶茶',
        url: null,
        fingerprint: 'fp-09',
        heat: 100,
        rank: 1,
        lifecycle: 'new',
        first_seen_at: now,
        last_seen_at: now
      }
    })
    const good = await manager.createContent(project.id, {
      title: '奶茶联名',
      platform: 'douyin',
      topic: '秋天的第一杯奶茶',
      sourceTopicId: topicId
    })
    assertEq(good.source_topic_id, topicId, '溯源列落库（§四 v1.10）')
    const bad = await outcome(
      manager.createContent(project.id, { title: '假溯源', platform: 'douyin', sourceTopicId: 'no-such-topic' })
    )
    assertEq(bad.code, 'VALIDATION_ERROR', '不存在的 topic → 拒（不赌 FK 天书）')
    assertEq(bad.details.reason, 'source-topic-not-found', 'reason 可分支（11 联调时 UI 好翻译）')
    const imm = await outcome(manager.updateContent(project.id, good.id, { source_topic_id: 'other' }))
    assertEq(imm.code, 'VALIDATION_ERROR', '溯源是身份，update 白名单外')
    const viaGen = await manager.generate(project.id, {
      platform: 'xiaohongshu',
      topic: 'payload 生成',
      sourceTopicId: topicId
    })
    const genRow = await manager.getContent(project.id, viaGen.contentId)
    assertEq(genRow.source_topic_id, topicId, '新建草稿路径也带溯源')
    await drainAll(viaGen.streams)
    await Promise.all(viaGen.streams.map((s) => s.result))
    await manager.deleteContent(project.id, good.id)
    await manager.deleteContent(project.id, viaGen.contentId)
    return 'payload 接收端就绪（11 的按钮直接可用）✓'
  })

  // ── C10 静态契约 ──
  await r.check('C10', '9 通道三处一致 + 两路 abort + before-quit + store/UI/路由契约 + db-worker 仅扩列（scene/materials）', async () => {
    const ipcSrc = readFileSync(join(repoRoot, 'plugins', 'marketing', 'main', 'ipc', 'content.ts'), 'utf-8')
    const preloadSrc = readFileSync(join(repoRoot, 'electron', 'preload', 'index.ts'), 'utf-8')
    const mainSrc = readFileSync(join(repoRoot, 'electron', 'main', 'index.ts'), 'utf-8') +
  + readFileSync(join(repoRoot, 'plugins', 'marketing', 'main.ts'), 'utf-8')
  + readFileSync(join(repoRoot, mkSrc('runtime.ts')), 'utf-8')
const pluginMainSrc = readFileSync(join(repoRoot, 'plugins', 'marketing', 'main.ts'), 'utf-8')
const runtimeSrc = readFileSync(join(repoRoot, mkSrc('runtime.ts')), 'utf-8')
    const storeSrc = stripComments(readFileSync(join(repoRoot, 'plugins', 'marketing', 'ui', 'store.ts'), 'utf-8'))
    const vueSrc = readFileSync(join(repoRoot, 'plugins', 'marketing', 'ui', 'pages', 'ContentCenter.vue'), 'utf-8')
    const routeSrc = readFileSync(join(repoRoot, 'plugins', 'marketing', 'renderer.ts'), 'utf-8')
    // 4.0 合并：营销域 schema 在 db-worker-marketing.mjs（work 的 worker 只有 8 表）
    const workerSrc = readFileSync(join(repoRoot, 'resources', 'database', 'db-worker-marketing.mjs'), 'utf-8')

    const channels = [
      'marketing:content:list',
      'marketing:content:get',
      'marketing:content:create',
      'marketing:content:update',
      'marketing:content:delete',
      'marketing:content:generate',
      'marketing:content:generate:abort',
      'marketing:content:saveVersion',
      'marketing:content:versions'
    ]
    for (const c of channels) {
      assert(ipcSrc.includes(`'${c}'`), `ipc/content.ts 应声明 ${c}`)
      assert(preloadSrc.includes(`'${c}'`), `preload 应暴露 ${c}`)
    }
    // 4.2 B3：宿主不再从 ipc barrel 转出域通道/中止函数（反向依赖已拆除）；
    // 改为断言「插件自注册」这件事在两边都成立。
    assert(
      /registerContentIpc\(/i.test(pluginMainSrc) || /MARKETING_CONTENT_CHANNELS/.test(ipcSrc),
      '插件侧注册 content IPC'
    )
    assert(!/\.send\(\s*['"]marketing:(?!gateway)/.test(ipcSrc), '不自造流事件名（复用 07 三事件）')
    assert(/forwardGatewayStream\(/.test(ipcSrc), '经 07 forwardGatewayStream')
    assert(/abortGenerate:\s*\(genTaskId\?: string \| null, projectId\?: string \| null\)/.test(preloadSrc), 'preload abort 两路参数')
    assert(/registerContentIpc\(marketing\.content\)/.test(pluginMainSrc), '插件注册 content IPC')
    // 4.2 B3：退出中止改由插件自注册（services.abort），宿主统一调 abortRegistry.abortAll()。
    assert(
      /abortRegistry\.abortAll\(\)/.test(mainSrc),
      'before-quit 经 abortRegistry 统筹中止（第四路含在插件自注册里）'
    )
    assert(
      /abortAllContentGenerations\(\)/.test(pluginMainSrc),
      '插件自注册的中止函数覆盖内容生成'
    )
    // §五 扩面在代码注释里注明
    assert(/扩面/.test(ipcSrc), '扩面注释在位（delete/abort/versions）')

    for (const name of [
      'contents',
      'contentGen',
      'contentGenStreaming',
      'loadContents',
      'createContent',
      'updateContent',
      'removeContent',
      'loadContentVersions',
      'saveContentVersion',
      'generateContent',
      'stopGenerate',
      'clearGenerate',
      'disposeContent'
    ]) {
      assert(new RegExp(`\\b${name}\\b`).test(storeSrc), `store 应暴露 ${name}`)
    }
    assert(!/error\.message\.includes\(|message\.includes\(/.test(storeSrc), 'store 禁 message.includes()（§五）')

    assert(vueSrc.includes('停止生成'), 'UI：停止生成')
    assert(vueSrc.includes('采用为正文'), 'UI：人工采纳（硬规则 10）')
    assert(vueSrc.includes('标记已发布'), 'UI：发布标记人工点')
    assert(vueSrc.includes('提交审核') && vueSrc.includes('审核通过'), 'UI：审核链人工推进')
    assert(vueSrc.includes('价格'), 'UI：价格人工核对提示')
    assert(/watch\(\s*\(\) => marketing\.currentProjectId[\s\S]{0,220}clearGenerate/.test(vueSrc), '四路之切商家')
    assert(/onBeforeUnmount\([\s\S]{0,200}clearGenerate[\s\S]{0,80}disposeContent/.test(vueSrc), '四路之卸载')
    assert(/永不自动发布/.test(vueSrc), 'UI 明示不自动发（§一 不做全自动）')
    assert(routeSrc.includes("./ui/pages/ContentCenter.vue"), '路由换真页（插件 renderer 贡献）')
    // Commit 11 上线后，热点路由由 Placeholder 换为 HotCenter（payload 接收端仍在本页，见 prefill 用例）
    assert(/marketing\/hot[\s\S]{0,160}HotCenter\.vue/.test(routeSrc), '热点路由 11 已换真页 HotCenter')

    // db-worker 白名单：本笔只新增 contents 的两列（scene/materials），不塞业务方法
    assert(workerSrc.includes("contents: {"), 'contents 表定义（02 建）')
    assert(workerSrc.includes("content_versions: {"), 'content_versions 表定义（未动）')
    assert(/'scene'/.test(workerSrc) && /'materials'/.test(workerSrc), 'contents 列白名单已扩 scene/materials')
    assert(!/content\.generate|'contents\.version/.test(workerSrc), '未往 worker 塞业务方法（业务在 manager，硬规则 8/12 精神）')
    return '9 通道三处一致；四路中止；store 13 项；UI 人工链路；路由；worker 仅扩列 ✓'
  })

  // ── C11 参数校验 ──
  await r.check('C11', '参数校验：缺 projectId / 缺 platform / 非法 id → VALIDATION_ERROR，全部在请求外发前', async () => {
    const before = fake.state.bodies.length
    const cases = [
      [manager.generate('', { platform: 'douyin' }), '缺 projectId'],
      [manager.generate(project.id, {}), '缺 platform'],
      [manager.generate(project.id, { platform: 'weibo' }), '非法平台'],
      [manager.getContent(project.id, ''), '空 id'],
      [manager.listContents(project.id, { status: 'ghost' }), '非法状态过滤']
    ]
    for (const [p, name] of cases) {
      const res = await outcome(p)
      assertEq(res.code, 'VALIDATION_ERROR', name)
    }
    assertEq(fake.state.bodies.length, before, '校验失败零请求（不为坏参数烧 token）')
    return '5 个非法入参全拒于外发前 ✓'
  })

  // ── C12 整体中止与注册表 ──
  await r.check('C12', 'run.cancel()/cancelByProject/cancelAll：三路全 aborted、零新版本、注册表即时清零（幂等重复取消不双计）', async () => {
    // 三路全慢（slowAll）：cancel 时三路都必在途——否则快路会先完成并落库，断言不成立
    fake.state.mode = 'slowAll'
    try {
      const run = await manager.generate(project.id, { platform: 'douyin', topic: '整体中止' })
      const versionsBefore = await countRows(database, 'content_versions', { content_id: run.contentId })
      assertEq(versionsBefore, 0, '前置：新草稿无版本')
      const p = Promise.all(run.streams.map((s) => s.result))
      const seen = await run.streams[1].iterator[Symbol.asyncIterator]().next() // 起消第 1 路，让请求真在途
      assertEq(seen.done, false, '前置：第 1 路已有增量')
      assertEq(manager.activeGenerationCount(), 1, '任务在途可见')
      assertEq(run.cancel(), undefined, 'run.cancel 无返回值（内部幂等）')
      const results = await p
      assertEq(results.every((x) => x.aborted), true, '三路都 aborted')
      assertEq(manager.cancelGeneration(run.genTaskId), false, '已终结任务再 cancel=false（幂等不双计）')
      assertEq(await countRows(database, 'content_versions', { content_id: run.contentId }), 0, '整体中止零版本落库')
      // cancelByProject：新任务按商家取消（渲染端 await 期间切商家的兼路径）
      const run2 = await manager.generate(project.id, { platform: 'douyin', topic: '按商家取消' })
      const p2 = Promise.all(run2.streams.map((s) => s.result))
      await run2.streams[0].iterator[Symbol.asyncIterator]().next()
      assertEq(manager.cancelGenerationByProject(project.id) >= 1, true, '两路定位之 projectId 路命中')
      const results2 = await p2
      assertEq(results2.every((x) => x.aborted), true, '按商家取消也三路 aborted')
      run2.cancel()
      assertEq(manager.cancelGenerationByProject(''), 0, '空 projectId → 0')
      assertEq(manager.cancelGeneration(''), false, '空 genTaskId → false')
      assertEq(manager.cancelAllGenerations(), 0, '都已终结 → cancelAll 数 0（不双计）')
    } finally {
      fake.state.mode = 'ok'
      // 注册表清空发生在异步收尾里；轮询代替固定 sleep
      await waitFor(() => manager.activeGenerationCount() === 0, {
        timeout: 3000,
        label: 'C6 收尾后注册表空'
      })
      assertEq(manager.activeGenerationCount(), 0, '收尾后注册表空')
    }
    return '整体中止 + 两路定位 + 幂等不双计 ✓'
  })
  await r.check('C30', '发布前价格检查（纯函数）：金额抽取/对照/无资料不误报', async () => {
    const priceMod = await import(
      pathToFileURL(bundleEntry(mkSrc('priceConflict.ts'), 'price-conflict.mjs')).href
    )
    const mentions = priceMod.extractMoneyMentions('套系 5999 元，加购 ¥1,299，定金 300块，含 20 张精修')
    const amounts = mentions.map((item) => item.amount)
    assert(amounts.includes('5999') && amounts.includes('1299'), '要抽到 元/¥ 两种写法')
    assert(amounts.includes('300'), '要抽到「块」')
    assert(!amounts.includes('20'), '没货币单位的数字不算价格')

    const docs = [{ title: '套系价目表', content: '婚纱套系 5999 元，亲子 1999 元' }]
    const ok = priceMod.checkPriceConflicts('婚纱套系 5999 元，亲子 1999 元。', docs)
    assertEq(ok.checked, true, '有价目资料就检查')
    assertEq(ok.conflicts.length, 0, '金额一致不报冲突')

    const bad = priceMod.checkPriceConflicts('婚纱套系 6999 元，亲子 1999 元。', docs)
    assertEq(bad.conflicts.length, 1, '差一个金额报一个冲突')
    assertEq(bad.conflicts[0].amount, '6999', '报出差异金额')

    // 裸数字价目表（最常见）也要能对照，不能 checked=false 假绿
    const bareDoc = [{ title: '套系价目表', content: '婚纱套系 5999\n亲子 1999' }]
    const bare = priceMod.checkPriceConflicts('婚纱套系 5999 元', bareDoc)
    assertEq(bare.checked, true, '价目表裸数字也要检查')
    assertEq(bare.conflicts.length, 0, '裸数字价目一致不误报')

    // 小数/千分位/万：5999.00 == 5999；1.5万 == 15000；9.9 元不能漏
    const decimalOk = priceMod.checkPriceConflicts('套系 5999.00 元', [{ title: '价目', content: '5999 元' }])
    assertEq(decimalOk.conflicts.length, 0, '5999.00 与 5999 视为同一金额')
    const wan = priceMod.extractMoneyMentions('收费 1.5万，合计 ¥1,299，定金 9.9 元')
    const wanAmounts = wan.map((item) => item.amount)
    assert(wanAmounts.includes('15000'), '1.5万 应归一为 15000')
    assert(wanAmounts.includes('1299'), '千分位应去掉逗号')
    assert(wanAmounts.includes('9.9'), '1 位整数小数不能漏')
    // 优惠不是价格：满 5999 减 500 元，500 不能报成冲突
    const discount = priceMod.checkPriceConflicts('满 5999 减 500 元', [{ title: '价目', content: '5999 元' }])
    assertEq(discount.conflicts.length, 0, '优惠金额（减 500）不应报冲突')

    // P1 反例：折扣只看紧邻前缀，不能把「原价 6999」整句当优惠
    const orig = priceMod.checkPriceConflicts('原价 6999 元，现在下单立减 1000 元', [
      { title: '价目表', content: '5999 元' }
    ])
    assertEq(orig.conflicts.length, 1, '原价 6999 要报冲突')
    assertEq(orig.conflicts[0].amount, '6999', '报的是 6999 不是 1000')
    assertEq(priceMod.extractMoneyMentions('优惠价 4999 元').some((m) => m.amount === '4999'), true, '优惠价不能被跳过')
    const fullReduce = priceMod.extractMoneyMentions('满 5999 减 500 元').map((m) => m.amount)
    assert(fullReduce.includes('5999'), '满减门槛价是价格')
    assert(!fullReduce.includes('500'), '满减的减免额不是价格')

    // ¥1.5万 不能同时抽 1.5；区间两端都要抽；裸小数不能被截断
    assertDeepEq(priceMod.extractMoneyMentions('¥1.5万').map((m) => m.amount), ['15000'], '¥1.5万只归一为 15000')
    const range = priceMod.extractMoneyMentions('999-1999元').map((m) => m.amount)
    assert(range.includes('999') && range.includes('1999'), '区间两端都要抽')
    const range2 = priceMod.extractMoneyMentions('999到1999元').map((m) => m.amount)
    assert(range2.includes('999') && range2.includes('1999'), '「到」区间两端都要抽')
    // 门槛数量/优惠金额不能当价格
    assert(!priceMod.extractMoneyMentions('满 3 件减 20 元').some((m) => m.amount === '3'), '「满 3 件」不是价格')
    assert(!priceMod.extractMoneyMentions('优惠 1000 元').some((m) => m.amount === '1000'), '「优惠 1000」是优惠额')
    assert(priceMod.extractMoneyMentions('优惠价 4999 元').some((m) => m.amount === '4999'), '「优惠价 4999」是价格')
    const bareDecimal = priceMod.checkPriceConflicts('5999.5 元', [{ title: '价目表', content: '5999.5' }])
    assertEq(bareDecimal.conflicts.length, 0, '裸小数 5999.5 不能误报')

    // 提示策略（UI 复用纯函数）：首次 warn；同签名第二次放行；只改标题要重新 warn
    const conflict = priceMod.checkPriceConflicts('6999 元', [{ title: '价目表', content: '5999 元' }])
    const first = priceMod.priceConflictPrompt({
      contentId: 'c1', title: '标题', content: '6999 元', result: conflict, lastSignature: ''
    })
    assertEq(first.warn, true, '首次要提示')
    const second = priceMod.priceConflictPrompt({
      contentId: 'c1', title: '标题', content: '6999 元', result: conflict, lastSignature: first.signature
    })
    assertEq(second.warn, false, '同内容第二次放行')
    const titleChanged = priceMod.priceConflictPrompt({
      contentId: 'c1', title: '新标题', content: '6999 元', result: conflict, lastSignature: first.signature
    })
    assertEq(titleChanged.warn, true, '只改标题也要重新提示（签名含标题）')

    const noDocs = priceMod.checkPriceConflicts('5999 元', [])
    assertEq(noDocs.checked, false, '没有价目资料不误报')
    assertEq(noDocs.conflicts.length, 0, '没有资料就不列冲突')
    return '折扣/万/区间/裸小数/提示签名/无资料 均正确'
  })

  await r.check('C31', '发布前价格检查接线：IPC 通道/preload/store/发布按钮提示（不自动发布，剥注释）', async () => {
    const ipcSrc = stripComments(readFileSync('plugins/marketing/main/ipc/marketing.ts', 'utf8'))
    assert(ipcSrc.includes("priceCheck: 'marketing:knowledge:priceCheck'"), 'IPC 通道存在（camelCase）')
    assert(/checkPriceConflicts/.test(ipcSrc), 'IPC handler 真调用纯函数')
    const preloadSrc = stripComments(readFileSync('electron/preload/index.ts', 'utf8'))
    assert(preloadSrc.includes('marketing:knowledge:priceCheck'), 'preload 透传通道')
    const storeSrc = stripComments(readFileSync('plugins/marketing/ui/store.ts', 'utf8'))
    assert(/function checkPriceConflicts|checkPriceConflicts,/.test(storeSrc), 'store 暴露检查方法')
    const uiSrc = stripComments(readFileSync('plugins/marketing/ui/pages/ContentCenter.vue', 'utf8'))
    assert(/marketing\.checkPriceConflicts\(pid,/.test(uiSrc), '发布前调用检查（剥注释后仍存在）')
    assert(/priceConflictPrompt\(/.test(uiSrc), '提示策略走可单测的纯函数')
    assert(/priceConflictSignature\.value = prompt\.signature/.test(uiSrc), '签名要含标题（由 prompt 生成）')
    assert(/status: 'published'/.test(uiSrc), '仍是人工确认发布（不自动发）')
    // markPublished 函数体里检查不能被 if (false) 包住（M5 假绿）
    const start = uiSrc.indexOf('async function markPublished(')
    const nextFn = uiSrc.indexOf('\nasync function ', start + 10)
    const body = start >= 0 ? uiSrc.slice(start, nextFn < 0 ? start + 4000 : nextFn) : ''
    assert(body.includes('marketing.checkPriceConflicts(pid,'), 'markPublished 内真调用检查')
    assert(!/if\s*\(\s*false\s*\)/.test(body), 'markPublished 不能被 if(false) 包住')
    assert(
      /if \(prompt\.warn\) \{[\s\S]*?priceConflictSignature\.value = prompt\.signature[\s\S]*?return/.test(body),
      '签名必须在 warn 块内（无价目/无冲突不能记成已提示）'
    )
    assert(!ipcSrc.includes('|元|'), '价目 fallback 不能裸匹配「元」（评价/元素会误命中）')
    return 'IPC/preload/store/UI 全链路接线正确（注释/死分支不能冒充）'
  })

} catch (e) {
  console.error('验收脚本自身异常:', e)
} finally {
  for (const s of servers) {
    try {
      await s.close()
    } catch {
      /* 忽略 */
    }
  }
  for (const c of [...clients]) {
    try {
      if (typeof c.dispose === 'function') await c.dispose()
    } catch {
      /* 忽略 */
    }
  }
  await sleep(200)
}

const result = r.toJSON({ bundle: contentPath, dataDir, nodePath, logSample: logs.slice(0, 10) })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-content.json'), result)
console.log('结果已写入 test/accept-result-content.json')

if (ok && !process.argv.includes('--keep-tmp')) {
  try {
    rmSync(runDir, { recursive: true, force: true })
  } catch {
    /* 忽略 */
  }
}

process.exit(ok ? 0 : 1)
