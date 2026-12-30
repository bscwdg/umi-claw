// scripts/run-all-accept.mjs —— 一键跑全部单模块验收 + e2e + 冒烟
//
// 顺序：先各单模块 accept（任一失败立即停，不浪费后续），全部绿后再跑
// 「一天」端到端，最后打包态静态冒烟。
//
// 用法：npm run accept
// 退出码：全绿 0；任一失败 1。

import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')

// CI 干净 checkout 没有 gitignore 的 data/tmp；部分套件/e2e/CLI 会写这里（如
// plugin-install.e2e 的 stderr 日志、umi-plugin CLI 的临时 bundle），先在总入口补建。
mkdirSync(join(repoRoot, 'data', 'tmp'), { recursive: true })

// 单模块验收（顺序：底座 → 上层）
// 4.0 合并说明：context / knowledge 在 2.0 与 3.0 各自存在同名脚本（add/add），
// 已按域拆到 test/work/* 与 test/marketing/*（见 MERGE-INVENTORY R5），两套都要跑。
const ACCEPT = [
  // 首套跑边界门禁：零依赖、秒级；它必须被自动链路执行，否则 ratchet 只是文档
  ['boundary', 'test/boundary.accept.mjs'],
  // 插件 API 迁移 ratchet（host/UI/hostBridge 三类耦合只准降；PLAN-5.0 A2/A3b）
  ['plugin-api', 'test/plugin-api.accept.mjs'],
  // 样式 token 门禁紧随其后：同为零依赖秒级，卡住硬编码色/rem/错误变量名回退
  ['style-tokens', 'test/style-tokens.accept.mjs'],
  // 主题可读性：7 预设 + 自定义底色的文字/实底前景对比度（零依赖、秒级）
  ['theme-contrast', 'test/theme-contrast.accept.mjs'],
  ['db-worker', 'test/db-worker.accept.mjs'],
  ['gateway', 'test/gateway.accept.mjs'],
  ['ai-usage', 'test/ai-usage.accept.mjs'],
  // 5.x Phase 2.5：会话用量观测（sessions list CLI 缓存/单飞/降级 + 纯聚合 + key 分类 + IPC）
  ['session-usage', 'test/session-usage.accept.mjs'],
  ['node-runtime', 'test/node-runtime.accept.mjs'],
  ['maintenance', 'test/claw-maintenance.accept.mjs'],
  // 网关日志落盘（管道 tee / detached 直写 / fd 生命周期），与 maintenance 共用 ClawManager 打桩口径
  ['gateway-log', 'test/gateway-log-files.accept.mjs'],
  // openclaw-qqbot 语音本地路径热修（启动前幂等锚点补丁，fail-open）
  ['qqbot-voice-patch', 'test/qqbot-voice-patch.accept.mjs'],
  // OpenClaw 插件依赖 junction 自检热修（Node 24.16+/26 在 Windows 的兼容补丁）
  ['openclaw-junction-patch', 'test/openclaw-junction-patch.accept.mjs'],
  ['terminal-sessions', 'test/terminal-sessions.accept.mjs'],
  // P45：宿主 IPC 行为级验收（env / claw / config / terminal 四组通道，fake registrar + 注入 deps）
  ['host-ipc', 'test/host-ipc.accept.mjs'],
  ['agents', 'test/agents.accept.mjs'],
  ['agent-connect', 'test/agent-connect.accept.mjs'],
  ['agent-connect-ipc', 'test/agent-connect-ipc.accept.mjs'],
  ['model-presets', 'test/model-presets.accept.mjs'],
  // H1（增量 2）：traceId 贯通 + 诊断包/复制诊断（信封向后兼容）
  ['trace-id', 'test/trace-id.accept.mjs'],
  // 5.0：数据目录覆盖解析/校验（CLAW_DATA_DIR > data-location 覆盖 > 便携/默认）
  ['data-dir', 'test/data-dir.accept.mjs'],
  // 4.5：群聊策略（GroupSettings 模型/迁移/编译成 OpenClaw 配置）+ 随包 feiyu-guard hook 插件
  ['group-policy', 'test/group-policy.accept.mjs'],
  ['group-config', 'test/group-config.accept.mjs'],
  ['guard-plugin', 'test/guard-plugin.accept.mjs'],
  ['config-writer', 'test/openclaw-config-writer.accept.mjs'],
  // 渠道插件：注册表判定 / ensurePlugin（安装+启用）/ IPC 白名单 + 飞书配置补丁纯函数
  ['channel-plugins', 'test/channel-plugins.accept.mjs'],
  ['feishu-channel-config', 'test/feishu-channel-config.accept.mjs'],
  ['work', 'test/work.accept.mjs'],
  ['record', 'test/record.accept.mjs'],
  ['context:work', 'test/context.work.accept.mjs'],
  ['context:marketing', 'test/context.marketing.accept.mjs'],
  ['today', 'test/today.accept.mjs'],
  ['report', 'test/report.accept.mjs'],
  ['openclaw-summary', 'test/openclaw-summary.accept.mjs'],
  // W1（增量 2）：work 三入口分档超时 + code/reason 三态 + 失败零半截产物
  ['work-timeout', 'test/work-timeout.accept.mjs'],
  ['qatool', 'test/qatool.accept.mjs'],
  ['knowledge:work', 'test/knowledge.work.accept.mjs'],
  ['knowledge:marketing', 'test/knowledge.marketing.accept.mjs'],
  ['project', 'test/project.accept.mjs'],
  ['business', 'test/business.accept.mjs'],
  ['advisor', 'test/advisor.accept.mjs'],
  // 2026-11-30 对抗审查：顾问面板 store 状态机（状态三态/计时/停止竞态）
  ['advisor-ui', 'test/advisor-ui.accept.mjs'],
  // 2026-11-30 提示词管理一期：注册表/覆盖/校验/不可变版本/fail-open
  ['prompt-registry', 'test/prompt-registry.accept.mjs'],
  // 2026-11-30 提示词管理二期 2a-1：prompt:* IPC + 编辑锁（PIN/safeStorage）
  ['prompt-ipc', 'test/prompt-ipc.accept.mjs'],
  // 2026-11-30 提示词管理二期 2a-2：设置页纯逻辑（风险分级/锁交互/校验/版本视图/保存闸门）
  ['prompt-editor', 'test/prompt-editor.accept.mjs'],
  // 2026-11-30 提示词管理二期 2b：AI 优化纯逻辑（消息组装/解析/1.2× 长度/红线复验/不落库）
  ['prompt-optimize', 'test/prompt-optimize.accept.mjs'],
  ['scan', 'test/scan.accept.mjs'],
  ['content', 'test/content.accept.mjs'],
  ['shooting', 'test/shooting.accept.mjs'],
  // F1（增量 1）：生成任务落库 / 续跑 / 重启收口 —— 打真 contentRun.ts + 真插件 schema 链路
  ['content-run', 'test/content-run.accept.mjs'],
  // M1（增量 3）：审核驳回闭环 —— 上一版正文进 prompt（定点改）+ 修订上限
  ['content-revise', 'test/content-revise.accept.mjs'],
  // 本轮：内容中心「口吻/场景」四选一 +「只出封面」入口（shared 常量/store/IPC/页面四层接线锁）
  ['scene-ui', 'test/scene-ui.accept.mjs'],
  // M3a（增量 3）：配图 —— 复用 seedream skill + L1/L3 两级降级（L0 关闭）+ Key/路径红线 + asset:read
  ['imagegen', 'test/imagegen.accept.mjs'],
  // 2026-12-11：配图升级「一套图方案」—— 风格库/用途编排/先提案/提示词组装（纯函数）
  ['image-plan', 'test/image-plan.accept.mjs'],
  // 2026-12-11 P1：参考图学风格 + AI 方案建议 + 本地风格库（假网关/内存 KV）
  ['image-assistant', 'test/image-assistant.accept.mjs'],
  // 2026-12-12 P2：批量导出发布包（图片/文案/manifest/路径安全）
  ['image-export', 'test/image-export.accept.mjs'],
  // M3c-1：配图资产索引 + 内容中心体验项（行为锁）
  ['content-images', 'test/content-images.accept.mjs'],
  // M3c-1：版本逐行对比（纯函数）
  ['version-diff', 'test/version-diff.accept.mjs'],
  // 资料分析（phase 1）：哈希/提示词/解析/KV/编排 + 接线锁
  ['knowledge-analysis', 'test/knowledge-analysis.accept.mjs'],
  // 类型门禁：.vue 用 vue-tsc 真检查 + ratchet 基线
  ['vue-types', 'test/vue-types.accept.mjs'],
  // M2a（增量 3）：流式增量去重（同 streamId 的 index 严格递增；重放不重复拼内容）
  ['chunk-dedupe', 'test/chunk-dedupe.accept.mjs'],
  ['hot', 'test/hot.accept.mjs'],
  ['hotscore', 'test/hotscore.accept.mjs'],
  ['platform', 'test/platform.accept.mjs'],
  ['wizard', 'test/wizard.accept.mjs'],
  ['voice', 'test/voice.accept.mjs'],
  ['external-tts', 'test/external-tts.accept.mjs'],
  ['character', 'test/character.core.accept.mjs'],
  // D1–D3：关系日上限 / 未回衰减 / 状态历史 + STATE.md（200 条 / 30 天）
  ['character-state', 'test/character-state.accept.mjs'],
  // D5：形象包（六态 6 张 + 情绪 ≤12 张、单图 ≤8MB）
  ['character-appearance', 'test/character-appearance.accept.mjs'],
  // 侧栏桌宠收起态迷你入口（显示时隐藏 + 悬停/聚焦「放她自由」）
  ['pet-dock', 'test/pet-dock.accept.mjs'],
  // D6：每日四类模型调用计数 + token 估算（成本可见）
  ['character-usage', 'test/character-usage.accept.mjs'],
  // D7：§13.5 合规与边界（素材许可/打包来源/知识库边界/停用 gate/套件注册）
  ['character-compliance', 'test/character-compliance.accept.mjs'],
  // D8：入站语音 STT（豆包单向流式 + 大肥鱼首个消费方；成功/失败降级）
  ['character.voice', 'test/character.voice.accept.mjs'],
  // P0：大肥鱼设备协议 v1（消息校验/控制上限/USB CDC 帧/PCM 分块）
  ['device-protocol', 'test/device-protocol.accept.mjs'],
  // P1：设备桥会话/配对/语音适配/来源隔离（模拟麦克风→STT→聊天→TTS PCM）
  ['device-bridge', 'test/device-bridge.accept.mjs'],
  // P3：真实配对的宿主持久化/控制器/硬件设备 UI 接线
  ['device-pairing', 'test/device-pairing.accept.mjs'],
  // P3+：配对短认证码派生/协议协商字段/连接限流（WP-A 纯逻辑）
  ['device-pair-code', 'test/device-pair-code.accept.mjs'],
  // P3：大肥鱼设置页「硬件设备」区（默认折叠/设置模型/宿主接线）
  ['character-hardware', 'test/character-hardware.accept.mjs'],
  // D9：契约 + 红队（C09/C10 收口；≥20 条红队表驱动）
  ['character.redteam', 'test/character.redteam.accept.mjs'],
  // C7：第三方 UI iframe/sandbox spike（Phase 3 收缩结论）
  ['plugin-ui-sandbox', 'test/plugin-ui-sandbox.accept.mjs'],
  // A：同页插件 UI 的安装态/信任/哈希/协议 URL 校验
  ['plugin-ui-trust', 'test/plugin-ui-trust.accept.mjs'],
  // B3：http/dialog 服务桥（域名 allowlist / 体积超时 / pickFile）
  ['plugin-http-dialog', 'test/plugin-http-dialog.accept.mjs'],
  // A2：SDK 统一入口 alias/打包/ratchet
  ['plugin-sdk-alias', 'test/plugin-sdk-alias.accept.mjs'],
  // A3a：contributes.settings/commands 消费 + onDemand 删除
  ['plugin-contributes', 'test/plugin-contributes.accept.mjs'],
  // A3a：capabilities/inject 合并校验
  ['plugin-capabilities', 'test/plugin-capabilities.accept.mjs'],
  // A3a：ctx.host 公开/内部拆分
  ['plugin-host-contract', 'test/plugin-host-contract.accept.mjs'],
  // A3a：第三方可见面 async（notifications / config 快照）
  ['plugin-api-async', 'test/plugin-api-async.accept.mjs'],
  // C：hostOps 拆细（兼容 barrel + 子工厂）
  ['plugin-service-split', 'test/plugin-service-split.accept.mjs'],
  // C：死代码清理
  ['host-dead-code', 'test/host-dead-code.accept.mjs'],
  // C：index.ts 拆分（日志/状态转发）
  ['startup-log-forwarding', 'test/startup-log-forwarding.accept.mjs'],
  // C：index.ts 拆分（userData 定向）
  ['startup-user-data', 'test/startup-user-data.accept.mjs'],
  // C：index.ts 拆分（Gateway 实例锁端口）
  ['startup-gateway-port', 'test/startup-gateway-port.accept.mjs'],
  // C：index.ts 拆分（OpenClaw 运行配置 / Gateway 模型）
  ['startup-gateway-config', 'test/startup-gateway-config.accept.mjs'],
  // C：index.ts 拆分（启动期 E2E 探针）
  ['startup-probes', 'test/startup-probes.accept.mjs'],
  // C：index.ts 拆分（app:// 协议边界）
  ['startup-app-protocol', 'test/startup-app-protocol.accept.mjs'],
  // C：index.ts 拆分（系统托盘）
  ['startup-tray', 'test/startup-tray.accept.mjs'],
  // C：index.ts 拆分（窗口关闭/退出/开机自启）
  ['startup-lifecycle', 'test/startup-lifecycle.accept.mjs'],
  // C：插件库备份/恢复（PLAN-4.0 §9 备份恢复可用）
  ['plugin-db-restore', 'test/plugin-db-restore.accept.mjs'],
  // C8：插件日志落盘（脱敏/轮转）
  ['plugin-log-sink', 'test/plugin-log-sink.accept.mjs'],
  // B/A3a：第三方事件流 RPC（openclaw.stream start/poll/cancel）
  ['plugin-openclaw-stream', 'test/plugin-openclaw-stream.accept.mjs'],
  // C8：隔离插件崩溃计数/退出归因
  ['plugin-crash-count', 'test/plugin-crash-count.accept.mjs'],
  // C2：备份快照可校验
  ['plugin-snapshot-verify', 'test/plugin-snapshot-verify.accept.mjs'],
  // C2：卸载前导出插件数据
  ['plugin-export-data', 'test/plugin-export-data.accept.mjs'],
  // C2：URL 侧载下载（https/上限/hash）
  ['plugin-download', 'test/plugin-download.accept.mjs'],
  // C8：吊销归因
  ['plugin-revocation', 'test/plugin-revocation.accept.mjs'],
  // C8：事故演练（安装→止血→恢复→卸载）
  ['plugin-incident-drill', 'test/plugin-incident-drill.accept.mjs'],
  // C1（增量 2）：配置 → 能力位派生（推导入参、禁手填、UI 只读能力位）
  ['capabilities', 'test/capabilities.accept.mjs'],
  ['character-content', 'test/character-content.accept.mjs'],
  // 5.0：大肥鱼统一资料包（人格/知识/主动消息/记忆 一键导入导出 + zip-slip/上限）
  ['character-pack', 'test/character-pack.accept.mjs'],
  ['sticker', 'test/sticker.accept.mjs'],
  // 表情包 QQ 发送链路行为（凭据发现/冷却回滚/目标消费/JSON file_data）
  ['sticker-delivery', 'test/sticker-delivery.accept.mjs'],
  // 渠道内大肥鱼表情包工具插件（feiyu-sticker：注册门控/选图冷却/群策略/投递回滚/宿主配置同步）
  ['feiyu-sticker', 'test/feiyu-sticker.accept.mjs'],
  ['plugin', 'test/plugin.accept.mjs'],
  // 5.0：失败插件重试编排（pluginRetry：单飞 / dispose 后复核 / afterEnable 失败隔离）
  ['plugin-retry', 'test/plugin-retry.accept.mjs'],
  ['plugin-contract', 'test/plugin-contract.accept.mjs'],
  ['plugin-isolation', 'test/plugin-isolation.accept.mjs'],
  ['plugin-permissions', 'test/plugin-permissions.accept.mjs'],
  ['plugin-service-bridge', 'test/plugin-service-bridge.accept.mjs'],
  ['plugin-isolation-manager', 'test/plugin-isolation-manager.accept.mjs'],
  ['plugin-runtime-isolation', 'test/plugin-runtime-isolation.accept.mjs'],
  ['plugin-package-format', 'test/plugin-package-format.accept.mjs'],
  ['plugin-package', 'test/plugin-package.accept.mjs'],
  ['plugin-installer', 'test/plugin-installer.accept.mjs'],
  ['plugin-index', 'test/plugin-index.accept.mjs'],
  ['plugin-dev-mode', 'test/plugin-dev-mode.accept.mjs'],
  ['consent', 'test/consent.accept.mjs'],
  // 工作须知（插件自有闸门；与应用协议分离，只门禁工作区）
  ['work-notice', 'test/work-notice.accept.mjs'],
  // 5.x P1：本地北极星埋点（白名单/可关/轮转/汇总/IPC 信封）
  ['telemetry', 'test/telemetry.accept.mjs'],
  // 5.x P2：RAG 检索 A/B harness（mock 自检；真实数字用 --embedding local）
  ['rag-ab', 'test/rag-ab.accept.mjs'],
  // 5.x P3：诊断包（脱敏 zip：密钥/路径/邮箱/手机号；日志尾部；IPC 三态）
  ['support-bundle', 'test/support-bundle.accept.mjs'],
  // 5.x P3：插件权限可视化（人话映射/差异/包内提取/安装页接线）
  ['plugin-permission-ui', 'test/plugin-permission-ui.accept.mjs'],
  // 5.x P3：工具审批闸门（原生 requireApproval 规则 + 审计；默认不启用）
  ['approval-gate', 'test/approval-gate.accept.mjs'],
  // 5.x P3：审批面（OpenClaw CLI pending + allow-once/deny + 页面轮询）
  ['approval-surface', 'test/approval-surface.accept.mjs'],
  // 5.x P3：常驻审批投递路由（WS 事件/宿主服务/gate 配置/IPC 选择）
  ['approval-route', 'test/approval-route.accept.mjs'],
  // 5.x P3：待审批通知/角标/点击聚焦
  ['approval-notify', 'test/approval-notify.accept.mjs'],
  // 5.x P0-1：pending 生命周期 golden（停用 deny 全部 / 断线退出清空 / resolve 超时 / 重连去重）
  ['approval-lifecycle', 'test/approval-lifecycle.accept.mjs'],
  // 5.x P3：Windows 卸载事务（tombstone/ENOENT/真实锁）+ 空格路径 fail-closed
  ['windows-path', 'test/windows-path.accept.mjs'],
  // 5.x P4：eval lab 服务（FastAPI + Docker；核心逻辑 stdlib 可测）
  ['lab', 'test/lab.accept.mjs'],
  // 5.x P1：新增埋点事件（模型配置 / 插件安装结果）+ 看板卡片
  ['telemetry-events', 'test/telemetry-events.accept.mjs'],
  // 本地向量模型：安装器（下载/校验/镜像回退/取消/卸载/离线导入）+ 分词与知识体检
  ['obsidian-local-model', 'test/obsidian-local-model.accept.mjs'],
  ['obsidian-local-embedding', 'test/obsidian-local-embedding.accept.mjs'],
  // A1：Obsidian 删除/改名必须触发 indexer 清索引（旧实现按文件是否存在早退，删除分支不可达）
  ['obsidian-index-sync', 'test/obsidian-index-sync.accept.mjs'],
  // A3：第三方 configSchema 校验契约（type/properties/required/enum/边界 + 上限）
  ['plugin-config-schema', 'test/plugin-config-schema.accept.mjs'],
  // A4：第三方插件总开关（kill switch）状态/策略/审计/生产入口
  ['plugin-kill-switch', 'test/plugin-kill-switch.accept.mjs'],
  // 5.x P1：golden set 评测 harness（mock 不调模型；验证打分/报告/阈值/坏数据）
  ['eval', 'test/eval.accept.mjs'],
  // 5.x P2-0：业务提示词快照（漂移检测/幂等/变异，不调模型）
  ['prompt-snapshot', 'test/prompt-snapshot.accept.mjs'],
  ['ui', 'test/ui.accept.mjs']
]
// 全部单模块绿后
const E2E = [
  ['one-day e2e', 'test/one-day.e2e.mjs'],
  ['startup e2e', 'test/startup.e2e.mjs'],
  ['isolation e2e', 'test/plugin-isolation.e2e.mjs'],
  ['install e2e', 'test/plugin-install.e2e.mjs'],
  ['ui-load e2e', 'test/plugin-ui-load.e2e.mjs']
]
const SMOKE = ['packaged smoke', 'test/packaged.smoke.mjs']

