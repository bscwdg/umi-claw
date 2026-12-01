// test/hotscore.accept.mjs —— Commit 12 验收：热点 AI 商家匹配（懒评分）
//
// **打真实源码**：esbuild bundle 真 hotScoreManager.ts（连带真 ContextEngine、
// renderContextPackText/platformRules）+ 真四个 Manager + 真 DB Worker；
// AI 侧用注入式假 Gateway（只实现 chat()，记录 messages/温度/抛错行为），不发真 HTTP。
//
// 覆盖（对齐 PLAN-2.0.md §七 12 行 / v1.8 评分边界 / v1.9 TTL / v1.11 四档 / v1.12 今日建议 / v1.34 默认前 5）：
//   S1 候选选取：只评近 7 天 board、默认按平台名次取前 5（limit 可放大）、日历/过期不入选；Context Pack 真注入
//   S2 TTL 短路（不调模型）+ 今日建议
//   S3 force 无视 TTL，只重评平台名次前 5
//   S4 双平台各评各的（platform_fit 按平台，行不串）
//   S5 部分失败容错（坏条目丢弃落库成功的、留下批）
//   S6 整次失败（OPENCLAW_NOT_READY）原样抛、零落库、不影响裸榜
//   S7 垃圾 JSON 抛 VALIDATION_ERROR
//   S8 纯函数：四档阈值/分数清洗/JSON 容错解析/时机兜底/今日建议排序与窗口
//   S9 今日建议端到端（双门槛 + 平分看 heat + 24h 窗）
//   S10 静态契约：通道四处/模块边界/表不加列/双端阈值/prompt 护栏/排班与单条分析接线
//   S12 force 只重评前 5：其余 TTL 内旧分不动、零续批（复审 1）
//   S13 非法/漏回条目计入 remaining，再调补评且不重复花钱（复审 3）
//   S14 热点表/Pack 短 TTL 缓存：多次评分只构建一次 Pack，过期重建（复审 7）
//   S16 AI 聚类：先等网关再调模型、分组解析/同平台拆分、缓存命中、只送缺映射行并合并写回
//   S17 评分按事件只评一次：同事件一个代表入模、分数回写全部成员
//   S18 网关未就绪：等待失败、不调用评分模型
//   S19 聚类阶段网关掉线：错误重抛、不创建评分流
//   S20 v1.35：自动入口只补「名次前 5 窗口」里从未评分的条目；窗口评过即零调用（不 drain 余量）；
//              已分析过的超 24h 也不自动重评；新条进窗才补
//   S21 v1.35 UI 接线：在途 busy 与可见「分析中」分离（进页面不再闪空转提示）
//   S22 v1.36 单条批次模型回裸对象/截断数组（不套 []）也落库（真网「每次都在分析中」的直接根因）
//
// 用法：node test/hotscore.accept.mjs    （npm run accept:hotscore）

import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  Recorder,
  __dirname,
  assert,
  assertEq,
  bundleEntry,
  mkSrc,
  printResult,
  resolveNodePath,
  sleep,
  tmpDir,
  workerScriptPath,
  writeJson
} from './_lib.mjs'
import { marketingWorkerScriptPath } from './_lib.mjs'

const nodePath = resolveNodePath()
const runDir = join(tmpDir, 'hotscore-' + Date.now())
const dataDir = join(runDir, 'data')
const dbPath = join(dataDir, 'umi-claw.db')
const backupDir = join(dataDir, 'backup')
mkdirSync(runDir, { recursive: true })

const repoRoot = join(__dirname, '..')
const EXTERNALS = ['mammoth', 'exceljs']

const scorePath = bundleEntry(mkSrc('hotScoreManager.ts'), 'score-manager.mjs', { externals: EXTERNALS })
const clusterPath = bundleEntry(mkSrc('hotEventClusterer.ts'), 'score-event-clusterer.mjs')
const hotManagerPath = bundleEntry(mkSrc('hotManager.ts'), 'score-hot-manager.mjs')
const contextPath = bundleEntry(mkSrc('contextEngine.ts'), 'score-context-engine.mjs', { externals: EXTERNALS })
const businessPath = bundleEntry(mkSrc('businessManager.ts'), 'score-business-manager.mjs', { externals: EXTERNALS })
const knowledgePath = bundleEntry(mkSrc('knowledgeManager.ts'), 'score-knowledge-manager.mjs', { externals: EXTERNALS })
const projectPath = bundleEntry(mkSrc('projectManager.ts'), 'score-project-manager.mjs')
const databasePath = bundleEntry('electron/main/database/database.ts', 'score-database.mjs')

const scoreMod = await import(pathToFileURL(scorePath).href)
const clusterMod = await import(pathToFileURL(clusterPath).href)
const hotMod = await import(pathToFileURL(hotManagerPath).href)
const ctxMod = await import(pathToFileURL(contextPath).href)
const bizMod = await import(pathToFileURL(businessPath).href)
const knowMod = await import(pathToFileURL(knowledgePath).href)
const projMod = await import(pathToFileURL(projectPath).href)
const dbMod = await import(pathToFileURL(databasePath).href)

const {
  createHotScoreManager,
  scoreTier,
  coerceScore,
  parseScoreItems,
  extractJsonArray,
  timingFor,
  pickTodaySuggestion,
  TIER_HOT_MIN,
  TIER_WATCH_MIN
} = scoreMod
const { createHotEventClusterer, parseEventGroups, normalizeEventGroups } = clusterMod
const { createContextEngine } = ctxMod
const { createHotManager } = hotMod
const { DatabaseClient } = dbMod

const T0 = Date.parse('2026-09-20T04:00:00Z')
const HOUR = 3600 * 1000
const DAY = 24 * HOUR

const r = new Recorder('hotscore（Commit 12：热点 AI 懒评分，打真 hotScoreManager + 真 ContextEngine + 真 Worker）')
const clients = new Set()

