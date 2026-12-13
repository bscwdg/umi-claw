// plugins/marketing/main/ipc/content.ts —— Content Center 面 IPC（PLAN-2.0.md Commit 09）
//
// 九条通道（§五 content 面枚举 6 条：list/get/create/update/generate/saveVersion；
// 本提交扩面 3 条并在汇报注明，先例：05a import/pickFile、05b recognize/abort）：
//   - `marketing:content:list`            列表（status/platform 过滤）
//   - `marketing:content:get`             单条
//   - `marketing:content:create`          新建草稿（可带热点 payload 的 sourceTopicId）
//   - `marketing:content:update`          白名单更新（含状态机与发布标记，v1.13 口径在 manager 里）
//   - `marketing:content:delete`          删除（幂等；版本随 FK 级联清）**【扩面】**
//   - `marketing:content:generate`        一次生成 3 版供选：三路并行流式（streamId=`<genTaskId>-<角度key>`）
//   - `marketing:content:generate:abort`  停止生成（两路定位：genTaskId / projectId）**【扩面】**
//   - `marketing:content:saveVersion`     存版本（source=user 改稿 / ai；activate=设回正文）
//   - `marketing:content:versions`        版本清单（历史面板）**【扩面】**
//
// 流式增量沿用 07 定死的事件名（chunk/done/error + streamId），经 forwardGatewayStream 转发；
// 每条流的版本落库发生在 wrapped handle 的 result resolve **之前**（先落库后 done，无竞态）；
// 中止/失败的流不落版本（manager 内部语义）。
//
// 失败统一信封：`{ ok: false, error: { code, message, details? } }`（与 advisor/scan 同构）。

import type { IpcMainInvokeEventLike as IpcMainInvokeEvent } from './ipcTypes'
import { channelHandleEvent } from './channelRegistrar'
import { toErrorEnvelope, type ErrorEnvelope } from '@umi/plugin-sdk/official-errors'
import {
  forwardGatewayStream,
  MARKETING_STREAM_EVENTS,
  type GatewayStreamSink,
  type GatewayUsage
} from '@umi/plugin-sdk/official-gateway'
import { aggregateGenerationUsage } from '../../domain/generationUsage'
import type { AdvisorPackSummary } from './advisor'
import { summarizePack } from './advisor'
import type {
  ContentGenerationRun,
  ContentManager,
  ContentRow,
  ContentVersionRow,
  CreateContentInput,
  GenerateContentSpec,
  SaveVersionInput,
  UpdateContentInput
} from '../../domain/contentManager'
// F1：生成任务落库（观测型；记录失败不影响生成，故此处只做可选注入）
import type { ContentRunManager } from '../../domain/contentRun'
// M3c-1：配图资产索引（可选注入；删内容时级联清索引与文件）
import type { ContentImagesStore } from '../../domain/contentImages'
import { removeContentExports } from '../../domain/imageExport'
import { deriveGenerationOutcome } from '../../domain/runOutcome'

export type ContentIpcResult<T> = { ok: true; data: T } | { ok: false; error: ErrorEnvelope }

export const MARKETING_CONTENT_CHANNELS = {
  list: 'marketing:content:list',
  get: 'marketing:content:get',
  create: 'marketing:content:create',
  update: 'marketing:content:update',
  delete: 'marketing:content:delete',
  generate: 'marketing:content:generate',
  abort: 'marketing:content:generate:abort',
  saveVersion: 'marketing:content:saveVersion',
  versions: 'marketing:content:versions'
} as const

export interface ContentGenerateResult {
  genTaskId: string
  contentId: string
  projectId: string
  /** 产物类型：post（angles=3）/ shooting_script（angles=1 单槽） */
  contentType: string
  /** 业务线预设（shooting_script 用；post 恒 null）—— 不落 schema，只回传供面板复盘 */
  businessLine: string | null
  platform: string
  topic: string | null
  /** 本次生效的口吻/场景（marketing=商家口吻；其它=中性场景，面板据此换摘要） */
  scene: string
  /** 流式面板骨架：streamId + 角度（面板按 streamId 归并 chunk；脚本只有 1 个） */
  angles: Array<{ streamId: string; angle: { key: string; label: string } }>
  /** 「AI 看见了什么」摘要（复用 08 的形状，正文不出主进程） */
  pack: AdvisorPackSummary
}

/** 已登记的流转发（streamId → cancel）与生成任务（genTaskId → streamId 列表） */
const activeStreams = new Map<string, { cancel: () => void }>()
const activeGens = new Map<string, string[]>()
let registeredManager: ContentManager | null = null
/**
 * F1：生成任务记录器（可选）。单独 setter 注入而不是给 registerContentIpc 加参数，
 * 是因为 `test/content.accept.mjs:610` 用 `/registerContentIpc\(marketing\.content\)/`
 * 锁了注册形状——改断言要单独提交并说明理由，这里换个注入点更符合「一次只做一件事」。
 */
let registeredRuns: ContentRunManager | null = null