// 套件「自身异常」必须判失败：各套件主体包在 try/catch 里，异常只打一行
// 「验收脚本自身异常」；若断言在异常前还没注册，checks 为空 → printResult 的
// failed=0 会误判绿。这里同时解析子进程输出，出现该标记即失败（2026-11-02 实测
// platform 在 setup 抛异常时曾输出 0/0 且 exit 0）。
const SUITE_CRASH_MARK = '验收脚本自身异常'

// 单套验收超时（毫秒）。默认宽松 15 分钟：正常套件最慢是 ui（~20s）与含子进程的几套（分钟级），
// 15 分钟只在真挂死时触发。`UMI_ACCEPT_SUITE_TIMEOUT=0` 可关闭，其他值可覆盖。
// 为什么需要：以前 spawn 没有超时，一个卡住的套件会让 `npm run accept` 永远挂在那里且看不出卡在哪套。
// 解析口径：trim 后必须是有限数且 >=0；非法值（'abc'/'  '/负数/Infinity）一律回落默认，小数向下取整。
const SUITE_TIMEOUT_MS = (() => {
  const raw = process.env.UMI_ACCEPT_SUITE_TIMEOUT
  if (raw === undefined || raw === '') return 15 * 60 * 1000
  const trimmed = String(raw).trim()
  // 纯空白视同未设置（回落默认），不能静默关闭超时
  if (trimmed === '') return 15 * 60 * 1000
  const n = Number(trimmed)
  if (!Number.isFinite(n) || n < 0) return 15 * 60 * 1000
  const ms = Math.floor(n)
  // Node setTimeout 上限 2^31-1：超过会被静默压成 1ms（等于 1ms 杀掉每一套），视同非法回落默认
  if (ms > 2147483647) return 15 * 60 * 1000
  return ms
})()