try {
  const database = new DatabaseClient({
    dbPath,
    backupDir,
    workerScriptPath: marketingWorkerScriptPath,
    schemaId: 'marketing',
    nodePath,
    subprocessName: 'marketing-db-worker-hotscore-test',
    requestTimeoutMs: 30_000
  })
  clients.add(database)

  const projects = projMod.createProjectManager({ database, dataDir, logger: () => {} })
  const business = bizMod.createBusinessManager({ database, logger: () => {} })
  const watchlist = bizMod.createWatchlistManager({ database, logger: () => {} })
  const knowledge = knowMod.createKnowledgeManager({ database, dataDir, logger: () => {} })
  const contextEngine = createContextEngine({
    projectManager: projects,
    businessManager: business,
    knowledgeManager: knowledge,
    watchlistManager: watchlist,
    logger: () => {}
  })

  // ── 造全局热点：35 条近 7 天 toutiao board（heat=1000+i）+ 1 日历 + 1 过期 ──
  async function seedTopic(o) {
    await database.request('hot_topics.create', {
      data: {
        id: o.id,
        source_platform: o.source_platform || 'toutiao',
        source: o.source || 'toutiao-web',
        origin: o.origin || 'board',
        title: o.title,
        url: o.url ?? null,
        fingerprint: 'fp-' + o.id,
        heat: o.heat ?? null,
        rank: o.rank ?? null,
        lifecycle: o.lifecycle ?? null,
        first_seen_at: o.lastSeen,
        last_seen_at: o.lastSeen
      }
    })
  }
  for (let i = 0; i < 35; i += 1) {
    await seedTopic({
      id: 't' + String(i).padStart(2, '0'),
      title: '热点编号' + i,
      heat: 1000 + i,
      rank: i + 1,
      lastSeen: T0 - HOUR,
      lifecycle: i === 34 ? 'rising' : null
    })
  }
  await seedTopic({ id: 'cal1', origin: 'calendar', source_platform: 'calendar', source: 'builtin-calendar', title: '中秋节节点', heat: null, rank: null, lastSeen: T0 - HOUR })
  await seedTopic({ id: 'old1', title: '八天前热点', heat: 9999, rank: 1, lastSeen: T0 - 8 * DAY })

  async function listScores(pid, platform) {
    const rows = await database.request('project_hot_topics.list', {
      where: { project_id: pid, platform },
      limit: 5000
    })
    return Array.isArray(rows) ? rows : []
  }

  /** 假 Gateway（SSE 形态）：responder(callIndex,input) 决定文本/抛错；记录每次调用 */
  function fakeGateway(responder) {
    const gw = {
      calls: [],
      createChatStream(input) {
        gw.calls.push(input)
        const outPromise = Promise.resolve().then(() => responder(gw.calls.length, input))
        async function* iterate() {
          const out = await outPromise
          if (out.throwError) throw out.throwError
          yield { index: 1, delta: out.text }
        }
        const result = outPromise.then((out) => {
          if (out.throwError) throw out.throwError
          return { text: out.text, chunks: 1, usage: null, model: 'openclaw', aborted: false, ms: 1 }
        })
        return { iterator: iterate(), result, cancel() {} }
      }
    }
    return gw
  }
  /** 默认应答：按 user 里的 [n] 行数回全 80/80 */
  function okResponder(callIndex, input) {
    const user = input.messages[1].content
    const n = (user.match(/^\[\d+\]/gm) || []).length
    const arr = []
    for (let i = 0; i < n; i += 1) {
      arr.push({
        idx: i,
        match_score: 80,
        platform_fit: 80,
        reason: '杭州婚纱摄影相关，可做外景选题',
        content_angle: '图文探店',
        lifecycle_advice: '明天发'
      })
    }
    return { text: JSON.stringify(arr) }
  }

  const project = await projects.createProject({ name: 'C12 光影摄影', industry: '摄影' })
  await business.upsertBusiness(project.id, {
    name: '光影婚纱摄影',
    city: '杭州',
    positioning: '轻奢外景纪实',
    tone: '亲切专业'
  })
  await watchlist.addWatch(project.id, '杭州婚纱', 'industry')

  const gateway = fakeGateway(okResponder)
  // 可变时钟：force 水位要求重评时刻严格晚于旧 scored_at（生产环境墙钟天然递增）
  const clock = { t: T0 }
  const manager = createHotScoreManager({
    database,
    contextEngine,
    gateway,
    logger: () => {},
    now: () => clock.t,
    analysisKeywords: async () => ['AI 工具', '大模型', '提示词工程']
  })
  const pid = project.id

  // ── S1 候选选取：近 7 天 board、默认按平台名次取前 5、日历/过期不入选、Context Pack 真入 prompt ──
  await r.check('S1', '懒评分候选：近7天 board、默认按平台名次前 5（limit 可放大）、日历/过期排除、资料真注入', async () => {
    const res = await manager.scoreBatch(pid, 'xiaohongshu')
    assertEq(res.scored, 5, '默认首批只评平台名次前 5')
    assertEq(res.failed, 0, '无坏条目')
    assertEq(res.total, 35, '候选总数 35（日历/8天前不计）')
    assertEq(res.remaining, 30, '剩 30 条待分析（其余点列表项「分析」）')
    assertEq(gateway.calls.length, 1, '模型只调一次')
    const user = gateway.calls[0].messages[1].content
    const listed = (user.match(/^\[\d+\] 标题：热点编号(\d+)/gm) || []).map((s) => Number(s.match(/热点编号(\d+)/)[1]))
    assertEq(listed.length, 5, 'user 列了 5 条')
    assertEq(listed.join(','), '0,1,2,3,4', '按平台名次取前 5（rank 1..5 → t00..t04）')
    assert(!user.includes('中秋节节点') && !user.includes('八天前热点'), '日历节点/过期热点不花评分钱')
    const sys = gateway.calls[0].messages[0].content
    assert(sys.includes('光影婚纱摄影'), 'system 注入商家资料（Context Pack 真打包）')
    assert(sys.includes('杭州婚纱'), 'system 含关注词')
  assert(sys.includes('商家资料关键词'), 'system 含资料分析关键词')
  assert(sys.includes('AI 工具'), '关键词内容要进 prompt')
    assert(sys.includes('小红书'), 'system 标明发布平台')
    assert(gateway.calls[0].temperature === 0.2, '低温求稳定 JSON')
    const rows = await listScores(pid, 'xiaohongshu')
    assertEq(rows.length, 5, 'project_hot_topics 落 5 行')
    const row = rows[0]
    assertEq(row.match_score, 80, 'match_score 落库')
    assertEq(row.scored_at, T0, 'scored_at 用注入时钟')
    assert(row.reason && row.reason.includes('杭州婚纱'), 'reason 落库')

    // 显式 limit 放大：把余下 30 条评完（自动化默认只 5；批量/续评能力仍在，供测试与未来批量入口）
    const bulk = await manager.scoreBatch(pid, 'xiaohongshu', { limit: 30 })
    assertEq(bulk.scored, 30, 'limit=30 评余下 30 条')
    assertEq(bulk.remaining, 0, '本视角全部评完')
    assertEq(gateway.calls.length, 2, '再调一次模型')
    // 对抗审查 应修-4：补回「入模编号顺序」覆盖——批量批同样按平台名次排序（名次优先，不按热度）
    const userBulk = gateway.calls[1].messages[1].content
    const listedBulk = (userBulk.match(/^\[\d+\] 标题：热点编号(\d+)/gm) || []).map((s) => Number(s.match(/热点编号(\d+)/)[1]))
    assertEq(listedBulk.length, 30, '批量批列 30 条')
    assertEq(
      listedBulk.join(','),
      Array.from({ length: 30 }, (_, i) => i + 5).join(','),
      '批量批入模编号按平台名次连续（名次优先）'
    )
  })

  // ── S2 TTL 短路：TTL 内再调零模型调用；今日建议即时返回（v1.34 不再自动续批） ──
  await r.check('S2', 'TTL 内再调零模型调用；今日建议返回', async () => {
    const second = await manager.scoreBatch(pid, 'xiaohongshu')
    assertEq(second.scored, 0, 'TTL 内无待评')
    assertEq(gateway.calls.length, 2, 'TTL 短路：不调模型')
    assert(second.suggestion, '返回今日建议')
    assertEq(second.suggestion.topicId, 't34', '80/80 平分看 heat，最高的 t34 主推')
    assertEq(second.suggestion.timing, '明天发', '时机用模型 lifecycle_advice')
  })

  // ── S3 force：无视 TTL，只重评平台名次前 5 ─────────────────────────────────
  await r.check('S3', '手动重新分析 force=true 只重评平台名次前 5（无视 24h TTL）', async () => {
    clock.t = T0 + 1000
    const res = await manager.scoreBatch(pid, 'xiaohongshu', { force: true })
    assertEq(res.forced, true, 'forced 标记')
    assertEq(res.scored, 5, 'force 只重评前 5（平台名次 1..5）')
    assertEq(res.remaining, 0, '其余已评分，不算待评')
    assertEq(gateway.calls.length, 3, 'TTL 内 force 仍调模型')
    const rows = await listScores(pid, 'xiaohongshu')
    assertEq(rows.length, 35, 'upsert 不产生重复行')
    assertEq(rows.filter((r) => r.scored_at === clock.t).length, 5, '只有前 5 条 scored_at 被刷新')
  })

  // ── S4 双平台隔离：小红书/抖音各评各的缓存，prompt 标明平台 ────────────────
  await r.check('S4', 'platform_fit 按平台分别评分缓存，行不串', async () => {
    const res = await manager.scoreBatch(pid, 'douyin', { limit: 30 })
    assertEq(res.scored, 30, '抖音首批 30（显式 limit）')
    assertEq(res.remaining, 5, '抖音剩 5')
    const sysDy = gateway.calls[3].messages[0].content
    assert(sysDy.includes('抖音'), '抖音批 prompt 标明抖音平台')
    const xhs = await listScores(pid, 'xiaohongshu')
    const dy = await listScores(pid, 'douyin')
    assertEq(xhs.length, 35, '小红书评分行不受影响')
    assertEq(dy.length, 30, '抖音独立 30 行（同热点两平台各一行）')
    assert(dy.every((row) => row.platform === 'douyin'), '抖音行 platform 正确')
  })

  // ── S5 部分失败：坏条目丢弃，成功条目照常落库 ──────────────────────────────
  await r.check('S5', '单条 idx 越界/分数非法/缺字段只计 failed，好条目照落', async () => {
    const p2 = (await projects.createProject({ name: 'C12 二号店', industry: '餐饮' })).id
    const gw5 = fakeGateway(() => ({
      text: JSON.stringify([
        { idx: 0, match_score: 80, platform_fit: 75, reason: 'ok0', content_angle: 'a', lifecycle_advice: 'b' },
        { idx: 9, match_score: 80, platform_fit: 80, reason: '越界 idx' },
        { idx: 1, match_score: 999, platform_fit: 80, reason: '分数越界' },
        { idx: 2, match_score: 80, reason: '缺 platform_fit' },
        { idx: 3, match_score: 70, platform_fit: 70, reason: '长'.repeat(300) }
      ])
    }))
    const m5 = createHotScoreManager({ database, contextEngine, gateway: gw5, logger: () => {}, now: () => T0, batchSize: 5 })
    const res = await m5.scoreBatch(p2, 'xiaohongshu')
    assertEq(res.scored, 2, '只落 idx0/3 两条')
    assertEq(res.failed, 3, '坏条目计 failed')
    assertEq(res.remaining, 33, '坏 3 条仍 stale：35-2=33（旧实现误报 30 会让前端提前 break）')
    const rows = await listScores(p2, 'xiaohongshu')
    assertEq(rows.length, 2, '库里正好 2 行')
    const longOne = rows.find((row) => row.match_score === 70)
    assert(longOne && longOne.reason.length === 200, 'reason 截断到 200 字')
  })

  // ── S6 整次失败：网关错误原样抛、零落库 ────────────────────────────────────
  await r.check('S6', 'OPENCLAW_NOT_READY 原样透传，无评分落库，不吞错不包装', async () => {
    const p3 = (await projects.createProject({ name: 'C12 三号店', industry: '摄影' })).id
    const codeError = new Error('gateway not ready')
    codeError.code = 'OPENCLAW_NOT_READY'
    const gw6 = fakeGateway(async () => ({ throwError: codeError }))
    const m6 = createHotScoreManager({ database, contextEngine, gateway: gw6, logger: () => {}, now: () => T0 })
    let caught = null
    try {
      await m6.scoreBatch(p3, 'xiaohongshu')
    } catch (e) {
      caught = e
    }
    assert(caught && caught.code === 'OPENCLAW_NOT_READY', '错误码透传（前端据此降级裸榜）')
    assertEq((await listScores(p3, 'xiaohongshu')).length, 0, '整次失败零落库')
  })

  // ── S7 垃圾 JSON：VALIDATION_ERROR（reason=score-unparsable） ──────────────
  await r.check('S7', '模型不返回 JSON 数组时抛 VALIDATION_ERROR', async () => {
    const p4 = (await projects.createProject({ name: 'C12 四号店', industry: '摄影' })).id
    const gw7 = fakeGateway(() => ({ text: '我不会输出 JSON，今天天气不错' }))
    const m7 = createHotScoreManager({ database, contextEngine, gateway: gw7, logger: () => {}, now: () => T0 })
    let caught = null
    try {
      await m7.scoreBatch(p4, 'xiaohongshu')
    } catch (e) {
      caught = e
    }
    assert(caught && caught.code === 'VALIDATION_ERROR', '校验错误码')
    assertEq(caught.details && caught.details.reason, 'score-unparsable', 'details.reason 固定')
  })

  // ── S15 接线锁：main.ts 真注入分析关键词（剥注释，注释不能冒充）──
  await r.check('S15', '热线关键词接线锁：main.ts 注入 setAnalysisKeywords（剥注释）', async () => {
    const src = readFileSync('plugins/marketing/main.ts', 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
    assert(/marketing\.hotScore\.setAnalysisKeywords\(async/.test(src), 'main 要真的注入关键词读取器')
    assert(/analysisStore\.list\(projectId\)/.test(src), '关键词来自分析存储（不是写死示例）')
    assert(/record\.docType === 'character'/.test(src), '角色类关键词要排除（与内容生成同口径）')
    return 'main 接线存在 ✓'
  })

  // ── S8 纯函数 ──────────────────────────────────────────────────────────────
  await r.check('S8', '四档阈值/分数清洗/JSON 容错/时机兜底（纯函数）', () => {
    assertEq(TIER_HOT_MIN, 70, 'hot 阈值 70')
    assertEq(TIER_WATCH_MIN, 40, 'watch/skip 界 40')
    assertEq(scoreTier(70, 70), 'hot', '双门槛 70/70')
    assertEq(scoreTier(70, 69), 'watch', '高相关低适配不进 hot')
    assertEq(scoreTier(90, 39), 'watch', '任一 40-69 即 watch')
    assertEq(scoreTier(39, 39), 'skip', '双低 skip')
    assertEq(scoreTier(null, 80), 'pending', '缺分待分析')
    assertEq(coerceScore('85'), 85, '数字字符串')
    assertEq(coerceScore(85.4), 85, '四舍五入')
    assertEq(coerceScore(101), null, '越界丢弃')
    assertEq(coerceScore('abc'), null, '非数丢弃')

    const good = '[{"idx":0,"match_score":80,"platform_fit":75}]'
    const noisy = '好的，结果如下：' + good + ' 以上'
    assertEq(parseScoreItems(noisy, 5).items.length, 1, '容忍解释文字夹 JSON 数组')
    const dup = '[{"idx":0,"match_score":1,"platform_fit":1},{"idx":0,"match_score":2,"platform_fit":2}]'
    const dupParsed = parseScoreItems(dup, 5)
    assertEq(dupParsed.items.length, 1, '重复 idx 只取第一条')
    assertEq(dupParsed.failed, 1, '重复 idx 计 failed')
    let badJson = null
    try {
      parseScoreItems('[{', 5)
    } catch (e) {
      badJson = e
    }
    assert(badJson && badJson.code === 'VALIDATION_ERROR', '坏 JSON 抛错')
    assertEq(extractJsonArray('no array here'), null, '无数组返回 null')

    assert(timingFor('明天晚上发', 'peak') === '明天晚上发', '模型 advice 优先')
    assert(timingFor(null, 'rising').includes('24 小时'), 'rising 本地兜底')
    assert(timingFor(null, 'long_tail').includes('尽快'), 'long_tail 本地兜底')
  })

  // ── S9 今日建议：双门槛 + 平分看 heat + 24h 窗 + 排除日历 ─────────────────
  await r.check('S9', 'pickTodaySuggestion：窗口/门槛/排序/日历排除/宁缺毋滥', () => {
    const score = (m, f) => ({
      project_id: 'p', topic_id: 'x', platform: 'xiaohongshu',
      match_score: m, platform_fit: f, reason: 'r', content_angle: null, lifecycle_advice: null, scored_at: T0
    })
    const mk = (id, m, f, lastSeen, heat, origin = 'board') => ({
      id, source_platform: 'toutiao', source: 's', origin, title: id, url: null, fingerprint: id,
      heat, rank: 1, lifecycle: null, first_seen_at: lastSeen, last_seen_at: lastSeen,
      score: m === null ? null : score(m, f)
    })
    const topics = [
      mk('watch1', 70, 69, T0, 100),
      mk('old', 90, 90, T0 - 25 * HOUR, 9999),
      mk('cal', 95, 95, T0, 8888, 'calendar'),
      mk('hotA', 80, 80, T0, 200),
      mk('hotB', 90, 70, T0, 100),
      mk('pending', null, null, T0, 50)
    ]
    assertEq(pickTodaySuggestion(topics, T0)?.topicId, 'hotA', 'old 出窗、cal 排除；hotA/hotB 平分 160 看 heat')
    const onlyWatch = [mk('w', 50, 50, T0, 1)]
    assertEq(pickTodaySuggestion(onlyWatch, T0), null, '无 hot 档不硬凑建议')
  })

  // ── S10 静态契约：通道 / 模块边界 / 表不加列 / 双端阈值 / 护栏 ─────────────
  await r.check('S10', 'score 通道两处一致；hotManager 不碰 AI；表不加列；UI 四档+建议+窗口', () => {
    const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
    const ipcSrc = read('plugins/marketing/main/ipc/hot.ts')
    const preloadSrc = read('electron/preload/index.ts')
    for (const src of [ipcSrc, preloadSrc]) {
      assert(src.includes('marketing:hot:score'), '通道 marketing:hot:score：' + (src === ipcSrc ? 'ipc' : 'preload'))
    }
    // v1.34：采集排班设置通道（间隔 + 休眠窗）两处一致
    for (const src of [ipcSrc, preloadSrc]) {
      assert(src.includes('marketing:hot:settings:save'), '设置通道 marketing:hot:settings:save：' + (src === ipcSrc ? 'ipc' : 'preload'))
    }
    const hotMgrSrc = read(mkSrc('hotManager.ts'))
    for (const token of ['isHotFetchDue', 'normalizeHotSchedule', 'HOT_WAKE_GRACE_MS', 'HOT_SCHEDULE_CONFIG_KEY']) {
      assert(hotMgrSrc.includes(token), 'hotManager 含排班纯函数/键：' + token)
    }
    const mainSrc = readFileSync(join(repoRoot, 'plugins', 'marketing', 'main.ts'), 'utf8')
    // 排班键唯一真源：main.ts 读域层常量，不自己写 'hotSchedule' 字面量（否则与 IPC 常量漂移会静默失效）
    assert(mainSrc.includes('getSchedule'), 'main.ts 注入排班 getter（按次读取）')
    assert(mainSrc.includes('HOT_SCHEDULE_CONFIG_KEY'), 'main.ts 排班键引用共享常量')
    assert(!/config\?\.get\('hotSchedule'\)/.test(mainSrc), 'main.ts 不硬编码 hotSchedule 字面量')
    const mgrSrc = read(mkSrc('hotScoreManager.ts'))
    assert(!/from 'electron'/.test(mgrSrc), 'scoreManager 不 import electron')
    assert(!/globalThis[.]fetch|child_process|INSERT INTO|prepare[(]/.test(mgrSrc), 'scoreManager 不发裸 HTTP/不 spawn/不直写 SQL')
    assert(mgrSrc.includes('createChatStream') && mgrSrc.includes('hot-score-'), '评分走 SSE 独立会话（防 120s 整体超时、不污染 Advisor 历史）')
    assert(mgrSrc.includes('资料不足') && mgrSrc.includes('JSON 数组'), '事实护栏 + JSON 契约在 prompt')
    assert(mgrSrc.includes("origin !== 'calendar'"), '日历节点不评分')
    const hotSrc = read(mkSrc('hotManager.ts'))
    assert(!hotSrc.includes('gatewayClient') && !hotSrc.includes('createChatStream'), '边界：hotManager 源码不引用 Gateway（采集独立于 AI）')

    // 4.0 合并：营销域 11 表 schema 独立在 db-worker-marketing.mjs（work 的 db-worker.mjs 只有 8 表）
    const workerSrc = read('resources/database/db-worker-marketing.mjs')
    const columnsBlock = workerSrc.match(/project_hot_topics:[\s\S]*?columns:[\s\S]*?\[([\s\S]*?)\]/)
    assert(columnsBlock, 'worker 含 project_hot_topics 定义')
    const colCount = (columnsBlock[1].match(/'/g) || []).length / 2
    assertEq(colCount, 9, '12 不加列（仍是 02 封板的 9 列）')

    const storeSrc = read('plugins/marketing/ui/store.ts')
    for (const token of ['runHotScoring', 'hotSuggestion', 'hotScoring', 'hotScoreProgress', 'hotScoreError']) {
      assert(storeSrc.includes(token), 'store 含 ' + token)
    }
    assert(storeSrc.includes('attempt < 2') && storeSrc.includes('delay(3000)'), '单批失败退让 3s 补试一次（真网间歇空闲超时自愈）')
    assert(storeSrc.includes('analyzeHotTopic') && storeSrc.includes('topicId'), 'v1.34：列表项单条分析入口在 store（topicId 透传）')
    const viewSrc = read('plugins/marketing/ui/pages/HotCenter.vue')
    for (const label of ['值得跟', '观察', '不建议', '待分析', '今日建议', '重新分析']) {
      assert(viewSrc.includes(label), '视图含「' + label + '」')
    }
    assert(viewSrc.includes('m >= 70 && f >= 70') && viewSrc.includes('m < 40 && f < 40'), '视图阈值与后端 70/40 双端一致')
    assert(viewSrc.includes('近 3 天') && viewSrc.includes('近 7 天'), '时间窗 24h/3d/7d 可切')
    assert(viewSrc.includes('AI 只评近 7 天在榜热点'), '明示评分窗独立于展示窗')
    assert(viewSrc.includes('windowHours'), '视图 windowHours 透传 listRadar')

    // 复审 6/8：分页/排序单一真相 hotShared
    const sharedSrc = read(mkSrc('hotShared.ts'))
    assert(sharedSrc.includes('listAllRows') && sharedSrc.includes('compareHeatRank'), 'hotShared 导出分页/排序共用件')
    assert(sharedSrc.includes('compareRankHeat'), 'v1.34 选批排序（平台名次优先）单一真相')
    assert(mgrSrc.includes("from './hotShared'") && hotSrc.includes("from './hotShared'"), '两个 manager 都 import hotShared')
    assert(!mgrSrc.includes('private async listAllRows'), 'scoreManager 不再私藏分页实现')
    // v1.34：默认前 5 / 单条 topicId / force 只重评前 5；force 水位与续批循环退役
    assert(mgrSrc.includes('DEFAULT_SCORE_LIMIT'), 'v1.34 默认分析条数常量（5）')
    assert(mgrSrc.includes('compareRankHeat') && mgrSrc.includes('topicId'), '按平台名次选批 + 单条分析入口')
    assert(!mgrSrc.includes('forceWatermarks'), 'force 水位退役（重新分析只重评前 5，不再靠水位续批）')
    assert(mgrSrc.includes('cacheTtlMs') && mgrSrc.includes('Promise.all'), '短 TTL 缓存 + 批量并发 upsert')
    assert(storeSrc.includes('getWindowHours'), '评分完成按当前时间窗重载榜单')
    assert(viewSrc.includes('remainingHint') && viewSrc.includes('点条目「分析」继续'), 'v1.34 未分析余量提示（其余点条目分析）')
    assert(viewSrc.includes('visibleCounts.value = {}') && viewSrc.includes('loadMore'), 'v1.34 分组加载更多（不再一次性展开全部）')
    assert(viewSrc.includes('sourceRankBadges') && viewSrc.includes('平台名次'), 'v1.34 顺序号 + 平台名次双展示')
    for (const token of ['analyzeTopic', 'loadHotSettings', 'saveHotSettings', '采集设置']) {
      assert(viewSrc.includes(token), '视图含 v1.34 token：' + token)
    }
    assert(viewSrc.includes('a.rank ?? 9999'), '前端排序兜底口径含 rank（复审 8）')
    assert(viewSrc.includes('cmpRankHeat'), '待分析组按平台名次排序（与后端同口径）')
  })

  // ── S12 v1.34：重新分析只重评平台名次前 5；不再自动续批 ─────────────────────
  await r.check('S12', 'force 只重评平台名次前 5；其余 TTL 内旧分保持不动、零续批', async () => {
    const p12 = (await projects.createProject({ name: 'C12 十二号店', industry: '餐饮' })).id
    // 预置 35 条「1 小时前评过」的旧评分（TTL 24h 内，非 force 调用本不会重评）
    for (let i = 0; i < 35; i += 1) {
      await database.request('project_hot_topics.upsert', {
        data: {
          project_id: p12,
          topic_id: 't' + String(i).padStart(2, '0'),
          platform: 'xiaohongshu',
          match_score: 55,
          platform_fit: 55,
          reason: '旧评分',
          content_angle: null,
          lifecycle_advice: null,
          scored_at: T0 - HOUR
        }
      })
    }
    const gw12 = fakeGateway(okResponder)
    const clock12 = { t: T0 }
    const m12 = createHotScoreManager({
      database,
      contextEngine,
      gateway: gw12,
      logger: () => {},
      now: () => clock12.t,
      cacheTtlMs: 0
    })
    const first = await m12.scoreBatch(p12, 'xiaohongshu', { force: true })
    assertEq(first.scored, 5, 'force 只重评平台名次前 5')
    assertEq(first.remaining, 0, '其余 TTL 内不算待评（不再靠水位续批）')
    assertEq(gw12.calls.length, 1, '只调一次模型')
    const firstUser = gw12.calls[0].messages[1].content
    for (const id of [0, 1, 2, 3, 4]) {
      assert(firstUser.includes('热点编号' + id), '前 5 = 平台名次 1..5（含 t0' + id + '）')
    }
    const rows = await listScores(p12, 'xiaohongshu')
    assertEq(rows.length, 35, 'upsert 不产生重复行')
    assertEq(rows.filter((row) => row.scored_at === T0).length, 5, '只有前 5 条 scored_at 刷新')
    assertEq(rows.filter((row) => row.match_score === 55).length, 30, '其余 30 条旧分保持不动')
    // 非 force：无待评 → 零模型调用
    const second = await m12.scoreBatch(p12, 'xiaohongshu')
    assertEq(second.scored, 0, 'TTL 内无待评不花钱')
    assertEq(gw12.calls.length, 1, '零模型调用')
  })

  // ── S13 漏回/非法条目计入 remaining：续批补评，好条目不重复花钱（复审 3） ──────
  await r.check('S13', '首批漏回 3 条时 remaining=8，续批只补 8 条，27 好条目不重评', async () => {
    const p13 = (await projects.createProject({ name: 'C12 十三号店', industry: '餐饮' })).id
    let modelCalls = 0
    const gw13 = fakeGateway((callIndex, input) => {
      modelCalls += 1
      if (modelCalls === 1) {
        const user = input.messages[1].content
        const n = (user.match(/^\[\d+\]/gm) || []).length
        assertEq(n, 30, '首批 30 条')
        const arr = []
        for (let i = 0; i < n; i += 1) {
          // 故意漏回 idx 0/7/29（批内平台名次序对应 t00/t07/t29）
          if (i === 0 || i === 7 || i === 29) continue
          arr.push({ idx: i, match_score: 80, platform_fit: 80, reason: 'ok', content_angle: '图文', lifecycle_advice: '尽快' })
        }
        return { text: JSON.stringify(arr) }
      }
      return okResponder(callIndex, input)
    })
    const m13 = createHotScoreManager({
      database,
      contextEngine,
      gateway: gw13,
      logger: () => {},
      now: () => T0,
      cacheTtlMs: 0
    })
    const first = await m13.scoreBatch(p13, 'xiaohongshu', { limit: 30 })
    assertEq(first.scored, 27, '首批成功 27 条')
    assertEq(first.failed, 0, '整包合法：漏回不计 failed，但也不能算完成')
    assertEq(first.remaining, 8, '3 漏回 + 5 未入批 = 8')
    assertEq((await listScores(p13, 'xiaohongshu')).length, 27, '落库 27 行')

    const second = await m13.scoreBatch(p13, 'xiaohongshu', { limit: 30 })
    assertEq(second.scored, 8, '再点/再调补完 8 条')
    assertEq(second.remaining, 0, '本视角全部评完')
    assertEq(modelCalls, 2, '正好两次模型调用')
    assertEq((await listScores(p13, 'xiaohongshu')).length, 35, '合计 35 行无重复')
    const ids = [...gw13.calls[1].messages[1].content.matchAll(/^\[\d+\] 标题：热点编号(\d+)/gm)].map(
      (m) => Number(m[1])
    )
    assertEq(
      ids.slice().sort((a, b) => a - b).join(','),
      '0,7,29,30,31,32,33,34',
      '补评只含漏回 3 条 + 未入批 5 条，27 条好条目不重复评分'
    )
  })

  // ── S14 短 TTL 缓存：同 pid|平台续批只构建一次 Pack，过期重建（复审 7） ────────
  await r.check('S14', '热点表/Context Pack 60s 内跨批复用；评分不缓存；TTL 过期后重建', async () => {
    const p14 = (await projects.createProject({ name: 'C12 十四号店', industry: '餐饮' })).id
    let builds = 0
    const rawBuild = contextEngine.buildContextPack.bind(contextEngine)
    const countingEngine = {
      buildContextPack: (...args) => {
        builds += 1
        return rawBuild(...args)
      }
    }
    const gw14 = fakeGateway(okResponder)
    const clock14 = { t: T0 }
    const m14 = createHotScoreManager({
      database,
      contextEngine: countingEngine,
      gateway: gw14,
      logger: () => {},
      now: () => clock14.t
    })
    const first = await m14.scoreBatch(p14, 'xiaohongshu', { limit: 30 })
    assertEq(first.scored, 30, '首批 30（显式 limit）')
    // v1.35：自动入口只盯名次前 5 窗口（已评过 → 零调用），这里用显式 limit 走批量补评，
    // 继续验证「跨批复用 Pack、评分结果不缓存」这条缓存契约。
    const second = await m14.scoreBatch(p14, 'xiaohongshu', { limit: 5 })
    assertEq(second.scored, 5, '显式 limit=5 批量补完余量')
    assertEq(builds, 1, '两次只构建 1 次 Context Pack')
    assertEq(gw14.calls.length, 2, '模型仍调两次（评分结果不缓存）')
    clock14.t = T0 + 61_000
    const third = await m14.scoreBatch(p14, 'xiaohongshu', { force: true })
    assertEq(third.scored, 5, 'force 默认只重评前 5')
    assertEq(builds, 2, '缓存过期后重建 Pack')
    // 对抗审查 应修-4：force 在显式 limit 下也受 batchSize 上限约束（补回被 v1.34 改写删掉的覆盖）
    const wide = await m14.scoreBatch(p14, 'xiaohongshu', { force: true, limit: 30 })
    assertEq(wide.scored, 30, 'force + limit=30 重评 30 条（batchSize 上限 30）')
    assertEq(gw14.calls.length, 4, 'force 重评仍每次调用模型')
  })

  // ── S11 接缝：评分写库 → hotManager.listRadar LEFT 关联 + 时间窗 + project/平台隔离 ──
  await r.check('S11', '评分后 listRadar 读到分数；窗口 24/72/168 边界；project 与平台隔离；增量只评新条', async () => {
    const radarOnly = createHotManager({
      database,
      collectorScriptPath: join(repoRoot, 'resources', 'collector', 'index.mjs'),
      nodePath,
      logger: () => {},
      now: () => T0
    })
    // 新插一条 4 天前的热点：24h/72h 窗不可见、168h 窗可见，且尚未评分
    await seedTopic({ id: 't4d', title: '四天前热点', heat: 50, rank: 50, lastSeen: T0 - 4 * DAY })

    const v24 = await radarOnly.listRadar(pid, { platform: 'xiaohongshu', skipCollect: true, windowHours: 24 })
    assertEq(v24.board.length, 35, '24h 窗 35 条 board')
    assertEq(v24.calendar.length, 1, '日历 1 条')
    assert(v24.board.every((t) => t.score && t.score.match_score === 80), 'xhs 35 条都带上评分（LEFT 接缝）')
    assertEq(v24.calendar[0].score, null, '日历节点无评分')
    assert(!v24.board.some((t) => t.id === 't4d'), '4 天前热点不在 24h 窗')

    const v72 = await radarOnly.listRadar(pid, { platform: 'xiaohongshu', skipCollect: true, windowHours: 72 })
    assertEq(v72.board.length, 35, '72h 窗仍 35 条（4 天前不进）')

    const v168 = await radarOnly.listRadar(pid, { platform: 'xiaohongshu', skipCollect: true, windowHours: 168 })
    assertEq(v168.board.length, 36, '168h 窗 36 条')
    const t4dView = v168.board.find((t) => t.id === 't4d')
    assert(t4dView && t4dView.score === null, '新热点尚未评分，视图 score=null（待分析）')

    // 增量评分：35 条已评，只有 t4d 是 pending → 显式 limit 的批量补评只评 1 条、零重复花钱。
    // （v1.35：自动入口只盯「名次前 5」窗口，t4d 名次 50 不会被自动评；这里用显式 limit 走批量补评路径。）
    // 用 cacheTtlMs:0 的 manager：采集期缓存为秒级优化，新热点落库后必须能被无缓存路径读到
    const scoreFresh = createHotScoreManager({
      database,
      contextEngine,
      gateway,
      logger: () => {},
      now: () => T0,
      cacheTtlMs: 0
    })
    const inc = await scoreFresh.scoreBatch(pid, 'xiaohongshu', { limit: 5 })
    assertEq(inc.scored, 1, '只评新出现的 t4d')
    assertEq(inc.total, 36, '候选总数随在榜热点增长')
    assertEq(inc.remaining, 0, '无剩余')
    const v168b = await radarOnly.listRadar(pid, { platform: 'xiaohongshu', skipCollect: true, windowHours: 168 })
    const t4dAfter = v168b.board.find((t) => t.id === 't4d')
    assert(t4dAfter && t4dAfter.score && t4dAfter.score.match_score === 80, '重读后 t4d 分数可见')

    // project 隔离：另一个 project 的 LEFT 关联读不到 pid 的评分
    const other = await projects.createProject({ name: 'C12 隔壁店', industry: '餐饮' })
    const vOther = await radarOnly.listRadar(other.id, { platform: 'xiaohongshu', skipCollect: true })
    assert(vOther.board.every((t) => t.score === null), '别的商家看不到 pid 的评分')

    // 平台隔离：抖音只续评过首批 30（平台名次 1..30 → t00..t29），t30..t34 仍 null
    const vDy = await radarOnly.listRadar(pid, { platform: 'douyin', skipCollect: true })
    const scoredDy = vDy.board.filter((t) => t.score !== null).length
    assertEq(scoredDy, 30, '抖音视角只关联 30 条抖音评分')
    assert(vDy.board.find((t) => t.id === 't34').score === null, '未入批的低名次条目待分析（点条目再评）')
  })

  // ── S16 AI 聚类：先等网关、分组合法性、同平台拆分、缓存不重复调模型 ─────────
  await r.check('S16', 'AI 聚类：先等网关再调模型、同事件分组、同平台拆分、缓存命中', async () => {
    const now = T0
    const row = (id, platform, title) => ({
      id, source_platform: platform, source: platform + '-web', origin: 'board', title, url: null,
      fingerprint: id, heat: 100, rank: 1, lifecycle: 'new', first_seen_at: now, last_seen_at: now
    })
    const rows = [
      row('ca', 'toutiao', '金正恩将访华'),
      row('cb', 'baidu', '金正恩将访华'),
      row('cc', 'bilibili', 'B站独有视频')
    ]
    const meta = new Map()
    const fakeDb = {
      metaGet: async (key) => meta.get(key) ?? null,
      metaSet: async (key, value) => {
        meta.set(key, value)
        return { changes: 1 }
      },
      request: async () => {
        throw new Error('S16 不应访问业务表')
      }
    }
    const order = []
    const gw = {
      async ensureReady() {
        order.push('ready')
        return { ready: true, port: 1, baseUrl: 'http://127.0.0.1:1', endpointsEnabled: true, lastError: null }
      },
      async chat() {
        order.push('chat')
        return { text: '```json\n[[0,1],[2]]\n```', chunks: 1, usage: null, model: null, aborted: false, ms: 1 }
      }
    }
    const clusterer = createHotEventClusterer({ database: fakeDb, gateway: gw, now: () => now })
    const map = await clusterer.cluster(rows)
    assertEq(map.get('ca'), map.get('cb'), '同事件跨平台同 key')
    assert(map.get('cc') !== map.get('ca'), '不同事件不同 key')
    assertEq(order.join(','), 'ready,chat', '先等网关就绪，再调用分析')
    assert(meta.size === 1, '聚类结果落 app_meta')
    await clusterer.cluster(rows)
    assertEq(order.join(','), 'ready,chat', '缓存命中不重复调模型')

    // v1.34：新增行只送缺映射的这一行（评分默认前 5，聚类输入同步收敛），旧映射合并保留
    const extra = row('cd', 'zhihu', '新增热点')
    const merged = await clusterer.cluster([...rows, extra])
    assertEq(order.join(','), 'ready,chat,ready,chat', '只为缺映射的新行再调一次模型（调用前仍等网关就绪）')
    assert(merged.get('ca') === merged.get('cb'), '旧映射保留（ca/cb 仍同 key）')
    assert(!!merged.get('cd'), '新行补上映射')
    assertEq(new Set(merged.values()).size, 3, '旧 2 个事件 + 新增 1 个事件')
    const persisted = JSON.parse(meta.get('hot.event_clusters'))
    assertEq(Object.keys(persisted.byTopic).length, 4, '合并写回：4 行映射都在 app_meta')

    // 对抗审查 应修-1：超 60min TTL 后再聚类，写回仍必须发生在持久化旧映射上（合并，不能被本批覆盖）。
    // 旧实现把「base 是否复用」和 TTL 绑死，超 TTL 时 base=null → 只写本批 → 其它行映射丢失。
    const clockTtl = { t: T0 }
    const metaTtl = new Map()
    const fakeDbTtl = {
      metaGet: async (key) => metaTtl.get(key) ?? null,
      metaSet: async (key, value) => {
        metaTtl.set(key, value)
        return { changes: 1 }
      },
      request: async () => {
        throw new Error('S16 TTL 段不应访问业务表')
      }
    }
    const ttlChatCalls = []
    const gwTtl = {
      async ensureReady() {
        return { ready: true, port: 1, baseUrl: 'http://127.0.0.1:1', endpointsEnabled: true, lastError: null }
      },
      async chat(input) {
        ttlChatCalls.push(input)
        return { text: '[[0],[1],[2]]', chunks: 1, usage: null, model: null, aborted: false, ms: 1 }
      }
    }
    const ttlClusterer = createHotEventClusterer({
      database: fakeDbTtl,
      gateway: gwTtl,
      now: () => clockTtl.t,
      cacheTtlMs: 60 * 60 * 1000
    })
    await ttlClusterer.cluster([row('ta', 'toutiao', '事件甲'), row('tb', 'baidu', '事件乙'), row('tc', 'zhihu', '事件丙')])
    const firstPersisted = JSON.parse(metaTtl.get('hot.event_clusters'))
    assertEq(Object.keys(firstPersisted.byTopic).length, 3, '首批 3 行映射落盘')
    clockTtl.t = T0 + 61 * 60 * 1000
    // 第二轮榜单只剩 ta/tb：旧实现超 TTL 后 base=null，会把 tc 的映射覆盖掉；正确行为是合并保留
    const afterTtl = await ttlClusterer.cluster([row('ta', 'toutiao', '事件甲'), row('tb', 'baidu', '事件乙')])
    assertEq(ttlChatCalls.length, 2, '超 TTL 后重新聚类（缓存不再短路）')
    const persistedTtl = JSON.parse(metaTtl.get('hot.event_clusters')).byTopic
    assertEq(Object.keys(persistedTtl).length, 3, '超 TTL 重聚后旧映射仍在（写回在旧映射上合并，未被本批覆盖）')
    assertEq(typeof persistedTtl.tc, 'string', '不在本轮榜单的 tc 映射也保留（跨源聚合不丢历史事件）')
    assert(afterTtl.get('ta') === persistedTtl.ta, '返回的映射与落盘一致')

    // 对抗审查 应修-2：映射上限可注入；淘汰先删「已落榜」的行，不先删仍在榜的活跃行（否则同事件被拆散）。
    // 夹具：先 3 行在榜（o1/o2/o3），上限 5；下一轮列表只剩 o1/o3 + 新 3 行 → 应删 o2（不在榜），保留 o1。
    const capMeta = new Map()
    const fakeDbCap = {
      metaGet: async (key) => capMeta.get(key) ?? null,
      metaSet: async (key, value) => {
        capMeta.set(key, value)
        return { changes: 1 }
      },
      request: async () => {
        throw new Error('S16 上限段不应访问业务表')
      }
    }
    const gwCap = {
      async ensureReady() {
        return { ready: true, port: 1, baseUrl: 'http://127.0.0.1:1', endpointsEnabled: true, lastError: null }
      },
      async chat() {
        return { text: '[[0],[1],[2],[3],[4],[5]]', chunks: 1, usage: null, model: null, aborted: false, ms: 1 }
      }
    }
    const capClusterer = createHotEventClusterer({
      database: fakeDbCap,
      gateway: gwCap,
      now: () => T0,
      clusterMapMax: 5
    })
    await capClusterer.cluster([row('o1', 'toutiao', '旧一'), row('o2', 'baidu', '旧二'), row('o3', 'bilibili', '旧三')])
    const capMap = await capClusterer.cluster([
      row('o1', 'toutiao', '旧一'),
      row('o3', 'bilibili', '旧三'),
      row('n1', 'zhihu', '新一'),
      row('n2', 'douyin', '新二'),
      row('n3', 'xiaohongshu', '新三')
    ])
    const persistedCap = JSON.parse(capMeta.get('hot.event_clusters')).byTopic
    assertEq(Object.keys(persistedCap).length, 5, '映射上限生效（6 行 → 5）')
    assertEq(typeof persistedCap.o1, 'string', '仍在榜的 o1 映射保留（不按首次插入序淘汰活跃行）')
    assert(typeof persistedCap.o2 === 'undefined', '已落榜的 o2 先被淘汰')
    assert(!!capMap.get('o1'), '返回映射包含活跃行 o1')

    // 纯函数：越界/重复/非数字编号丢弃；同平台多条被拆开（不破坏同源去重口径）
    assertEq(JSON.stringify(parseEventGroups('xx [[0,1],[2,99],[1]] yy', 3)), '[[0,1],[2]]', '模型分组解析容错')
    assertEq(JSON.stringify(parseEventGroups('[[null,5],[true,2],["",1]]', 3)), '[[2],[1]]', 'null/true/字符串编号丢弃，只保留合法数字')
    const split = normalizeEventGroups(
      [row('da', 'toutiao', '某事件A'), row('db', 'toutiao', '某事件B'), row('dc', 'baidu', '某事件A')],
      [[0, 1, 2]]
    )
    assert(split.get('dc') === split.get('da'), '跨平台同事件同 key（组内每个平台取一条）')
    assert(split.get('db') !== split.get('da'), '同平台多余条目不被 AI 合成同一事件')
  })

  // ── S17 评分按事件只评一次：一个代表入模、分数回写全部平台成员 ─────────────
  await r.check('S17', '评分按事件只评一次：同事件一个代表入模，分数回写全部成员', async () => {
    const p16 = await projects.createProject({ name: 'C12 事件评分店', industry: '摄影' })
    // 真跨平台同事件：toutiao + baidu 各一行（不是同一 source_platform）
    await seedTopic({ id: 'ev-a', source_platform: 'toutiao', source: 'toutiao-web', title: '摄影棚开业活动', heat: 5000, rank: 1, lastSeen: T0 - HOUR })
    await seedTopic({ id: 'ev-b', source_platform: 'baidu', source: 'baidu-web', title: '摄影棚开业活动百度热搜', heat: 4900, rank: 1, lastSeen: T0 - HOUR })
    const all = await database.request('hot_topics.list', { limit: 5000 })
    const board = (Array.isArray(all) ? all : []).filter(
      (t) => t.origin !== 'calendar' && Number(t.last_seen_at) >= T0 - 7 * DAY
    )
    const map = new Map(board.map((t) => [t.id, 'row:' + t.id]))
    map.set('ev-a', 'ev:dup')
    map.set('ev-b', 'ev:dup')
    const order = []
    const calls = []
    let streamCalls = 0
    const gw = {
      async ensureReady() {
        order.push('ready')
        return { ready: true, port: 1, baseUrl: 'http://127.0.0.1:1', endpointsEnabled: true, lastError: null }
      },
      createChatStream(input) {
        calls.push(input)
        streamCalls += 1
        order.push('stream')
        const items = [{ idx: 0 }, { idx: 1 }, { idx: 2 }].map(({ idx }) => ({
          idx, match_score: 80, platform_fit: 80, reason: '事件评分', content_angle: '图文', lifecycle_advice: '明天发'
        }))
        const text = JSON.stringify(items)
        async function* iterate() {
          yield { index: 1, delta: text }
        }
        return {
          iterator: iterate(),
          result: Promise.resolve({ text, chunks: 1, usage: null, model: 'openclaw', aborted: false, ms: 1 }),
          cancel() {}
        }
      }
    }
    const m16 = createHotScoreManager({
      database,
      contextEngine,
      gateway: gw,
      clusterer: { cluster: async () => map },
      logger: () => {},
      now: () => T0,
      batchSize: 3,
      cacheTtlMs: 0
    })
    const res = await m16.scoreBatch(p16.id, 'xiaohongshu', { limit: 3 })
    assertEq(streamCalls, 1, '同事件只调一次模型')
    assertEq(order[0], 'ready', '先等网关就绪')
    assert(order.join(',').startsWith('ready,stream'), '就绪完成后才发起评分')
    assertEq(res.scored, 3, '前 3 行 → 2 个事件组，回写 3 行（ev-a+ev-b 一组）')
    assertEq(res.total, board.length, '候选行数 = 当前 7 天 board 行数')
    assertEq(res.remaining, board.length - 3, '剩余行数按真实候选数扣减')
    const user = calls[0]?.messages?.[1]?.content ?? ''
    assert(user.includes('摄影棚开业活动') && user.includes('热点编号0'), '前 3 行里的代表事件入模')
    assert(!user.includes('百度热搜'), '同事件非代表行（百度标题）不再单独入模')
    const scores = await listScores(p16.id, 'xiaohongshu')
    const evA = scores.find((s) => s.topic_id === 'ev-a')
    const evB = scores.find((s) => s.topic_id === 'ev-b')
    assert(evA && evB && evA.match_score === 80 && evB.match_score === 80, '跨平台同事件两行都回写分数')
    const rows = await database.request('hot_topics.list', { where: { id: 'ev-a' }, limit: 1 })
    const rowsB = await database.request('hot_topics.list', { where: { id: 'ev-b' }, limit: 1 })
    assertEq(rows?.[0]?.source_platform, 'toutiao', 'ev-a 是头条行')
    assertEq(rowsB?.[0]?.source_platform, 'baidu', 'ev-b 是百度行（真跨平台）')
    await database.request('hot_topics.delete', { keys: { id: 'ev-a' } })
    await database.request('hot_topics.delete', { keys: { id: 'ev-b' } })
  })

  // ── S18 网关未就绪：先等待/失败，绝不硬调评分模型 ──────────────────────────
  await r.check('S18', '网关未就绪：等待后失败，不调用评分模型', async () => {
    const p17 = await projects.createProject({ name: 'C12 未就绪店', industry: '餐饮' })
    let streamCalls = 0
    const notReady = new Error('gateway not ready')
    notReady.code = 'OPENCLAW_NOT_READY'
    const gw = {
      async ensureReady() {
        throw notReady
      },
      createChatStream() {
        streamCalls += 1
        throw new Error('不应调用')
      }
    }
    const m17 = createHotScoreManager({
      database,
      contextEngine,
      gateway: gw,
      logger: () => {},
      now: () => T0,
      batchSize: 3,
      cacheTtlMs: 0
    })
    let caught = null
    try {
      await m17.scoreBatch(p17.id, 'xiaohongshu')
    } catch (e) {
      caught = e
    }
    assertEq(caught?.code, 'OPENCLAW_NOT_READY', '未就绪错误透传')
    assertEq(streamCalls, 0, '未就绪时零模型调用')
  })

  // ── S19 聚类阶段网关未就绪：错误必须重抛，不能吞掉后硬发评分流 ─────────────
  await r.check('S19', '聚类阶段网关未就绪：重抛且不创建评分流', async () => {
    const p18 = await projects.createProject({ name: 'C12 聚类掉线店', industry: '餐饮' })
    let streamCalls = 0
    const notReady = new Error('gateway down during clustering')
    notReady.code = 'OPENCLAW_NOT_READY'
    const gw = {
      async ensureReady() {
        return { ready: true, port: 1, baseUrl: 'http://127.0.0.1:1', endpointsEnabled: true, lastError: null }
      },
      createChatStream() {
        streamCalls += 1
        throw new Error('不应创建评分流')
      }
    }
    const m18 = createHotScoreManager({
      database,
      contextEngine,
      gateway: gw,
      clusterer: {
        async cluster() {
          throw notReady
        }
      },
      logger: () => {},
      now: () => T0,
      batchSize: 3,
      cacheTtlMs: 0
    })
    let caught = null
    try {
      await m18.scoreBatch(p18.id, 'xiaohongshu')
    } catch (e) {
      caught = e
    }
    assertEq(caught?.code, 'OPENCLAW_NOT_READY', '聚类阶段的未就绪错误重抛')
    assertEq(streamCalls, 0, '聚类未就绪时零 createChatStream')
  })

  // ── S20 v1.35：自动入口只补「名次前 5」窗口里从未评分的条目；窗口评过即零调用 ──────
  await r.check('S20', '自动只评名次前 5 窗口：窗口评过则零调用（不 drain 余量）；超 24h 不重评；新条进窗才评', async () => {
    const p20 = (await projects.createProject({ name: 'C12 二十号店', industry: '摄影' })).id
    const clock20 = { t: T0 }
    const gw20 = fakeGateway(okResponder)
    const m20 = createHotScoreManager({
      database,
      contextEngine,
      gateway: gw20,
      logger: () => {},
      now: () => clock20.t,
      cacheTtlMs: 0
    })
    // 首轮：全候选未评分 → 自动入口只看名次前 5 窗口（total 随全局夹具变化，不写死 35）
    const first = await m20.scoreBatch(p20, 'xiaohongshu')
    const total20 = first.total
    assertEq(first.scored, 5, '首轮自动只评窗口内前 5 条未评分条目')
    assertEq(first.remaining, total20 - 5, 'remaining 只数仍未评分（含窗口外余量）的条数')
    assertEq(gw20.calls.length, 1, '首批只调一次模型')
    // 关键：窗口里都评过 → 再次进雷达必须零调用（即便窗口外还有大量未评分余量，
    // 否则「每次点进去都在分析中」会持续到几百条余量被逐次烧完）
    const second = await m20.scoreBatch(p20, 'xiaohongshu')
    assertEq(second.scored, 0, '窗口已评过不再自动分析（不为补余量再烧一批）')
    assertEq(second.remaining, total20 - 5, '余量仍在（留给条目「分析」按钮手动补）')
    assertEq(gw20.calls.length, 1, '再次进入零模型调用')
    // 名次 6+ 的新条目（从未评分）也不会被自动入口选中：这是「不为了补余量每次进页面都烧模型」
    // 的直接取舍，显式锁住——防止以后有人把选批口径改回「全部未评分按名次取前 5」而测试仍绿。
    await seedTopic({ id: 't20low', title: '二十号店低名次新热点', heat: 60, rank: 40, lastSeen: T0 })
    const low = await m20.scoreBatch(p20, 'xiaohongshu')
    assertEq(low.scored, 0, '名次 6+ 的新条目不自动分析（留给条目按钮逐条评）')
    assertEq(low.remaining, total20 - 5 + 1, '低名次新条进入未评分余量，但不触发自动分析')
    assertEq(gw20.calls.length, 1, '低名次新条不产生模型调用')
    // 显式 limit 仍是批量补评入口：能把窗口外余量补完（自动化/测试用，不是进页面自动触发的路径）
    let batchCalls = 1
    while (true) {
      const b = await m20.scoreBatch(p20, 'xiaohongshu', { limit: 30 })
      batchCalls += 1
      assert(b.scored > 0, '显式 limit 批量补评仍从全部未评分条目里选')
      if (b.remaining === 0) break
      assert(batchCalls < 9, '批量补评应在有限批次内补完（全局夹具条数动态）')
    }
    assertEq(gw20.calls.length, batchCalls, '每批一次模型调用（评分结果不缓存）')
    // 时钟推进 25h：旧实现按 24h TTL 会把窗口前 5 重烧一遍；新口径必须零模型调用
    clock20.t = T0 + 25 * HOUR
    const again = await m20.scoreBatch(p20, 'xiaohongshu')
    assertEq(again.scored, 0, '已分析过的条目即使超 24h 也不自动重评')
    assertEq(gw20.calls.length, batchCalls, 'TTL 过后自动入口零模型调用')
    // 新采集的条目进入名次前 5 且从未评分 → 自动只补这一条，补完即停
    await seedTopic({ id: 't20new', title: '二十号店新热点', heat: 888, rank: 3, lastSeen: clock20.t })
    const inc = await m20.scoreBatch(p20, 'xiaohongshu')
    assertEq(inc.scored, 1, '新条进窗才自动评这一条')
    const noop = await m20.scoreBatch(p20, 'xiaohongshu')
    assertEq(noop.scored, 0, '内容没更新时再进雷达不再分析')
    assertEq(gw20.calls.length, batchCalls + 1, '新条目一批后不再有模型调用')
    await database.request('hot_topics.delete', { keys: { id: 't20new' } })
    await database.request('hot_topics.delete', { keys: { id: 't20low' } })
  })

  // ── S21 v1.35 UI 接线：在途 busy（立即）与可见「分析中」（延迟）分离 ─────────
  await r.check('S21', 'UI 接线：按钮用立即置位的 busy 禁用，文案用延迟可见态，杜绝进页面闪「分析中」', () => {
    const read = (rel) => readFileSync(join(repoRoot, rel), 'utf8')
    const storeSrc = read('plugins/marketing/ui/store.ts')
    for (const token of ['hotScoreBusy', 'HOT_SCORE_VISIBLE_AFTER_MS', 'visibleTimer', 'scoreBusyOwner']) {
      assert(storeSrc.includes(token), 'store 含 v1.35 可见态/busy 接线 token：' + token)
    }
    // busy 复位必须按「置位者」判定：analyzeHotTopic 会 ++hotScoreSeq，按 seq 复位会永久卡住按钮
    assert(
      /if \(scoreBusyOwner === seq\)[\s\S]{0,160}?hotScoreBusy\.value = false/.test(storeSrc),
      'busy 复位按置位者令牌判定（不被单条分析的 seq 推进影响）'
    )
    // force（用户点按钮）要立即可见，自动入口延迟 ⇒ 两种分支都必须存在
    assert(/if \(options\.force\)[\s\S]{0,80}?hotScoring\.value = true/.test(storeSrc), 'force 立即亮「分析中」')
    assert(/visibleTimer = setTimeout\(/.test(storeSrc), '自动入口用定时器延迟亮「分析中」')
    assert(/}, HOT_SCORE_VISIBLE_AFTER_MS\)/.test(storeSrc), '延迟常量真的作为定时器时长使用')
    const viewSrc = read('plugins/marketing/ui/pages/HotCenter.vue')
    assert(/marketing\.hotScoreBusy \|\| marketing\.hotScoringTopicId !== null/.test(viewSrc), '按钮 disabled 用立即置位的 busy')
    assert(!/:disabled="marketing\.hotScoring \|\|/.test(viewSrc), '不得用延迟可见态做 disabled（延迟窗口内可重复点击）')
    assert(/v-if="marketing\.hotScoring"/.test(viewSrc), '「AI 分析中」文案仍由延迟可见态驱动')
  })

  // ── S22 v1.36：单条批次模型只回「裸对象/截断数组」也必须落库 ──────────────
  // 真网实证（2026-12-01 17:52–17:54 的 hot-score 会话，4 次单条评分）：3 次失败 = 1 次截断数组
  // `[{"idx":0,...}`（17:52:59，缺 `]`）+ 2 次裸对象（17:53:11 / 17:54:09）；旧解析只认 []，
  // 整批判 score-unparsable → 分数永不落库 → 下次进雷达同一条再评一次（「每次点进去都在 AI 分析中」）。
  await r.check('S22', '单条批次模型漏写 []（裸对象）仍落库；垃圾对象仍判废；评过后再进零调用', async () => {
    const p22 = (await projects.createProject({ name: 'C12 二十二号店', industry: '摄影' })).id
    const gw22 = fakeGateway((callIndex, input) =>
      callIndex === 1
        ? okResponder(callIndex, input)
        : { text: '{"idx":0,"match_score":66,"platform_fit":77,"reason":"单条裸对象兜底","content_angle":"图文清单","lifecycle_advice":"今晚发"}' }
    )
    const m22 = createHotScoreManager({
      database,
      contextEngine,
      gateway: gw22,
      logger: () => {},
      now: () => T0,
      cacheTtlMs: 0
    })
    const first22 = await m22.scoreBatch(p22, 'xiaohongshu')
    assertEq(first22.scored, 5, '首批（多条）正常按数组落 5 条')
    // 新条进名次前 5 且未评分 → 自动入口只补这 1 条（单条批次，正是真网失败场景）
    await seedTopic({ id: 't22new', title: '二十二号店新热点', heat: 999, rank: 1, lastSeen: T0 })
    const single = await m22.scoreBatch(p22, 'xiaohongshu')
    assertEq(single.scored, 1, '裸对象按单条数组收下并落库（旧实现整批判废）')
    const rows22 = await listScores(p22, 'xiaohongshu')
    const saved22 = rows22.find((row) => row.topic_id === 't22new')
    assert(saved22 && saved22.match_score === 66 && saved22.platform_fit === 77, '裸对象的分数真落库')
    // 分数已落库 → 再进雷达窗口里没有待评条目，必须零模型调用（不再重复分析）
    const again22 = await m22.scoreBatch(p22, 'xiaohongshu')
    assertEq(again22.scored, 0, '评过后再进雷达不重复分析')
    assertEq(gw22.calls.length, 2, '评过后再进雷达零模型调用')
    // 兜底不能放宽：没有 idx 的对象仍判 score-unparsable（防把 {"error":...} 当评分收下）
    let garbage22 = null
    try {
      parseScoreItems('{"note":"我不是评分结果"}', 1)
    } catch (e) {
      garbage22 = e
    }
    assert(garbage22 && garbage22.code === 'VALIDATION_ERROR', '无 idx 的对象仍抛校验错误')
    assertEq(garbage22.details && garbage22.details.reason, 'score-unparsable', '兜底只认带 idx 的对象')
    // 夹解释文字 / 回声 prompt 格式样例（idx+match_score 都合法）也不得收：摘第一个对象会把样例分数写进库
    for (const noisy of [
      '好的，格式如 {"idx":0,"match_score":82,"platform_fit":75} 那样，实际评分如下：',
      '说明一下：{"idx":0,"match_score":82,"platform_fit":75}'
    ]) {
      let noisyCaught = null
      try {
        parseScoreItems(noisy, 1)
      } catch (e) {
        noisyCaught = e
      }
      assert(noisyCaught && noisyCaught.code === 'VALIDATION_ERROR', '夹解释/回声样例时整批判废（不静默写错分）')
      assertEq(noisyCaught.details && noisyCaught.details.reason, 'score-unparsable', '喧宾夺主仍按 score-unparsable')
    }
    // 真网 2026-12-01 17:52:59 原始输出（流截断：有 [ 缺 ]）——按单条收下，不再整批判废
    const truncated =
      '[{"idx":0,"match_score":8,"platform_fit":10,"reason":"商家为成都AI教学职场客群，时政外交无关联","content_angle":"不建议跟发，无图文或口播切入点","lifecycle_advice":"新上榜但无关，不建议跟"}'
    const truncParsed = parseScoreItems(truncated, 1)
    assertEq(truncParsed.items.length, 1, '截断数组（缺 ]）按单条收下')
    assertEq(truncParsed.items[0].match, 8, '截断数组取到真分数')
    // 第三兜底分支（数组文本能解析但 0 条可用：reason 里的 [0] 被 extractJsonArray 切走）→ 退裸对象收下
    assertEq(
      parseScoreItems('{"idx":0,"match_score":66,"platform_fit":77,"reason":"见[0]"}', 1).items.length,
      1,
      '数组里 0 条可用时退裸对象收下'
    )
    // 多条批次不兜底：模型只回单对象时整批判废（宁可重试，不静默漏评其余条目）
    let multiCaught = null
    try {
      parseScoreItems('{"idx":0,"match_score":66,"platform_fit":77}', 5)
    } catch (e) {
      multiCaught = e
    }
    assert(multiCaught && multiCaught.code === 'VALIDATION_ERROR', '多条批次漏写数组不兜底（整批重试）')
    // 纯回声 prompt 格式样例（三段占位文案 + 样例分 82/75）不得落库：
    // 裸对象形态直接判废；数组形态 0 条可用 → scoreBatch 按「整批校验失败」处理（同样不落库）
    const sampleEcho = {
      idx: 0,
      match_score: 82,
      platform_fit: 75,
      reason: '30字内依据',
      content_angle: '25字内角度含形式',
      lifecycle_advice: '15字内时机'
    }
    let echoCaught = null
    try {
      parseScoreItems(JSON.stringify(sampleEcho), 1)
    } catch (e) {
      echoCaught = e
    }
    assert(echoCaught && echoCaught.code === 'VALIDATION_ERROR', '裸对象形态的样例回声判废（不静默写 82/75）')
    assertEq(parseScoreItems('[' + JSON.stringify(sampleEcho) + ']', 1).items.length, 0, '数组形态的样例回声零可用条目')
    await database.request('hot_topics.delete', { keys: { id: 't22new' } })
  })

  for (const c of [...clients]) {
    try {
      if (typeof c.dispose === 'function') await c.dispose()
    } catch {
      /* 忽略 */
    }
  }
  await sleep(200)
} catch (e) {
  console.error('验收脚本自身异常（非断言失败）:', e)
  r.checks.push({ id: 'FATAL', name: '夹具/启动失败', ok: false, detail: String(e?.stack || e), ms: 0 })
}

const result = r.toJSON({ bundle: scorePath, dataDir, nodePath })
const ok = printResult(result)
writeJson(join(__dirname, 'accept-result-hotscore.json'), result)
console.log('结果已写入 test/accept-result-hotscore.json')

if (ok && !process.argv.includes('--keep-tmp')) {
  try {
    rmSync(runDir, { recursive: true, force: true })
  } catch {
    /* 忽略 */
  }
}

process.exit(ok ? 0 : 1)