/** F1：接入生成任务记录（观测型；未接入时生成链路行为完全不变） */
export function setContentRunManager(runs: ContentRunManager | null): void {
  registeredRuns = runs
}

/**
 * M3c-1：配图资产索引（可选）。删除内容时级联删索引与 `assets/<runId>` 目录，
 * 否则「删内容不删图」会让目录越积越多。同样用 setter，不动注册形状断言。
 */
let registeredImages: ContentImagesStore | null = null
/** P2：导出发布包数据根；删除内容时级联清 exports/<projectId>/<contentId>-* */
let exportDataDir: string | null = null

export function setContentExportDataDir(dir: string | null): void {
  exportDataDir = dir
}

export function setContentImagesStore(store: ContentImagesStore | null): void {
  registeredImages = store
}

async function wrap<T>(fn: () => Promise<T>): Promise<ContentIpcResult<T>> {
  try {
    return { ok: true, data: await fn() }
  } catch (e) {
    return { ok: false, error: toErrorEnvelope(e) }
  }
}

function handle(
  channel: string,
  fn: (event: IpcMainInvokeEvent, ...args: any[]) => Promise<ContentIpcResult<unknown>>
): void {
  channelHandleEvent(channel, fn)
}

export function registerContentIpc(manager: ContentManager): void {
  registeredManager = manager

  handle(MARKETING_CONTENT_CHANNELS.list, (_e, projectId: string, options?: { status?: string | null; platform?: string | null; limit?: number }) =>
    wrap<ContentRow[]>(() => manager.listContents(projectId, options ?? {}))
  )
  handle(MARKETING_CONTENT_CHANNELS.get, (_e, projectId: string, id: string) =>
    wrap<ContentRow>(() => manager.getContent(projectId, id))
  )
  handle(MARKETING_CONTENT_CHANNELS.create, (_e, projectId: string, input: CreateContentInput) =>
    wrap<ContentRow>(() => manager.createContent(projectId, input ?? ({} as CreateContentInput)))
  )
  handle(MARKETING_CONTENT_CHANNELS.update, (_e, projectId: string, id: string, patch: UpdateContentInput) =>
    wrap<ContentRow>(() => manager.updateContent(projectId, id, patch ?? {}))
  )
  handle(MARKETING_CONTENT_CHANNELS.delete, (_e, projectId: string, id: string) =>
    wrap<{ projectId: string; id: string; deleted: boolean }>(async () => {
      const result = await manager.deleteContent(projectId, id)
      // 级联清配图索引与文件目录（仅当真的删掉了）：失败不影响删除结果
      if (result.deleted) {
        try {
          await registeredImages?.removeForContent(projectId, id)
        } catch (e) {
          console.warn('[content] 配图资产级联清理失败：', (e as Error)?.message ?? e)
        }
        // P2：导出发布包也随内容删除（含文案/图片副本，不能留孤儿）
        if (exportDataDir) {
          try {
            await removeContentExports({ dataDir: exportDataDir, projectId, contentId: id })
          } catch (e) {
            console.warn('[content] 发布包级联清理失败：', (e as Error)?.message ?? e)
          }
        }
      }
      return result
    })
  )

  // ── 生成：一次 3 版供选（三路并行；每条流独立 streamId，面板各自渲染） ──
  handle(MARKETING_CONTENT_CHANNELS.generate, (event, projectId: string, spec: GenerateContentSpec) =>
    wrap<ContentGenerateResult>(async () => {
      const run: ContentGenerationRun = await manager.generate(projectId, spec ?? ({} as GenerateContentSpec))
      const startedAt = Date.now()
      const sink = event.sender as unknown as GatewayStreamSink
      const streamIds: string[] = []
      run.streams.forEach((streamHandle, i) => {
        const streamId = run.angles[i].streamId
        const forward = forwardGatewayStream(sink, streamId, streamHandle, MARKETING_STREAM_EVENTS)
        activeStreams.set(streamId, forward)
        streamIds.push(streamId)
        void forward.done.finally(() => activeStreams.delete(streamId))
      })
      activeGens.set(run.genTaskId, streamIds)
      // F1：记录**不阻塞首帧转发**——先按上面的循环把三路流挂上，再异步记账。
      // 为什么不能先 await beginGeneration：那是 db-worker 一次往返，库慢时用户会看到
      // 「点了生成没反应」（对抗审查 R8）。beginGeneration/endGeneration 内部都 fail-safe。
      void (async () => {
        const ledgerRunId = registeredRuns
          ? await registeredRuns.beginGeneration({
              projectId: run.projectId,
              kind: run.contentType,
              stage: 'generate',
              cursor: {
                genTaskId: run.genTaskId,
                contentId: run.contentId,
                contentType: run.contentType,
                platform: run.platform,
                topic: run.topic,
                businessLine: run.businessLine ?? null,
                // 重试要复用同一场景/素材：否则失败后重试会退回营销口吻（把「个人分享」写成商家广告）
                scene: run.scene,
                materials: run.materials
              }
            })
          : null
        // 三条流落定后收敛记录：用纯函数判定（中止 ≠ 失败；全 rejected 必须记 failed 才能给重试）
        const settled = await Promise.allSettled(run.streams.map((s) => s.result))
        const outcome = deriveGenerationOutcome(
          settled.map((item) =>
            item.status === 'fulfilled'
              ? { status: 'fulfilled' as const, value: (item.value ?? null) as { aborted?: boolean } | null }
              : {
                  status: 'rejected' as const,
                  reason: (item.reason ?? null) as { code?: string } | null
                }
          )
        )
        // 三路流各自是独立的单次模型调用：tokens 求和、model 取第一个非空。
        // 这是「单轮模型调用」口径，不等于整轮 Agent 成本（PLAN §6.1）。
        const fulfilled = settled.flatMap((item) =>
          item.status === 'fulfilled' && item.value
            ? [item.value as { aborted?: boolean; usage?: GatewayUsage | null; model?: string | null }]
            : []
        )
        const aggregate = aggregateGenerationUsage(fulfilled)
        await registeredRuns?.endGeneration(ledgerRunId, {
          ok: outcome.ok,
          cancelled: outcome.cancelled,
          errorCode: outcome.errorCode,
          durationMs: Date.now() - startedAt,
          model: aggregate.model,
          inputTokens: aggregate.inputTokens,
          outputTokens: aggregate.outputTokens
        })
        // 失败/零产出收尾：只删「本轮新建」的空占位草稿（取消保留——中止时用户仍能看到载体）。
        // 对抗审查 P1-2/P2-8：不能按「空」删任意草稿（用户只填了 topic 的既有草稿要保护），
        // 也不能只在 !ok 时删（三路空文本 done 会留下空草稿）；用 run.createdDraftId 表达来源。
        if (!outcome.cancelled && run.createdDraftId) {
          try {
            const removed = await manager.discardEmptyDraft(run.projectId, run.createdDraftId)
            // 草稿被删后，配图 KV 索引/资产目录也要级联清，避免孤儿
            if (removed) await registeredImages?.removeForContent(run.projectId, run.createdDraftId)
          } catch {
            /* 清理是尽力而为：失败不影响生成结果/记录 */
          }
        }
      })()
        .catch(() => undefined)
        .finally(() => activeGens.delete(run.genTaskId))
      return {
        genTaskId: run.genTaskId,
        contentId: run.contentId,
        projectId: run.projectId,
        contentType: run.contentType,
        businessLine: run.businessLine ?? null,
        platform: run.platform,
        topic: run.topic,
        scene: run.scene,
        angles: run.angles.map((a) => ({ streamId: a.streamId, angle: { key: a.angle.key, label: a.angle.label } })),
        pack: summarizePack(run.pack)
      } satisfies ContentGenerateResult
    })
  )

  // 停止生成：两路定位（有 genTaskId 按任务；栅格化类比——渲染端 await 期间切商家只有 projectId）。
  // 幂等：未找到 → aborted:false 不报错。中止后三路 done/落库都不发生（manager 里 isCancelled 拦截）。
  handle(MARKETING_CONTENT_CHANNELS.abort, (_e, genTaskId?: string | null, projectId?: string | null) =>
    wrap<{ genTaskId: string; projectId: string | null; aborted: boolean }>(async () => {
      const id = typeof genTaskId === 'string' ? genTaskId.trim() : ''
      const pid = typeof projectId === 'string' ? projectId.trim() : ''
      let aborted = false
      if (registeredManager) {
        if (id) aborted = registeredManager.cancelGeneration(id)
        else if (pid) aborted = registeredManager.cancelGenerationByProject(pid) > 0
      }
      for (const sid of id ? activeGens.get(id) ?? [] : []) {
        try {
          activeStreams.get(sid)?.cancel()
        } catch {
          /* 忽略 */
        }
      }
      return { genTaskId: id, projectId: pid || null, aborted }
    })
  )

  handle(
    MARKETING_CONTENT_CHANNELS.saveVersion,
    (_e, projectId: string, id: string, input: SaveVersionInput, options?: { activate?: boolean }) =>
      wrap<{ version: ContentVersionRow; content: ContentRow }>(() =>
        manager.saveVersion(projectId, id, input ?? ({} as SaveVersionInput), options ?? {})
      )
  )
  handle(MARKETING_CONTENT_CHANNELS.versions, (_e, projectId: string, id: string) =>
    wrap<ContentVersionRow[]>(() => manager.listVersions(projectId, id))
  )
}

/** 退出前中止所有在途生成（before-quit 第四路；照抄 08/05b） */
export function abortAllContentGenerations(): number {
  let count = 0
  for (const [, forward] of activeStreams) {
    try {
      forward.cancel()
    } catch {
      /* 忽略 */
    }
  }
  activeStreams.clear()
  activeGens.clear()
  if (registeredManager) count = registeredManager.cancelAllGenerations()
  return count
}

/** 巡检用：已登记流数（不参与业务判定） */
export function activeContentStreamCount(): number {
  return activeStreams.size
}