function runNode(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(repoRoot, script)], {
      cwd: repoRoot,
      stdio: ['inherit', 'pipe', 'pipe']
    })
    let crashed = false
    let timedOut = false
    const timer =
      SUITE_TIMEOUT_MS > 0
        ? setTimeout(() => {
            timedOut = true
            try {
              child.kill('SIGKILL')
            } catch {
              /* 已退出 */
            }
          }, SUITE_TIMEOUT_MS)
        : null
    if (timer && typeof timer.unref === 'function') timer.unref()
    const forward = (stream, target) => {
      let tail = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk) => {
        // 标记可能被切在两个 chunk 之间：带上上一段尾巴再判
        if ((tail + chunk).includes(SUITE_CRASH_MARK)) crashed = true
        tail = (tail + chunk).slice(-SUITE_CRASH_MARK.length)
        target.write(chunk)
      })
    }
    forward(child.stdout, process.stdout)
    forward(child.stderr, process.stderr)
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: timedOut ? 1 : (code ?? 1), crashed, timedOut })
    })
  })
}

async function main() {
  const results = []
  for (const [name, script] of ACCEPT) {
    process.stdout.write(`\n── accept: ${name} ────────────────────────────\n`)
    const { code, crashed, timedOut } = await runNode(script)
    results.push({ name, code, crashed, timedOut })
    if (timedOut) {
      process.stdout.write(`\n❌ accept: ${name} 超时（>${SUITE_TIMEOUT_MS}ms）已强杀，中止\n`)
      process.exit(1)
    }
    if (crashed) {
      process.stdout.write(`\n❌ accept: ${name} 脚本自身异常（已判失败，防止 0/0 假绿），中止\n`)
      process.exit(1)
    }
    if (code !== 0) {
      process.stdout.write(`\n❌ accept: ${name} 失败（${code}），中止\n`)
      process.exit(1)
    }
  }

  for (const [name, script] of [...E2E, SMOKE]) {
    process.stdout.write(`\n── ${name} ────────────────────────────\n`)
    const { code, crashed, timedOut } = await runNode(script)
    results.push({ name, code, crashed, timedOut })
    if (timedOut) {
      process.stdout.write(`\n❌ ${name} 超时（>${SUITE_TIMEOUT_MS}ms）已强杀，中止\n`)
      process.exit(1)
    }
    if (crashed) {
      process.stdout.write(`\n❌ ${name} 脚本自身异常（已判失败，防止 0/0 假绿），中止\n`)
      process.exit(1)
    }
    if (code !== 0) {
      process.stdout.write(`\n❌ ${name} 失败（${code}），中止\n`)
      process.exit(1)
    }
  }

  process.stdout.write(
    `\n✅ 全部 ${results.length} 套验收通过（accept×${ACCEPT.length} + e2e×${E2E.length} + smoke）\n`
  )
  process.exit(0)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
