<template>
  <div class="cc page-container">
    <div class="page-head">
      <div>
        <h1>内容中心（Content Center）</h1>
        <p class="page-sub">
          {{
            marketing.currentProject
              ? `${marketing.currentProject.name} · AI 生成 → 编辑 → 版本 → 人工审核发布`
              : '内容按 Project 隔离，先选一个商家'
          }}
        </p>
      </div>
      <div class="flex gap-2" v-if="marketing.currentProjectId">
        <!-- 「只出封面」是独立入口：不走文案生成，直接进封面工作室（省一次文案生成的钱） -->
        <button class="btn" @click="coverOpen = true">只出封面</button>
        <button class="btn" :disabled="listLoading" @click="reload()">
          {{ listLoading ? '刷新中…' : '刷新' }}
        </button>
      </div>
    </div>

    <!-- 空态 -->
    <div v-if="!marketing.currentProjectId" class="card empty-card">
      <div style="font-size: 32px">✍️</div>
      <h3 class="empty-title">还没有选择商家</h3>
      <p class="empty-desc" style="max-width: 460px; line-height: 1.7">
        内容与商家资料绑定：AI 只会用这位老板「商家资料库」里的价格与卖点写稿，资料里没有的不编。
      </p>
      <button class="btn btn-primary" @click="switcher.show()">打开商家切换器</button>
    </div>

    <template v-else>
      <!-- 热点 payload 带入提示（11 上线前的接收端；手工路径不会出现） -->
      <div v-if="prefill" class="card prefill-strip">
        <span class="text-sm">
          来自热点雷达：<b>{{ prefill.title }}</b>
          <span class="text-muted">（来源 {{ prefill.sourcePlatform || '未知平台' }}）</span>
          <template v-if="prefill.contentAngle"> · 建议角度：{{ prefill.contentAngle }}</template>
          <template v-if="prefill.lifecycleAdvice"> · {{ prefill.lifecycleAdvice }}</template>
        </span>
        <button class="btn btn-sm" @click="prefill = null">清除</button>
      </div>

      <!-- 生成 -->
      <div class="card">
        <div class="flex items-center justify-between" style="margin-bottom: 12px">
          <h3>AI 生成{{ contentType === 'post' ? '（一次 3 版供选）' : '（分镜脚本）' }}</h3>
          <span class="text-sm text-muted">产出一律人工采纳，永不自动发布</span>
        </div>

        <div class="gen-form">
          <!-- 口吻/场景：默认营销推广（注入商家资料）。其余场景不注入商家资料、只用下面手填的素材，
               所以选中后要隐藏营销专用的「分镜脚本」和「补充」字段，避免填了却不生效。 -->
          <div class="gen-row">
            <span class="gen-label">口吻/场景</span>
            <div class="tabs" role="tablist" aria-label="口吻/场景">
              <!-- tab 文案真源在 shared/scenes.ts 的 CONTENT_SCENE_LABELS：
                   营销推广 / 个人分享 / 活动公告 / 知识科普（这里只按 CONTENT_SCENES 顺序渲染，不硬编） -->
              <button
                v-for="s in CONTENT_SCENES"
                :key="s"
                class="tab"
                role="tab"
                :aria-selected="contentScene === s"
                :class="{ on: contentScene === s }"
                :title="CONTENT_SCENE_HINTS[s]"
                @click="setScene(s)"
              >
                {{ CONTENT_SCENE_LABELS[s] }}
              </button>
            </div>
            <span class="text-sm text-muted scene-hint">{{ CONTENT_SCENE_HINTS[contentScene] }}</span>
          </div>
          <div class="gen-row">
            <span class="gen-label">产物类型</span>
            <div class="tabs">
              <button class="tab" :class="{ on: contentType === 'post' }" @click="setContentType('post')">
                图文文案
              </button>
              <!-- 分镜脚本是营销口播场景的产物：场景模式没有商家资料可拆镜头，直接不提供 -->
              <button
                v-if="contentScene === 'marketing'"
                class="tab"
                :class="{ on: contentType === 'shooting_script' }"
                @click="setContentType('shooting_script')"
              >
                分镜脚本
              </button>
            </div>
            <span v-if="contentType === 'shooting_script'" class="text-sm text-muted">
              行业口径：{{ businessLineLabel }}（商家资料：{{ marketing.currentProject?.industry || '未填行业' }}）
            </span>
          </div>
          <div class="gen-row">
            <span class="gen-label">发布平台</span>
            <div class="tabs">
              <button
                v-for="p in CONTENT_PLATFORM_OPTIONS"
                :key="p.key"
                class="tab"
                :class="{ on: platform === p.key }"
                @click="platform = p.key"
              >
                {{ p.label }}
              </button>
            </div>
          </div>
          <div v-if="platformHint" class="gen-row">
            <span class="gen-label"></span>
            <span class="text-sm text-muted platform-hint">{{ platformHint }}</span>
          </div>
          <div class="gen-row">
            <span class="gen-label">选题</span>
            <input
              class="form-input"
              style="flex: 1"
              :placeholder="
                contentScene === 'marketing'
                  ? '想写什么？（留空 = AI 从资料里挑最能打的点）'
                  : '这次想做什么内容？'
              "
              v-model="topic"
            />
          </div>
          <!-- 营销场景才有「面向哪个客户」这层补充；场景模式的事实来源是下面的素材，不混两套输入 -->
          <div v-if="contentScene === 'marketing'" class="gen-row">
            <span class="gen-label">补充</span>
            <input class="form-input" style="flex: 1" placeholder="面向的具体客户/场景（可选）" v-model="customer" />
          </div>
          <!-- 非营销场景不注入商家资料：用户手填的素材是唯一事实来源，故必须显式给输入框 -->
          <div v-if="contentScene !== 'marketing'" class="gen-row">
            <span class="gen-label">素材/要点</span>
            <textarea
              class="form-textarea scene-materials"
              style="flex: 1"
              rows="4"
              :maxlength="20000"
              v-model="sceneMaterials"
              placeholder="把你的要点贴进来：时间/地点/亮点/引用…（≤2 万字；AI 只用这里的事实，不会编）"
            ></textarea>
          </div>
          <div class="gen-footer">
            <button
              class="btn btn-primary"
              :disabled="marketing.contentGenStreaming || marketing.gatewayWaiting || genStarting || !platform"
              @click="doGenerate()"
            >
              {{ marketing.contentGenStreaming ? '生成中…' : contentType === 'post' ? '生成 3 个版本' : '生成分镜脚本' }}
            </button>
            <button
              v-if="marketing.contentGenStreaming || marketing.gatewayWaiting"
              class="btn"
              @click="marketing.stopGenerate()"
            >
              {{ marketing.gatewayWaiting ? '停止等待' : '停止生成' }}
            </button>
            <span v-if="marketing.gatewayWaiting" class="text-sm text-muted">
              OpenClaw 正在启动/维护，就绪后会自动开始生成（首次启动可能需要几分钟）…
            </span>
            <DismissibleAlert
              v-if="genError"
              type="danger"
              class="err"
              style="margin-top: 0"
              @dismiss="genError = ''"
            >{{ genError }}</DismissibleAlert>
          </div>
        </div>

        <!-- 三路流式面板（按 streamId 归并；store 里已是全局单次订阅）
             收起 ≠ 丢弃：点「收起面板（结果保留）」只折叠，结果还在，可从下方入口重新打开 -->
        <div v-if="marketing.contentGen && !genCollapsed" class="gen-slots">
          <div class="pack-hint text-sm text-muted">
            <!-- 场景模式不注入商家资料：继续显示「注入 N/M 条 / 缺口」会让人误以为资料没生效 -->
            <template v-if="marketing.contentGen.scene !== 'marketing'">
              场景模式：本次不注入商家资料（只用你填的素材）
            </template>
            <template v-else>
              AI 看见了：商家资料 {{ marketing.contentGen.pack?.knowledgeIncluded ?? 0 }}/{{ marketing.contentGen.pack?.knowledgeTotal ?? 0 }} 条注入（{{ marketing.contentGen.pack?.mode === 'truncated' ? truncationReasonText : '全量' }}）
              <template v-if="marketing.contentGen.pack?.mode === 'truncated'">
                · 上下文预算 {{ marketing.contentGen.pack?.budgetTokens }} tokens<template
                  v-if="marketing.contentGen.pack?.knowledgeCap"
                >（知识预算上限 {{ marketing.contentGen.pack.knowledgeCap }}）</template>
              </template>
              <template v-if="marketing.contentGen.pack?.businessCompleteness.missing.length">
                · 缺口：{{ marketing.contentGen.pack.businessCompleteness.missing.map((f: string) => BUSINESS_FIELD_LABELS[f] || f).join('、') }}
              </template>
            </template>
          </div>
          <!-- 步骤条：资料包 → 生成 → 落库 → 采用（纯函数推导，见 generationSteps.ts） -->
          <div class="step-bar">
            <div
              v-for="(step, i) in genSteps"
              :key="step.key"
              class="step"
              :class="'step-' + step.status"
            >
              <span class="step-index">{{ i + 1 }}</span>
              <span class="step-label">{{ step.label }}</span>
              <span class="step-detail">{{ step.detail }}</span>
            </div>
          </div>
          <div v-for="slot in marketing.contentGen.angles" :key="slot.streamId" class="slot">
            <div class="slot-head">
              <span class="badge">{{ slot.label }}</span>
              <span v-if="slot.streaming" class="text-sm text-muted">流式输出中 · {{ slot.text.length }} 字</span>
              <span v-else-if="slot.aborted" class="text-sm" style="color: var(--yellow)">已停止（此版不落库）</span>
              <span v-else-if="slot.errorCode" class="text-sm" style="color: var(--red)">{{ errorText(slot) }}</span>
              <span v-else-if="slot.done" class="text-sm text-muted">完成</span>
              <span style="flex: 1"></span>
              <span v-if="genStarting" class="text-sm text-muted">正在发起新生成…（旧结果暂不可用）</span>
              <button
                v-if="slot.done && !slot.aborted && !slot.errorCode && slot.text.trim() && adopted[slot.streamId] !== true"
                class="btn btn-sm btn-primary"
                :disabled="genStarting"
                @click="adoptSlot(slot)"
              >
                采用为正文
              </button>
              <button v-if="slot.errorCode && slot.text.trim()" class="btn btn-sm" @click="copySlotText(slot)">
                复制原文
              </button>
              <span v-if="adopted[slot.streamId] === true" class="text-sm" style="color: var(--green)">已采用 ✓</span>
              <button v-if="adopted[slot.streamId] === true" class="btn btn-sm" @click="openAdoptedEditor()">
                打开编辑
              </button>
            </div>
            <pre class="slot-body">{{ slot.text || '…' }}</pre>
          </div>
          <!-- 采用之后要明确「下一步点哪」：直接给入口，而不是让用户自己找 -->
          <div v-if="adoptedCount > 0" class="next-step-bar">
            <span class="text-sm">
              已采用为正文。下一步：<b>打开编辑</b> → {{ adoptedNextStepHint }}。
            </span>
            <button class="btn btn-sm btn-primary" @click="openAdoptedEditor()">打开编辑</button>
          </div>
          <div class="gen-actions">
            <button class="btn btn-sm" @click="closeGen()">收起面板（结果保留）</button>
            <button class="btn btn-sm" @click="discardGen()">丢弃本次结果</button>
          </div>
        </div>

        <!-- 面板收起后的「重新打开」入口：之前只有 clearGenerate，一旦收起就再也看不到结果 -->
        <div
          v-if="marketing.contentGen && genCollapsed"
          class="flex items-center justify-between gen-collapsed-bar"
        >
          <span class="text-sm text-muted">
            生成结果已收起（{{ marketing.contentGen.angles.length }} 个版本；采纳/复制仍在，可重新打开）
          </span>
          <div class="flex items-center gap-2">
            <button class="btn btn-sm" @click="genCollapsed = false">重新打开面板</button>
            <button class="btn btn-sm" @click="discardGen()">丢弃结果</button>
          </div>
        </div>
      </div>

      <!-- F1：生成记录。为什么在这：生成本来是「活的流」，关窗/退出后用户看不到发生过什么；
           这里把落库的任务列出来，失败能看原因并一键重试（重试=复用原游标再发起一次生成）。 -->
      <div class="card">
        <div class="flex items-center justify-between" style="margin-bottom: 12px">
          <h3>生成记录</h3>
          <button class="btn btn-sm" :disabled="runsLoading" @click="loadRuns()">
            {{ runsLoading ? '刷新中…' : '刷新' }}
          </button>
        </div>
        <div v-if="runsError" class="text-sm" style="color: var(--danger, #d33)">{{ runsError }}</div>
        <div v-else-if="!runs.length" class="text-sm text-muted">
          还没有生成记录。每次生成都会在这里留一条（关窗或退出也保留）。
        </div>
        <div
          v-for="run in runs"
          :key="run.run_id"
          class="flex items-center gap-2"
          style="padding: 6px 0"
        >
          <span class="text-sm">{{ runStatusText(run.status) }}</span>
          <span class="text-sm text-muted">{{ run.kind === 'shooting_script' ? '分镜脚本' : '图文文案' }}</span>
          <span class="text-sm text-muted">{{ formatTime(run.created_at) }}</span>
          <span v-if="run.error_code" class="text-sm text-muted">（{{ run.error_code }}）</span>
          <span style="flex: 1" />
          <button
            v-if="run.status === 'failed'"
            class="btn btn-sm"
            :disabled="marketing.contentGenStreaming || marketing.gatewayWaiting || genStarting"
            @click="retryRun(run)"
          >
            重试
          </button>
        </div>
      </div>

      <!-- 内容列表 -->
      <div class="card">
        <div class="flex items-center justify-between" style="margin-bottom: 12px">
          <h3>内容</h3>
          <div class="tabs">
            <button class="tab" :class="{ on: filterStatus === '' }" @click="setFilter('')">全部</button>
            <button
              v-for="s in CONTENT_STATUSES"
              :key="s"
              class="tab"
              :class="{ on: filterStatus === s }"
              @click="setFilter(s)"
            >
              {{ CONTENT_STATUS_LABELS[s] }}
            </button>
          </div>
        </div>
        <div v-if="listLoading && !marketing.contents.length" class="text-sm text-muted">加载中…</div>
        <div v-else-if="!marketing.contents.length" class="text-sm text-muted">
          还没有内容。点上方「生成 3 个版本」试试，或先想一个选题。
        </div>
        <div v-else class="items">
          <div
            v-for="c in pagedContents"
            :key="c.id"
            class="item"
            :class="{ on: editor?.id === c.id }"
            @click="openEditor(c)"
          >
            <span class="badge">{{ CONTENT_STATUS_LABELS[c.status] || c.status }}</span>
            <span class="badge" :class="c.content_type === 'shooting_script' ? 'badge-ai' : 'badge-plain'">
              {{ c.content_type === 'shooting_script' ? '分镜脚本' : '图文' }}
            </span>
            <!-- 场景徽标：营销是默认口径不占位置，其余场景要能一眼看出「这条不是商家广告」 -->
            <span v-if="c.scene && c.scene !== 'marketing'" class="badge badge-plain">
              {{ sceneLabelOf(c.scene) }}
            </span>
            <span class="badge badge-plain">{{ PLATFORM_LABELS[c.platform || ''] || '未选平台' }}</span>
            <span class="item-title">{{ c.title || c.topic || '（无标题草稿）' }}</span>
            <span v-if="c.status === 'published' && c.published_at" class="text-sm text-muted">发布于 {{ formatTime(c.published_at) }}</span>
            <span class="item-time text-sm text-muted">{{ formatTime(c.updated_at) }}</span>
            <button class="btn btn-sm btn-danger" @click.stop="askRemoveItem(c)">删除</button>
          </div>
        </div>
        <div v-if="marketing.contents.length > PAGE_SIZE" class="flex items-center gap-2 mt-3">
          <button class="btn btn-sm" :disabled="page <= 1" @click="page -= 1">上一页</button>
          <span class="text-sm text-muted">
            第 {{ page }} / {{ totalPages }} 页（共 {{ marketing.contents.length }} 条）
          </span>
          <button class="btn btn-sm" :disabled="page >= totalPages" @click="page += 1">下一页</button>
        </div>
      </div>
    </template>

    <!-- 编辑弹窗：用插件内 ModalShell（固定头部 / 右上角关闭 / ESC / 焦点归还） -->
    <ModalShell v-if="editor" title="编辑内容" width="780px" @close="onModalClose()">
      <template #header-extra>
        <!-- 编辑器顶部先标场景：同一份正文在「营销推广」和「个人分享」下的事实来源不同，不能看混 -->
        <span class="badge badge-plain">场景：{{ sceneLabelOf(editor.scene) }}</span>
        <span class="badge">{{ CONTENT_STATUS_LABELS[editor.status] || editor.status }}</span>
      </template>
        <!-- 内容工作流：草稿 → 审核中 → 已通过 → 已发布；主按钮 = 当前状态的下一步 -->
        <div class="workflow-bar">
          <template v-if="editor.status !== 'archived'">
            <span
              v-for="(stage, i) in CONTENT_WORKFLOW_STAGES"
              :key="stage.key"
              class="wf-stage"
              :class="{ done: i < workflowIndex, current: i === workflowIndex }"
            >
              {{ stage.label }}
            </span>
          </template>
          <span v-else class="wf-stage current">已归档</span>
          <span style="flex: 1"></span>
          <button
            v-if="editorPrevious"
            class="btn"
            :disabled="saving"
            :title="editorPrevious.hint"
            @click="runEditorPrevious()"
          >
            {{ editorPrevious.label }}
          </button>
          <button
            v-if="editorNext && editorNext.key !== 'done' && editorNext.key !== 'unknown'"
            class="btn btn-primary"
            :disabled="saving || imagePlanBlocking"
            :title="imagePlanBlocking ? '先选一套配图方案，或取消配图流程' : editorNext.hint"
            @click="runEditorNext()"
          >
            {{ editorNext.label }}
          </button>
          <span v-else-if="editorNext" class="text-sm text-muted">{{ editorNext.hint }}</span>
        </div>
        <div
          v-if="editorNext && editorNext.key !== 'done' && editorNext.key !== 'unknown'"
          class="text-sm text-muted"
          style="margin-top: 2px"
        >
          {{ editorNext.hint }}
        </div>
        <div v-if="imagePlanBlocking" class="alert alert-warning image-plan-blocking">
          配图方案还没选：先在下方选一套方案（或点「取消」退出配图流程），再点「{{ editorNext?.label || '下一步' }}」。
        </div>

        <!-- 已通过/已发布：直接给发布要用的复制动作（正文 + 配图） -->
        <!-- 已通过/已发布：直接给发布要用的复制动作（正文 + 配图）；
             说明放 title（hover 提示），不再占一行文字 -->
        <div
          v-if="editor.status === 'approved' || editor.status === 'published'"
          class="copy-row"
        >
          <button class="btn" title="复制正文，可直接粘贴到小红书/抖音发布页" @click="copyEditorText()">
            复制正文
          </button>
          <button
            class="btn"
            title="把配图以 PNG 写入剪贴板，可直接粘贴到发布页"
            :disabled="copyingImage || imageBusy"
            @click="copyEditorImage()"
          >
            {{ copyingImage ? '复制中…' : imageBusy ? '配图生成中…' : '复制配图' }}
          </button>
        </div>

        <!-- M3a：配图。L1 真出图；skill 不在/没 Key/调用失败 → 显式降级成提示词卡（不静默换图）。
             2026-12-11 用户反馈：文案生成失败留下的空草稿也能点「生成配图」——流程不对。
             现在只有「已有正文 或 已有生成版本」才允许配图；空草稿（失败占位）先提示去重试/写正文。 -->
        <div v-if="editor && !imageCopyReady" class="alert alert-warning image-copy-blocked">
          文案还没生成成功，暂时不能生成配图。请先用上方「生成记录 → 重试」把文案生成出来，
          或直接在标题/正文里写好内容后再配图。
        </div>
        <div class="gen-row" v-if="editor && imageCopyReady">
          <span class="gen-label">配图</span>
          <div class="tabs">
            <button
              v-for="n in 4"
              :key="n"
              class="tab"
              :class="{ on: imageCount === n }"
              :disabled="imageBusy"
              @click="setImageCount(n)"
            >
              {{ n }} 张
            </button>
          </div>
          <button class="btn" :disabled="imageBusy" @click="openImagePromptConfirm()">
            {{ imageBusy ? '生成中…' : '生成配图' }}
          </button>
        </div>

        <!-- 生图提示词：默认自动派生（选题 + 正文首句，≤160 字），可改；留空回落默认 -->
        <div class="gen-row" v-if="imageCopyReady" style="margin-top: 4px">
          <span class="gen-label">描述</span>
          <input
            class="form-input"
            :maxlength="IMAGE_PROMPT_MAX"
            v-model="imagePromptDraft"
            @input="imagePromptEdited = true"
            placeholder="画面描述：主体 / 场景 / 风格（留空自动生成）"
            title="这里只写画面，不写营销文案；画面比例句由生成器追加，画质词可在确认页自行改"
          />
          <button class="btn" :disabled="imageBusy" @click="resetImagePrompt()">恢复默认</button>
          <label class="text-sm text-muted image-quality-toggle" title="每次生成后多一次多模态调用（最多 4 张图）">
            <input type="checkbox" v-model="imageQualityEnabled" />
            生成后质检
          </label>
        </div>

        <!-- 方案提案：先选风格 + 分页编排，再进逐页确认；避免生成完才后悔 -->
        <div v-if="imageProposalOpen" class="image-confirm">
          <div class="text-sm text-muted">
            先选一套方案（风格 + 分页 + 每页文字），选完还能逐页改提示词、上传参考图。
          </div>
          <div class="image-proposal-list">
            <div v-for="p in imagePlanProposals" :key="p.key" class="slot">
              <div class="slot-head">
                <strong>{{ p.styleName }}</strong>
                <span class="text-sm text-muted">{{ p.reason }}</span>
              </div>
              <div class="text-sm text-muted image-plan-roles">
                {{ p.pages.map((pg) => roleName(pg.role)).join(' → ') }}
              </div>
              <div class="text-sm text-muted image-plan-pages">
                <div v-for="(pg, pi) in p.pages" :key="pi">
                  {{ pi + 1 }}. {{ roleName(pg.role) }}：{{ pg.summary || pg.title || pg.points.join('、') || pg.visual }}
                </div>
              </div>
              <div class="gen-row">
                <button class="btn btn-primary" :disabled="imageBusy" @click="applyImageProposal(p)">用这套方案</button>
              </div>
            </div>
          </div>
          <div class="gen-row image-confirm-actions">
            <button class="btn" :disabled="planSuggestBusy" @click="suggestPlansByAI()">
              {{ planSuggestBusy ? 'AI 生成中…' : 'AI 按文案再出方案' }}
            </button>
            <button class="btn" :disabled="imageBusy" @click="cancelImagePromptConfirm()">取消</button>
          </div>
        </div>

        <!-- 逐页确认：用途（封面/内容页/细节/对比…）+ 提示词 + 参考图，确认后才花钱生成 -->
        <div v-if="imageConfirmOpen" class="image-confirm">
          <div class="gen-row">
            <span class="gen-label">整组风格</span>
            <select class="form-select" v-model="imagePlanStyleId" :disabled="imageBusy" @change="onImagePlanStyleChange()">
              <option v-for="s in allImageStyles" :key="s.id" :value="s.id">{{ s.name }}</option>
            </select>
            <button class="btn" :disabled="imageBusy" @click="resetImageConfirmDrafts()">按风格重算</button>
            <button class="btn" :disabled="imageBusy" @click="reopenImageProposals()">重新提案</button>
            <button class="btn" :disabled="styleLearnBusy" @click="toggleStyleLearn()">
              {{ styleLearnOpen ? '收起风格学习' : '从参考图学风格' }}
            </button>
            <button class="btn" :disabled="styleLockBusy || imageBusy" @click="toggleImageStyleLock()">
              {{ imageStyleLockId ? '取消账号锁定' : '锁定为账号默认' }}
            </button>
            <span v-if="imageStyleLockId" class="text-sm text-muted">已锁定</span>
            <button
              class="btn"
              :disabled="imageBusy || !imagePlanPages.length"
              title="会额外生成 3 张封面（不同风格），生成完选一版回填正稿"
              @click="startCoverAb()"
            >
              {{ imageAbMode ? '取消封面 A/B' : '封面 A/B 试稿' }}
            </button>
          </div>
          <div v-if="imageAbMode" class="text-sm text-muted">
            A/B 模式：当前会生成 {{ imageAbMode.pages.length }} 张封面（不同风格，额外一次生成费用）；全部成功后选一版回填正稿。
          </div>
          <div class="text-sm text-muted">
            共 {{ imagePlanPages.length }} 页，按用途逐页生成；每页提示词可改，也可上传参考图（图生图）。
          </div>
          <div v-for="(page, i) in imagePlanPages" :key="i" class="image-confirm-item">
            <div class="gen-row">
              <label class="text-sm">第 {{ i + 1 }} 页</label>
              <select
                class="form-select"
                v-model="page.role"
                :disabled="imageBusy || Boolean(imageAbMode)"
                title="A/B 试稿期间不能改用途；先取消 A/B 或选版回填"
                @change="onImagePageRoleChange(i)"
              >
                <option v-for="r in IMAGE_ROLES" :key="r.id" :value="r.id">{{ r.name }}</option>
              </select>
              <label class="btn btn-sm image-ref-upload" :class="{ disabled: imageBusy || Boolean(imageAbMode) }">
                上传参考图
                <input
                  type="file"
                  accept=".png,.jpg,.jpeg,.webp"
                  class="image-ref-input"
                  :disabled="imageBusy || Boolean(imageAbMode)"
                  @change="onPageReferenceChange(i, $event)"
                />
              </label>
              <span v-if="page.references.length" class="text-sm text-muted">{{ page.references.length }}/3 张</span>
              <button
                v-if="page.references.length"
                class="btn btn-sm"
                :disabled="imageBusy || Boolean(imageAbMode)"
                @click="applyReferencesToAllPages(i)"
              >
                应用到全部页
              </button>
            </div>
            <div v-if="page.references.length" class="image-ref-thumbs">
              <span v-for="(ref, ri) in page.references" :key="ri" class="image-ref-thumb">
                <img :src="ref" alt="参考图" />
                <button class="image-ref-remove" :disabled="imageBusy" @click="removePageReference(i, ri)">×</button>
              </span>
            </div>
            <textarea
              v-model="imagePromptConfirmDrafts[i]"
              class="form-textarea"
              rows="3"
              :maxlength="IMAGE_FINAL_PROMPT_MAX"
              :disabled="imageBusy"
              placeholder="这一页的最终提示词（可改）"
            />
            <!-- 图上实际文字：直接解析上方最终提示词（与真正发送的内容同源），
                 比只显示方案页标题更可信；被按用途压缩时明确提示用户可改提示词。 -->
            <div v-if="imagePageTextHints[i]" class="text-sm image-text-hint">
              <span class="text-muted">图上文字：{{ imagePageTextHints[i]?.preview }}</span>
              <span v-if="imagePageTextHints[i]?.clipped" class="image-text-clipped">
                （与方案原标题/要点不完全一致：按用途压缩，或你改过提示词；可直接改上方提示词调整）
              </span>
            </div>
            <div v-else class="text-sm text-muted image-text-hint">这一页不出文字（纯画面）</div>
          </div>
          <div class="gen-row image-confirm-actions">
            <button class="btn btn-primary" :disabled="imageBusy || imageRefPending > 0" @click="confirmGenerateImages()">
              {{ imageBusy ? '生成中…' : imageRefPending > 0 ? '参考图读取中…' : '确认生成' }}
            </button>
            <button class="btn" :disabled="imageBusy" @click="resetImageConfirmDrafts()">恢复默认</button>
            <button class="btn" :disabled="imageBusy" @click="cancelImagePromptConfirm()">取消</button>
          </div>
        </div>

        <!-- P1：从参考图学风格（多模态提取配色/字体/构图/氛围 → 存本地风格库） -->
        <div v-if="styleLearnOpen" class="image-confirm">
          <div class="text-sm text-muted">
            上传 1–5 张喜欢的封面/图片，AI 提取配色、字体、构图、装饰与氛围；保存后可在「整组风格」里直接选用。
          </div>
          <div class="gen-row">
            <label class="btn btn-sm image-ref-upload" :class="{ disabled: styleLearnBusy }">
              选择参考图
              <input
                type="file"
                accept=".png,.jpg,.jpeg,.webp"
                multiple
                class="image-ref-input"
                :disabled="styleLearnBusy"
                @change="onStyleLearnFiles"
              />
            </label>
            <span class="text-sm text-muted">{{ styleLearnRefs.length }}/5 张</span>
            <button
              class="btn"
              :disabled="styleLearnBusy || !styleLearnRefs.length"
              @click="learnStyleFromRefs()"
            >
              {{ styleLearnBusy ? '学习中…' : '开始学习' }}
            </button>
            <button class="btn" :disabled="styleLearnBusy" @click="toggleStyleLearn()">取消</button>
          </div>
          <div v-if="styleLearnRefs.length" class="image-ref-thumbs">
            <span v-for="(ref, ri) in styleLearnRefs" :key="ri" class="image-ref-thumb">
              <img :src="ref" alt="风格参考图" />
              <button class="image-ref-remove" :disabled="styleLearnBusy" @click="removeStyleLearnRef(ri)">×</button>
            </span>
          </div>
          <div v-if="styleLearnDraft" class="image-key-detail">
            <label class="text-sm">风格名</label>
            <input v-model="styleLearnDraft.name" class="form-input" maxlength="20" />
            <label class="text-sm">一句话说明</label>
            <input v-model="styleLearnDraft.tagline" class="form-input" maxlength="40" />
            <label class="text-sm">视觉提示词（可改，保存后进风格库）</label>
            <textarea v-model="styleLearnDraft.prompt" class="form-textarea" rows="4" maxlength="800" />
            <div class="gen-row">
              <button class="btn btn-primary" :disabled="styleLearnBusy" @click="saveLearnedStyle()">保存到风格库</button>
            </div>
          </div>
          <div v-if="learnedImageStyles.length" class="image-key-detail">
            <div class="text-sm text-muted">已保存的学到的风格：</div>
            <div v-for="style in learnedImageStyles" :key="style.id" class="gen-row">
              <span class="text-sm">{{ style.name }}</span>
              <span class="text-sm text-muted">{{ style.tagline }}</span>
              <span class="image-key-spacer" />
              <button class="btn btn-danger" :disabled="styleLearnBusy" @click="deleteLearnedStyle(style)">删除</button>
            </div>
          </div>
        </div>

        <!-- M3a：Key 设置入口。默认折叠：绝大多数情况复用模型配置里的 ark- Key。
             折叠态只留「状态（括号小字）」，展开/收起用最右侧的 ^ 符号（不是按钮，少一个视觉噪音）。 -->
        <div class="gen-row image-key-row">
          <span class="gen-label">配图 Key</span>
          <span class="text-sm text-muted image-key-status">（{{ imageKeyStatusBrief }}）</span>
          <span class="image-key-spacer" />
          <span
            class="image-key-caret"
            :class="{ 'is-expanded': imageKeyExpanded }"
            role="button"
            tabindex="0"
            :aria-expanded="imageKeyExpanded"
            aria-label="展开或收起配图 Key 设置"
            :title="imageKeyExpanded ? '收起 Key 设置' : '展开 Key 设置'"
            @click="toggleImageKeyExpanded()"
            @keydown.enter.prevent="toggleImageKeyExpanded()"
            @keydown.space.prevent="toggleImageKeyExpanded()"
          >
            ^
          </span>
        </div>

        <template v-if="imageKeyExpanded">
          <div class="gen-row image-key-detail">
            <span class="gen-label" />
            <input
              class="form-input"
              type="password"
              autocomplete="off"
              maxlength="256"
              :disabled="!imageKeyStatus.available"
              v-model="imageKeyDraft"
              placeholder="ark-...（只存本机 safeStorage，不写配置/日志）"
            />
            <button
              class="btn"
              :disabled="imageKeyBusy || !imageKeyStatus.available || !imageKeyDraft.trim()"
              @click="saveImageKey()"
            >
              保存
            </button>
            <button
              v-if="imageKeyStatus.source === 'plugin'"
              class="btn btn-danger"
              :disabled="imageKeyBusy"
              @click="clearImageKeyHandler()"
            >
              清除
            </button>
          </div>

          <!-- 口径说明：Seedream 只走火山方舟 Agent Plan（模型默认 Flash/PRO），别的厂商 Key 用不了 -->
          <div class="text-sm text-muted image-key-hint">
            配图使用火山方舟 Seedream 5.0（默认 Flash，可切 Pro），需要方舟 Agent Plan 的 Ark Key（ark-
            开头）；其他厂商的 Key 不能用于生图。
            <template v-if="!imageKeyStatus.available">本机无法单独保存，可到模型配置页配置一个方舟 provider。</template>
            <template v-if="imageKeyStatus.source === 'none' && imageKeyStatus.capability && !imageKeyStatus.capability.arkProvider">
              当前模型（{{ imageKeyStatus.capability.provider }}<template v-if="imageKeyStatus.capability.model">
                /{{ imageKeyStatus.capability.model }}</template
              >）不是方舟系，请单独配置 Ark Key，或到模型配置页配置一个方舟 provider。
            </template>
          </div>
        </template>

        <DismissibleAlert v-if="imageError" type="danger" class="err" @dismiss="imageError = ''">{{ imageError }}</DismissibleAlert>
        <div v-if="imageResult" class="text-sm" style="margin-top: 8px">
          <template v-if="imageResult.level === 'L3'">
            <span class="text-muted">未生成图片（{{ imageReasonText }}）。下面是配图提示词，可复制到任意生图工具：</span>
          </template>
          <template v-else>
            <span class="text-muted">已生成 {{ imageResult.images.length }} 张（耗时 {{ imageResult.durationMs }}ms）</span>
            <span v-if="(imageResult.failedCount ?? 0) > 0" class="text-sm image-failed-note">
              · {{ imageResult.failedCount }} 张未生成（可修改提示词后重新生成）
            </span>
            <span v-if="qualityBusy" class="text-sm text-muted">· 质检中…</span>
            <button
              v-if="exportableImageCount > 0"
              class="btn btn-sm image-export-btn"
              :disabled="exportBusy"
              @click="exportCurrentImages()"
            >
              {{ exportBusy ? '导出中…' : '导出发布包' }}
            </button>
          </template>
        </div>
        <div v-if="imageResult && imageResult.level === 'L1'" class="gen-slots">
          <div v-for="(img, i) in imageResult.images" :key="i" class="slot">
            <div class="text-sm text-muted image-slot-title">
              第 {{ (img.promptIndex ?? i) + 1 }} 张
            </div>
            <img
              v-if="img.assetRel && imageDataUrls[img.assetRel]"
              :src="imageDataUrls[img.assetRel]"
              alt="配图"
              class="image-result-thumb"
            />
            <div v-else class="text-sm text-muted">
              {{ img.downloadOk ? '图片已落盘（路径见下）' : '下载失败，可用原链接' }}
            </div>
            <div v-if="img.localPath" class="text-sm image-local-path">
              {{ img.localPath }}
            </div>
            <div
              v-if="imageQualityByIndex[img.promptIndex ?? i]"
              class="image-quality-badge"
              :title="imageQualityByIndex[img.promptIndex ?? i].issues.join('；') || '没有明显问题'"
            >
              <span>质检 {{ imageQualityByIndex[img.promptIndex ?? i].score }} 分</span>
              <span
                v-if="imageQualityByIndex[img.promptIndex ?? i].issues.length"
                class="text-sm text-muted"
              >
                · {{ imageQualityByIndex[img.promptIndex ?? i].issues[0] }}
              </span>
            </div>
            <button
              v-if="imageAbReady && imageAbMode"
              class="btn btn-sm image-ab-pick"
              :disabled="imageBusy"
              @click="applyAbVariant(img.promptIndex ?? i)"
            >
              用第 {{ (img.promptIndex ?? i) + 1 }} 版当封面
            </button>
            <DismissibleAlert v-if="imageReadError" type="danger" class="err" @dismiss="imageReadError = ''">{{ imageReadError }}</DismissibleAlert>
            <div v-if="!img.downloadOk && img.url" class="text-sm">{{ img.url }}</div>
          </div>
        </div>
        <!-- 本次实际发给模型的提示词（仅 L1：L3 根本没发出去，由下方提示词卡负责展示拟用词） -->
        <div
          v-if="imageResult?.level === 'L1' && imageSentPrompts.length"
          class="text-sm text-muted image-sent-list"
          title="这是实际发给生成器的完整提示词（逐张一条，已含自动追加的画面句；生成器不会再隐藏追加）"
        >
          <div v-for="(sent, i) in imageSentPrompts" :key="i" class="image-sent-item">
            <template v-if="imageSentPrompts.length > 1">
              第 {{ i + 1 }} 张<template v-if="(imageResult?.failedIndexes ?? []).includes(i)">
                <span class="image-failed-note">（未生成）</span></template
              >：
            </template>
            {{ sent }}
            <button class="btn btn-sm copy-inline" @click="copyImagePrompt(sent)">复制</button>
          </div>
        </div>

        <div v-if="imageResult && imageResult.level === 'L3'" style="margin-top: 8px">
          <div v-for="(card, i) in imageResult.cards" :key="i" style="margin-bottom: 6px">
            <div class="text-sm text-muted">{{ card.note }} · {{ card.aspect }}</div>
            <div class="text-sm" style="word-break: break-all">{{ card.prompt }}</div>
            <button class="btn btn-sm" @click="copyImagePrompt(card.prompt)">复制提示词</button>
          </div>
        </div>

        <!-- M3c-1：历史配图（落索引后可回显；之前刷新一次就丢） -->
        <div v-if="visibleImageHistory.length" style="margin-top: 10px">
          <div class="text-sm text-muted">
            历史配图（最近 {{ visibleImageHistory.length }} 张，刷新/重开后仍保留）
          </div>
          <div class="gen-slots">
            <div
              v-for="rec in visibleImageHistory"
              :key="rec.id"
              class="slot"
              :title="rec.prompt || ''"
            >
              <img
                v-if="imageHistoryUrls[rec.runId + ':' + rec.assetRel]"
                :src="imageHistoryUrls[rec.runId + ':' + rec.assetRel]"
                alt="历史配图"
                style="width: 100%; max-height: 180px; object-fit: contain; border-radius: 8px"
              />
              <div v-else class="text-sm text-muted">图片未能读取（可看本地路径）</div>
              <div v-if="rec.localPath" class="text-sm" style="word-break: break-all">{{ rec.localPath }}</div>
              <button
                v-if="rec.prompt"
                class="btn btn-sm"
                title="把这句提示词填回「描述」，可改完再生成"
                @click="useHistoryPrompt(rec)"
              >
                用此提示词
              </button>
            </div>
          </div>
        </div>

        <div class="edit-grid">
          <input class="form-input" placeholder="标题" v-model="editor.title" />
          <input class="form-input" placeholder="选题/主题" v-model="editor.topic" />
          <div class="gen-row">
            <span class="gen-label">平台</span>
            <div class="tabs">
              <button
                v-for="p in CONTENT_PLATFORM_OPTIONS"
                :key="p.key"
                class="tab"
                :class="{ on: editor.platform === p.key }"
                @click="editor.platform = p.key"
              >
                {{ p.label }}
              </button>
            </div>
          </div>
          <textarea class="form-textarea" rows="12" placeholder="正文…" v-model="editor.content"></textarea>
          <div v-if="editorPriceWarn" class="alert alert-warning price-warn">
            ⚠️ 正文疑似包含价格：发布前请人工核对数字（资料与成稿都要对得上）。
          </div>
        </div>

        <!-- M1：驳回并按意见重写。要点是「带上上一版正文」，模型才能定点改而不是整篇重写；
             修订上限 3 次（超限直接编辑正文或新建，避免无限烧模型）。 -->
        <div
          class="gen-row"
          v-if="editor && (editor.status === 'review' || editor.status === 'draft') && editor.content"
        >
          <span class="gen-label">驳回</span>
          <input
            class="form-input"
            v-model="rejectNote"
            placeholder="写一句要改哪里（例：第二段太长；价格别写在正文里）"
          />
          <button
            class="btn"
            :disabled="saving || marketing.contentGenStreaming"
            @click="rejectAndRewrite()"
          >
            驳回并按意见重写
          </button>
        </div>

        <div class="edit-actions">
          <button class="btn btn-primary" :disabled="saving" @click="saveDraftEdit()">保存修改</button>
          <button v-if="editor.status === 'draft'" class="btn" :disabled="saving || imagePlanBlocking" @click="setStatus('review')">提交审核</button>
          <button v-if="editor.status === 'review'" class="btn" :disabled="saving || imagePlanBlocking" @click="setStatus('approved')">审核通过</button>
          <button v-if="editor.status === 'approved' || editor.status === 'draft'" class="btn" :disabled="saving || imagePlanBlocking" @click="markPublished()">标记已发布</button>
          <button v-if="editor.status !== 'archived'" class="btn" :disabled="saving" @click="setStatus('archived')">归档</button>
          <button v-else class="btn" :disabled="saving" @click="setStatus('draft')">恢复为草稿</button>
          <button class="btn" @click="regenOnEditor()" :disabled="marketing.contentGenStreaming || genStarting">
            {{ editor.content_type === 'shooting_script' ? '在此草稿上重新生成脚本' : '在此草稿上再生成 3 版' }}
          </button>
          <span v-if="marketing.contentGenStreaming" class="text-sm text-muted">
            生成中…（三路结果在页面顶部，关闭弹窗即可看到）
          </span>
        </div>
        <div v-if="editor.status === 'published'" class="gen-row" style="margin-top: 10px">
          <span class="gen-label">效果</span>
          <input
            class="form-input"
            style="flex: 1"
            placeholder="发布效果备注（可选，例：爆了 / 一般 / 没动静）——这是三期学习唯一的真实标签来源"
            v-model="editor.effect_note"
            @change="saveEffectNote()"
          />
        </div>
        <DismissibleAlert v-if="editError" type="danger" class="err" @dismiss="editError = ''">{{ editError }}</DismissibleAlert>

        <!-- 版本历史 -->
        <div class="versions">
          <div class="flex items-center justify-between" style="margin-bottom: 6px">
            <h4 style="margin: 0">版本历史</h4>
            <button class="btn btn-sm" :disabled="!dirty" @click="saveAsUserVersion()">把当前编辑存为新版本</button>
          </div>
          <div v-if="!versions.length" class="text-sm text-muted">暂无版本（AI 采纳/手动改稿后会有）</div>
          <div v-for="v in versions" :key="v.id" class="ver">
            <div class="ver-head">
              <span class="badge" :class="v.source === 'ai' ? 'badge-ai' : 'badge-success'">v{{ v.version }} · {{ v.source === 'ai' ? 'AI' : '手改' }}</span>
              <span class="text-sm text-muted">{{ formatTime(v.created_at) }}</span>
              <span style="flex: 1"></span>
              <button class="btn btn-sm" @click="useVersion(v)">用这版</button>
              <button class="btn btn-sm" @click="toggleDiff(v)">{{ diffFor === v.id ? '收起对比' : '对比当前' }}{{ diffFor === v.id ? ` (${diffStatsText})` : '' }}</button>
              <button class="btn btn-sm" @click="toggleVersionBody(v)">
                {{ expandedVersion === v.id ? '收起全文' : '查看全文' }}
              </button>
              <button class="btn btn-sm" @click="showPrompt(v)" v-if="v.source === 'ai'">当时提示词</button>
            </div>
            <pre v-if="diffFor === v.id" class="ver-body diff-body">
              <div
                v-for="(row, i) in diffRows"
                :key="i"
                :class="'diff-row diff-' + row.type"
              >
                {{ row.type === 'add' ? '+ ' : row.type === 'del' ? '- ' : '  ' }}{{ row.text }}
              </div>
            </pre>
            <pre v-if="expandedVersion === v.id" class="ver-body">{{ v.rendered_content || v.content }}</pre>
          </div>
          <!-- 文本生成提示词快照：按【段名】折叠，避免把 5 万字知识库整段摊开 -->
          <div v-if="promptText" class="prompt-box">
            <div class="prompt-head">
              <span class="text-sm text-muted">
                文本生成提示词快照 · 共 {{ promptText.length }} 字符 · {{ promptSections.length }} 段
              </span>
              <span style="flex: 1"></span>
              <button class="btn btn-sm" @click="copyPromptText()">复制全文</button>
            </div>
            <div v-for="(section, i) in promptSections" :key="i" class="prompt-section">
              <button class="prompt-sec-head" @click="togglePromptSection(i)">
                <span>{{ section.title }}</span>
                <span class="text-sm text-muted">
                  {{ section.chars }} 字符 · {{ expandedPrompt[i] ? '收起' : '展开' }}
                </span>
              </button>
              <pre v-if="expandedPrompt[i]" class="ver-body prompt-text">{{ section.body }}</pre>
            </div>
          </div>
        </div>
    </ModalShell>

    <!-- 只出封面：独立工作室（自己渲染 ModalShell，页面只负责开关） -->
    <CoverStudio v-if="coverOpen" @close="coverOpen = false" />

    <!-- 通用二次确认（插件内联实现：不 import 宿主组件，避免 pluginUiHostImport ratchet +1） -->
    <div
      v-if="confirmDialog.open"
      class="modal-overlay"
    >
      <div class="modal-card modal-sm" role="dialog" aria-modal="true" :aria-label="confirmDialog.title">
        <div class="modal-header">
          <h4>{{ confirmDialog.title }}</h4>
        </div>
        <div class="modal-body">
          <p class="modal-message text-sm text-muted">{{ confirmDialog.message }}</p>
        </div>
        <div class="modal-footer">
          <button class="btn" @click="cancelConfirm()">取消</button>
          <button
            class="btn"
            :class="confirmDialog.danger ? 'btn-danger' : 'btn-primary'"
            @click="runConfirm()"
          >
            {{ confirmDialog.confirmText }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { diffLines, diffStats, type DiffRow } from '../versionDiff'
import {
  CONTENT_WORKFLOW_STAGES,
  contentWorkflowIndex,
  deriveGenerationSteps,
  nextContentAction,
  previousContentAction
} from '../generationSteps'
import {
  useMarketingStore,
  MarketingIpcError,
  ERROR_TEXT,
  BUSINESS_FIELD_LABELS,
  CONTENT_STATUSES,
  CONTENT_STATUS_LABELS,
  PRICE_SUSPECT_REGEX,
  type ContentItem,
  type ContentAngleSlot,
  type ContentVersion,
  type ContentRunRowView,
  type ImageGenResultView,
  type ContentImageItem,
  type LearnedImageStyleView
} from '../store'
import ModalShell from '../components/ModalShell.vue'
import CoverStudio from '../components/CoverStudio.vue'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'
import { IMAGE_PROMPT_MAX, deriveImagePrompt, normalizeImagePrompt } from '../imagePrompt'
import { stripComposedPrompt, IMAGE_FINAL_PROMPT_MAX } from '../../shared/promptText'
import {
  IMAGE_STYLES,
  IMAGE_ROLES,
  buildImagePlanProposals,
  composePagePrompt,
  findImageRole,
  findImageStyle,
  parsePromptTextSection,
  rebuildPagePrompt,
  rebuildPlanPrompts,
  type ImagePagePlan,
  type ImagePlanProposal,
  type ImageStyle
} from '../imagePlan'
import { BUSINESS_LINE_LABELS, deriveBusinessLine, type BusinessLine } from '../../shared/businessLine'
import {
  CONTENT_SCENES,
  CONTENT_SCENE_HINTS,
  CONTENT_SCENE_LABELS,
  DEFAULT_CONTENT_SCENE,
  isContentScene,
  type ContentScene
} from '../../shared/scenes'
import { initialPromptExpanded, splitPromptSections } from '../promptSections'
import { priceConflictPrompt } from '../../domain/priceConflict'
import { useProjectSwitcher } from '../composables/useProjectSwitcher'
import { useToast } from '@umi/plugin-sdk/client-official'
import { consumeContentPrefill, type HotTopicPayload } from '@umi/plugin-sdk/client-official'

const marketing = useMarketingStore()
const switcher = useProjectSwitcher()
const { showToast } = useToast()

const CONTENT_PLATFORM_OPTIONS = [
  { key: 'xiaohongshu', label: '小红书' },
  { key: 'douyin', label: '抖音' }
] as const

const PLATFORM_LABELS: Record<string, string> = {
  xiaohongshu: '小红书',
  douyin: '抖音'
}

/** 双平台工作流口径（Commit 10）：成稿组成 + 抖音文案层边界 + 均人工复制发布 */
const PLATFORM_WORKFLOW_HINTS: Record<string, string> = {
  xiaohongshu:
    '产出图文笔记：标题 + 正文 + 话题标签；封面/配图可用编辑弹窗里的「配图」生成（火山方舟 Seedream）或自行准备，人工复制发布',
  douyin: '只做文案层：口播脚本 + 标题 + 话题标签，不做视频；成稿后自行拍摄、人工复制发布'
}

/** 归属域校验（平台只从 tab 选项取值；热点 prefill 的真值在 11 上线后才来，同样先过这道） */
function isContentPlatform(value: string): boolean {
  return CONTENT_PLATFORM_OPTIONS.some((o) => o.key === value)
}

const platformHint = computed(() => PLATFORM_WORKFLOW_HINTS[platform.value] ?? '')

// ── 生成表单 ──
const platform = ref<string>('xiaohongshu')
const topic = ref('')
const customer = ref('')
/** 产物类型（post=三路图文；shooting_script=单路分镜脚本） */
const contentType = ref<'post' | 'shooting_script'>('post')
/**
 * 业务线（shooting_script 专用）：只由商家资料里的 industry 推导，不再提供手选。
 * 写死的「摄影/服饰/AI」选项与老板真实行业无关时只会误导，且占了表单一行；
 * 未知行业走「通用」，行业原文由主进程 businessLineText 一并注入 prompt。
 */
const businessLine = computed<BusinessLine | null>(() => deriveBusinessLine(marketing.currentProject?.industry ?? null))
const businessLineLabel = computed(() => (businessLine.value ? BUSINESS_LINE_LABELS[businessLine.value] : '通用'))
/** 价格核对已提示过的正文签名：同一正文第二次点发布才放行（避免误报卡死老板） */
const priceConflictSignature = ref('')

function setContentType(type: 'post' | 'shooting_script'): void {
  contentType.value = type
  // 分镜脚本本质是抖音口播场景：切过去带选抖音（老板仍可手动切回小红书）
  if (type === 'shooting_script' && platform.value !== 'douyin') platform.value = 'douyin'
}

// ── 口吻/场景（营销推广=默认，其余场景不注入商家资料、只用素材/要点） ──
/** 本次生成的口吻/场景；默认营销推广（与主进程 DEFAULT_CONTENT_SCENE 同源） */
const contentScene = ref<ContentScene>(DEFAULT_CONTENT_SCENE)
/** 非营销场景的「素材/要点」：唯一事实来源，随生成/重试/修订一起下发 */
const sceneMaterials = ref('')
/** 「只出封面」工作室开关（CoverStudio 自己渲染弹窗，页面只负责开关） */
const coverOpen = ref(false)

function sceneLabelOf(scene: string): string {
  return CONTENT_SCENE_LABELS[scene] ?? scene
}

function setScene(scene: ContentScene): void {
  if (!isContentScene(scene)) return
  contentScene.value = scene
  // 分镜脚本是营销口播产物，场景模式没有商家资料可拆镜头：切走时强制回图文，
  // 否则表单隐藏了脚本 tab、却仍带着 shooting_script 去生成（用户看不到已失效的选项）。
  if (scene !== 'marketing') contentType.value = 'post'
}

const genError = ref('')
const adopted = reactive<Record<string, boolean>>({})
/** 已采用的版数（步骤条第 4 步用） */
const adoptedCount = computed(() => Object.values(adopted).filter(Boolean).length)
/** 生成步骤（纯函数推导；资料包/生成/落库/采用） */
const genSteps = computed(() =>
  marketing.contentGen
    ? deriveGenerationSteps({
        angles: marketing.contentGen.angles,
        knowledgeIncluded: marketing.contentGen.pack?.knowledgeIncluded ?? 0,
        knowledgeTotal: marketing.contentGen.pack?.knowledgeTotal ?? 0,
        // 资料包没就绪（生成失败/还在建）时步骤条不能显示「已完成」
        packReady: Boolean(marketing.contentGen.pack),
        // 场景模式不注入商家资料：步骤条要换素材口径（否则会说「商家资料库暂无资料」）
        scene: marketing.contentGen.scene,
        adoptedCount: adoptedCount.value,
        streaming: marketing.contentGenStreaming
      })
    : []
)
/** 采用后的下一步提示（按该内容当前状态给，不写死「草稿」） */
const adoptedNextStepHint = computed(() => {
  const cid = marketing.contentGen?.contentId
  const status = marketing.contents.find((c) => c.id === cid)?.status ?? 'draft'
  return nextContentAction(status).hint
})
/** 裁剪原因：query 命中 → 关键词；没命中 → 最近优先（不再笼统说「按选题」） */
const truncationReasonText = computed(() => {
  const mode = marketing.contentGen?.pack?.retrievalMode
  if (mode === 'chunks') return '分块检索：优先注入与选题相关的片段（无命中时按资料顺序）'
  if (mode === 'recency') return '超预算已按最近优先裁剪'
  return '超预算已按关键词命中裁剪'
})

/** 编辑弹窗里的当前状态在流水线的位置 / 下一步动作 */
const workflowIndex = computed(() => contentWorkflowIndex(editor.value?.status))
const editorNext = computed(() => (editor.value ? nextContentAction(editor.value.status) : null))
/** 上一步：review/approved/published 才给；draft/archived 不显示 */
const editorPrevious = computed(() => (editor.value ? previousContentAction(editor.value.status) : null))
/** 配图方案还没选完时，编辑弹窗的「下一步」必须挡住（否则没选方案就提交审核）。
 * 只挡真正推进流程的 next（提交审核/审核通过/标记发布）；归档恢复、已完成不受影响。 */
const imagePlanBlocking = computed(() => {
  const key = editorNext.value?.key
  if (key !== 'submit-review' && key !== 'approve' && key !== 'publish') return false
  return imageProposalOpen.value || (imageConfirmOpen.value && imagePlanPages.value.length === 0)
})
/** 三路面板是否收起（收起后结果仍保留，可重新打开；区别于「丢弃」） */
const genCollapsed = ref(false)
/**
 * 是否正在发起「新一代」生成（IPC 往返窗口）。
 * 这期间 contentGen 还是上一轮的旧结果：必须禁用「采用为正文」，
 * 否则用户会把旧结果采纳进旧 contentId（审查 P2#4）。
 */
const genStarting = ref(false)
const prefill = ref<HotTopicPayload | null>(null)

// ── 列表 ──
const filterStatus = ref('')
const listLoading = computed(() => marketing.contentsLoading)

// ── 编辑器 ──
interface EditorState {
  id: string
  content_type: string
  title: string
  topic: string
  platform: string
  content: string
  status: string
  effect_note: string
  published_at: number | null
  /** M1：累计驳回重写次数（主进程记账，UI 只读；用于预判上限与文案） */
  revision_count: number | null
  /** 口吻/场景：顶部徽标展示 + 重新生成时沿用（不显式映射就会退回默认营销口吻） */
  scene: ContentScene
  /** 非营销场景的素材/要点；重新生成/驳回重写时一并下发 */
  materials: string | null
}
const editor = ref<EditorState | null>(null)
const editorSnapshot = ref('')
let versionsSeq = 0
const versions = ref<ContentVersion[]>([])
const expandedVersion = ref<string | null>(null)
const promptText = ref('')
/** 文本提示词快照分段（按【段名】折叠，避免 5 万字知识库整段摊开） */
const promptSections = computed(() => splitPromptSections(promptText.value))
const expandedPrompt = reactive<Record<number, boolean>>({})
watch(promptText, () => {
  const next = initialPromptExpanded(promptSections.value)
  for (const key of Object.keys(expandedPrompt)) delete expandedPrompt[key]
  Object.assign(expandedPrompt, next)
})
const saving = ref(false)
const editError = ref('')
/** #4 版本对比：当前展开对比的版本 id 与 diff 行 */
const diffFor = ref<string | null>(null)
const diffRows = ref<DiffRow[]>([])
/** #6 列表分页（渲染端切片；列表一次最多拉 listLimit 条） */
const PAGE_SIZE = 10
const page = ref(1)
const totalPages = computed(() => Math.max(1, Math.ceil(marketing.contents.length / PAGE_SIZE)))
const pagedContents = computed(() =>
  marketing.contents.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE)
)


const dirty = computed(() => {
  const e = editor.value
  if (!e) return false
  return editorSnapshot.value !== JSON.stringify([e.title, e.topic, e.platform, e.content])
})
const editorPriceWarn = computed(() => PRICE_SUSPECT_REGEX.test(editor.value?.content || ''))

function formatTime(ts: number | null | undefined) {
  if (!ts) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}

function errorText(slot: ContentAngleSlot): string {
  if (!slot.errorCode) return ''
  // errorMessage 里可能已带「（上游：…）」：通用文案后面也要附上，否则 5xx 只剩一句话
  const upstreamSuffix = slot.errorMessage ? `（${slot.errorMessage}）` : ''
  if (slot.errorCode === 'OPENCLAW_NOT_READY' || slot.errorCode === 'SETUP_REQUIRED') {
    return `${ERROR_TEXT[slot.errorCode]}（可在「环境初始化」检查 OpenClaw 后重试）${upstreamSuffix}`
  }
  return slot.errorMessage || ERROR_TEXT[slot.errorCode] || '生成失败'
}

async function reload() {
  const pid = marketing.currentProjectId
  if (!pid) return
  await marketing.loadContents(pid, filterStatus.value ? { status: filterStatus.value } : {})
}

function setFilter(s: string) {
  filterStatus.value = s
  page.value = 1
  reload()
}

async function doGenerate() {
  const pid = marketing.currentProjectId
  if (!pid) return
  genError.value = ''
  genCollapsed.value = false
  genStarting.value = true
  try {
    // 场景模式：内容类型只能是图文（分镜脚本已隐藏），且素材是唯一事实来源
    const isMarketingScene = contentScene.value === 'marketing'
    const contentTypeToUse = isMarketingScene ? contentType.value : 'post'
    const res = await marketing.generateContent(pid, {
      platform: platform.value,
      contentType: contentTypeToUse,
      businessLine: contentTypeToUse === 'shooting_script' ? businessLine.value || null : null,
      topic: topic.value.trim() || null,
      customer: isMarketingScene ? customer.value.trim() || null : null,
      // 场景/素材一起下发：主进程按场景决定是否注入商家资料（非营销只吃素材）
      scene: contentScene.value,
      materials: isMarketingScene ? null : sceneMaterials.value.trim() || null,
      // 热点 payload 只跟第一次生成（新建草稿）绑定
      sourceTopicId: prefill.value?.topicId ?? null
    })
    prefill.value = null
    if (res) {
      // 新一代已替换 contentGen：这时才清 adopted（旧 slot 已不存在，避免误采纳）
      for (const k of Object.keys(adopted)) delete adopted[k]
      showToast(
        contentTypeToUse === 'shooting_script' ? '分镜脚本生成中，完成后可采用' : '3 个版本生成中，完成一个可用一个',
        'success'
      )
      // F1：生成已落库，刷新记录（关窗/退出后再回来能看到这条）
      void loadRuns()
      // 新草稿要立刻出现在列表里：否则用户「生成完看不到内容」，也就打不开编辑弹窗去用配图。
      // 若当前在「审核中/已发布」等筛选下，先复位到「全部」，否则新草稿（draft）仍被过滤掉
      if (filterStatus.value) filterStatus.value = ''
      page.value = 1
      await reload()
    }
  } catch (e) {
    genError.value = e instanceof MarketingIpcError ? humanize(e) : (e as Error)?.message || '生成失败'
  } finally {
    genStarting.value = false
  }
}

/** 已通过/已发布时的复制动作（复制配图会把图片转 PNG 写进剪贴板，便于直接粘贴发布） */
const copyingImage = ref(false)

async function copyEditorText(): Promise<void> {
  const text = editor.value?.content ?? ''
  if (!text.trim()) {
    showToast('正文为空，没有可复制的内容', 'warning')
    return
  }
  try {
    await navigator.clipboard.writeText(text)
    showToast('正文已复制', 'success')
  } catch {
    showToast('复制失败，请手动选中正文', 'error')
  }
}

/**
 * 当前可复制的配图。
 * 本次 L1 结果在场时**只**取它自己的图：生成中/图还没读出来时返回 null，
 * 绝不回落到历史——否则「生成中点复制」会静默复制上一轮的图（审查 P2）。
 */
function latestImageDataUrl(): string | null {
  // 生成中（按钮已禁用，这里再防一层）：不能回落到历史图
  if (imageBusy.value) return null
  const current = imageResult.value
  if (current?.level === 'L1') {
    for (const img of current.images) {
      if (img.assetRel && imageDataUrls.value[img.assetRel]) return imageDataUrls.value[img.assetRel]
    }
    return null
  }
  const history = visibleImageHistory.value
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const rec = history[i]
    const url = imageHistoryUrls.value[rec.runId + ':' + rec.assetRel]
    if (url) return url
  }
  return null
}

/** dataURL → PNG Blob（剪贴板图片在 Chromium 只接受 image/png，jpeg 要转一次） */
async function dataUrlToPngBlob(dataUrl: string): Promise<Blob> {
  const img = new Image()
  img.src = dataUrl
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.naturalWidth
  canvas.height = img.naturalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('canvas 不可用')
  ctx.drawImage(img, 0, 0)
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('图片转换失败'))), 'image/png')
  })
}

async function copyEditorImage(): Promise<void> {
  const dataUrl = latestImageDataUrl()
  if (!dataUrl) {
    showToast('还没有可复制的配图：先在顶部「配图」生成，或打开有历史配图的草稿', 'warning')
    return
  }
  copyingImage.value = true
  try {
    const blob = await dataUrlToPngBlob(dataUrl)
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
    showToast('配图已复制（PNG）', 'success')
  } catch {
    showToast('复制配图失败：可改用「历史配图」里的本地路径手动插入', 'error')
  } finally {
    copyingImage.value = false
  }
}

/** 采用后「打开编辑」：内容可能刚 reload 过，找不到就再拉一次列表 */
async function openAdoptedEditor() {
  const cid = marketing.contentGen?.contentId
  if (!cid) return
  let item = marketing.contents.find((c) => c.id === cid) ?? null
  if (!item) {
    // 可能在「审核中/已发布」筛选下：reload 仍带同一筛选会永远找不到 → 先复位到全部
    filterStatus.value = ''
    page.value = 1
    await reload()
    item = marketing.contents.find((c) => c.id === cid) ?? null
  }
  if (!item) {
    showToast('找不到这条内容，请刷新列表后重试', 'error')
    return
  }
  await openEditor(item)
}

/** 编辑弹窗右上角的「下一步」= 当前状态对应的动作（与底部按钮同一套 handler） */
function runEditorNext() {
  if (imagePlanBlocking.value) {
    showToast('配图方案还没选完：先选一套方案，或点「取消」退出配图流程', 'warning')
    return
  }
  const key = editorNext.value?.key
  if (key === 'submit-review') return setStatus('review')
  if (key === 'approve') return setStatus('approved')
  if (key === 'publish') return markPublished()
  if (key === 'restore') return setStatus('draft')
}

/** 编辑弹窗右上角「上一步」：审核中→草稿、已通过→审核中、已发布→已通过 */
function runEditorPrevious() {
  const action = editorPrevious.value
  if (!action) return
  if (action.key === 'restore') return setStatus('draft')
  if (action.key === 'submit-review') return setStatus('review')
  if (action.key === 'approve') return setStatus('approved')
}

/** 弹窗关闭：未保存确认框开着时，ESC/遮罩只取消确认框（否则会重新 openConfirm 卡死） */
function onModalClose() {
  if (confirmDialog.open) {
    cancelConfirm()
    return
  }
  requestCloseEditor()
}

function humanize(e: MarketingIpcError): string {
  if (e.code === 'OPENCLAW_NOT_READY' || e.code === 'SETUP_REQUIRED') {
    return `${e.message}（可到「环境初始化」检查 OpenClaw）`
  }
  return e.message
}

/** 收起 ≠ 丢弃：只折叠面板，marketing.contentGen 里的三路文本仍保留，可重新打开/继续采纳 */
function closeGen() {
  genCollapsed.value = true
}

/** 真正丢弃本次生成结果（清空面板数据） */
function discardGen() {
  marketing.clearGenerate()
  genCollapsed.value = false
}

async function adoptSlot(slot: ContentAngleSlot) {
  const gen = marketing.contentGen
  if (!gen) return
  const pid = marketing.currentProjectId
  if (!pid) return
  try {
    // 只发 content：带 title:undefined 会被白名单层的 hasOwnProperty 当成「显式要改」→ 抹成 null
    // shooting_script：版本 JSON 已在主进程渲染为分镜清单，正文写回渲染文本（不是原始 JSON）
    const body = gen.contentType === 'shooting_script' ? slot.deliverable || slot.text : slot.text
    await marketing.updateContent(pid, gen.contentId, { content: body })
    adopted[slot.streamId] = true
    // 采纳只覆盖同一篇正文：清掉其它 slot 的「已采用」标记，避免两处按钮都指向同一篇
    for (const key of Object.keys(adopted)) if (key !== slot.streamId) delete adopted[key]
    showToast('已采用为正文（草稿），可直接点「打开编辑」继续', 'success')
    await reload()
    if (editor.value?.id === gen.contentId) await refreshEditorFromDb(gen.contentId)
  } catch (e) {
    showToast((e as Error)?.message || '采用失败', 'error')
  }
}

/** 解析失败软兜底：原始流文本已上屏删不掉，给复制入口（不落版本行） */
async function copySlotText(slot: ContentAngleSlot): Promise<void> {
  try {
    await navigator.clipboard.writeText(slot.text)
    showToast('原文已复制', 'success')
  } catch {
    showToast('复制失败，请手动选择槽位内文本', 'error')
  }
}

// ── 列表 → 编辑 ──
async function openEditor(c: ContentItem) {
  const pid = marketing.currentProjectId
  if (!pid) return
  editor.value = {
    id: c.id,
    content_type: c.content_type,
    title: c.title ?? '',
    topic: c.topic ?? '',
    platform: c.platform ?? '',
    content: c.content ?? '',
    status: c.status,
    effect_note: c.effect_note ?? '',
    published_at: c.published_at,
    revision_count: c.revision_count ?? 0,
    // 同 revision_count：必须显式映射，否则重新生成时场景/素材丢失，退回营销口吻
    scene: isContentScene(c.scene) ? c.scene : DEFAULT_CONTENT_SCENE,
    materials: c.materials
  }
  editorSnapshot.value = snapshotOf(editor.value)
  editError.value = ''
  promptText.value = ''
  expandedVersion.value = null
  // 配图结果按内容隔离：否则 A 的图会显示在 B 的弹窗里
  resetImageState()
  // 生图提示词：按「选题 + 正文首句」派生一个短描述（不再拿正文前 300 字硬拼）
  imagePromptDraft.value = deriveImagePrompt({ topic: c.topic, title: c.title, content: c.content })
  imagePromptEdited.value = false
  lastUsedImagePrompt.value = ''
  void loadImageHistory(pid, c.id)
  await loadVersionsFor(c.id)
}

/**
 * 版本列表的**唯一**加载入口：带 token + editor 身份双校验。
 * 为什么统一：openEditor / 采纳后刷新 / 保存 / 存版本 都会重载版本；各自写一份时，
 * 旧响应会覆盖新内容（A→B→A 的迟到响应）——只守 openEditor 是不够的。
 */
async function loadVersionsFor(contentId: string) {
  const pid = marketing.currentProjectId
  if (!pid) return
  const seq = ++versionsSeq
  try {
    const list = await marketing.loadContentVersions(pid, contentId)
    if (seq === versionsSeq && editor.value?.id === contentId) versions.value = list
  } catch (e) {
    if (seq === versionsSeq && editor.value?.id === contentId) {
      versions.value = []
      editError.value = (e as Error)?.message || '版本加载失败'
    }
  }
}

function snapshotOf(e: EditorState): string {
  return JSON.stringify([e.title, e.topic, e.platform, e.content])
}

function requestCloseEditor() {
  // 生成在途时关闭会丢弃结果、但已发出的请求不会停（最长继续到总预算）→ 必须先明确告知
  if (imageBusy.value) {
    const dirtyHint = dirty.value ? '正文/标题还有未保存改动，也会一起丢失。' : ''
    openConfirm({
      title: '图片还在生成中，确定关闭？',
      message: `关闭后本次生成结果不会显示；已发出的生成请求可能仍在继续计费，直到单张/总预算超时。${dirtyHint}`,
      confirmText: '仍然关闭',
      action: closeEditor
    })
    return
  }
  // 有未保存修改时先确认：saveDraftEdit 之外没有自动保存，直接关会静默丢改动
  if (dirty.value || imageResult.value) {
    openConfirm({
      title: '关闭并丢弃当前内容？',
      message: dirty.value
        ? '正文/标题有未保存的改动，关闭后会丢失。'
        : '本次生成的配图结果只在弹窗里展示，关闭后不再显示（图片文件仍在本地，路径已列出）。',
      confirmText: '丢弃关闭',
      action: closeEditor
    })
    return
  }
  closeEditor()
}

function closeEditor() {
  versionsSeq += 1
  editor.value = null
  versions.value = []
  promptText.value = ''
  expandedVersion.value = null
  rejectNote.value = ''
  diffFor.value = null
  diffRows.value = []
  resetImageState()
}

async function refreshEditorFromDb(id: string) {
  const pid = marketing.currentProjectId
  if (!pid) return
  const row = marketing.contents.find((c) => c.id === id)
  if (row && editor.value?.id === id) {
    editor.value.content = row.content ?? ''
    editor.value.status = row.status
    editor.value.revision_count = row.revision_count ?? editor.value.revision_count
    editor.value.scene = isContentScene(row.scene) ? row.scene : editor.value.scene
    editor.value.materials = row.materials ?? null
    editorSnapshot.value = snapshotOf(editor.value)
    await loadVersionsFor(id)
  }
}

async function persistEditor(patch: Record<string, unknown>, okMsg: string, opts?: { keepSnapshot?: boolean }) {
  const pid = marketing.currentProjectId
  const e = editor.value
  if (!pid || !e) return false
  saving.value = true
  editError.value = ''
  try {
    const item = await marketing.updateContent(pid, e.id, patch as never)
    e.status = item.status
    e.published_at = item.published_at
    e.revision_count = item.revision_count ?? e.revision_count
    // 服务端回包才是真值：场景/素材以库为准（旧库缺列时保持编辑器现值）
    e.scene = isContentScene(item.scene) ? item.scene : e.scene
    e.materials = item.materials ?? null
    if (!opts?.keepSnapshot) editorSnapshot.value = snapshotOf(e)
    showToast(okMsg, 'success')
    await loadVersionsFor(e.id)
    return true
  } catch (err) {
    editError.value = err instanceof MarketingIpcError ? err.message : (err as Error)?.message || '保存失败'
    return false
  } finally {
    saving.value = false
  }
}

/** 当前编辑器的可持久化字段（状态类动作要连同它一起发，否则服务端看到的是旧正文） */
function draftPatch(e: EditorState) {
  return {
    title: e.title.trim() || null,
    topic: e.topic.trim() || null,
    platform: e.platform || null,
    content: e.content,
    // 场景/素材随正文一起落库：否则重新打开不同场景的草稿会被营销口径覆盖
    scene: e.scene,
    materials: e.materials
  }
}

async function saveDraftEdit() {
  const e = editor.value
  if (!e) return
  await persistEditor(draftPatch(e), '已保存', { keepSnapshot: false })
  await reload()
}

function setStatus(status: string) {
  const e = editor.value
  if (!e) return
  void persistEditor({ ...draftPatch(e), status }, `状态已更新为「${CONTENT_STATUS_LABELS[status] || status}」`).then(async (ok) => {
    if (ok) {
      e.status = status
      await reload()
    }
  })
}

async function markPublished(): Promise<void> {
  const e = editor.value
  if (!e) return
  if (!e.content.trim()) {
    editError.value = '还没有正文，不能标记为已发布（发布 = 人工对成稿的确认动作）'
    return
  }
  const pid = marketing.currentProjectId
  if (pid) {
    try {
      // phase 3 尾巴：发布前价格一致性提示（只提示，不拦截；同一正文提示过一次后仍可发布）
      const res = await marketing.checkPriceConflicts(pid, (e.title || '') + '\n' + e.content)
      const prompt = priceConflictPrompt({
        contentId: e.id,
        title: e.title,
        content: e.content,
        result: res,
        lastSignature: priceConflictSignature.value
      })
      if (prompt.warn) {
        // 只在真正提示时记录签名；无价目/无冲突时不能记成已提示（否则后续导入价目会被静默放行）
        priceConflictSignature.value = prompt.signature
        editError.value = prompt.message
        showToast(prompt.message, 'warning')
        return
      }
    } catch {
      // 检查失败不阻塞发布（本地文件/资料缺失时宁可让老板发出去）
    }
  }
  const ok = await persistEditor(
    { ...draftPatch(e), status: 'published' },
    '已标记发布 —— 复制发布由你完成，我们不自动发'
  )
  if (ok) void reload()
}

function saveEffectNote() {
  const e = editor.value
  if (!e) return
  void persistEditor({ effect_note: e.effect_note.trim() || null }, '效果备注已保存（给三期的真实标签）', {
    keepSnapshot: true
  })
}

async function saveAsUserVersion() {
  const pid = marketing.currentProjectId
  const e = editor.value
  if (!pid || !e) return
  if (!e.content.trim()) {
    editError.value = '正文为空，不存版本'
    return
  }
  saving.value = true
  editError.value = ''
  try {
    await marketing.saveContentVersion(
      pid,
      e.id,
      { content: e.content, source: 'user' },
      { activate: true }
    )
    editorSnapshot.value = snapshotOf(e)
    await loadVersionsFor(e.id)
    showToast('已存为新版本', 'success')
  } catch (err) {
    editError.value = (err as Error)?.message || '保存版本失败'
  } finally {
    saving.value = false
  }
}

function useVersion(v: ContentVersion) {
  const e = editor.value
  if (!e) return
  // shooting_script AI 版本行存的是 JSON：优先载入主进程的重渲染文本
  e.content = v.rendered_content || v.content
  diffFor.value = null
  diffRows.value = []
  editError.value = ''
  showToast('已载入该版本到编辑框（保存修改后生效）', 'success')
}

function toggleDiff(v: ContentVersion) {
  if (diffFor.value === v.id) {
    diffFor.value = null
    diffRows.value = []
    return
  }
  diffFor.value = v.id
  // 与「查看全文」互斥：两个都展开会把版本行撑得很长，且信息重复
  expandedVersion.value = null
  diffRows.value = diffLines(v.rendered_content || v.content, editor.value?.content ?? '')
}

/** diff 的增删统计（版本行按钮上显示 +x/-y） */
const diffStatsText = computed(() => {
  const stats = diffStats(diffRows.value)
  return `+${stats.added} / -${stats.removed}`
})

function toggleVersionBody(v: ContentVersion) {
  expandedVersion.value = expandedVersion.value === v.id ? null : v.id
  // 同理：看全文时收起对比面板
  if (expandedVersion.value) {
    diffFor.value = null
    diffRows.value = []
  }
}
function showPrompt(v: ContentVersion) {
  promptText.value = promptText.value === (v.prompt ?? '') ? '' : String(v.prompt ?? '（无快照）')
}

function togglePromptSection(index: number) {
  expandedPrompt[index] = !expandedPrompt[index]
}

async function copyPromptText() {
  try {
    await navigator.clipboard.writeText(promptText.value)
    showToast('提示词已复制', 'success')
  } catch {
    showToast('复制失败，可手动选中', 'error')
  }
}

/** 恢复默认生图提示词（按当前编辑内容派生） */
function resetImagePrompt() {
  const c = editor.value
  if (!c) return
  imagePromptDraft.value = deriveImagePrompt({ topic: c.topic, title: c.title, content: c.content })
  imagePromptEdited.value = false
}

/** 历史配图的提示词填回描述框，用户可改完再生成 */
function useHistoryPrompt(rec: ContentImageItem) {
  const c = editor.value
  const fallback = c ? deriveImagePrompt({ topic: c.topic, title: c.title, content: c.content }) : rec.prompt
  // 索引里存的是「实际发送值」（含追加句）；回填必须剥掉，否则再生成会把追加句叠加两次
  const draft = stripComposedPrompt(rec.prompt)
  const loaded = normalizeImagePrompt(draft, fallback)
  imagePromptDraft.value = loaded
  imagePromptEdited.value = true
  const truncated = Array.from(draft).length > IMAGE_PROMPT_MAX
  showToast(
    truncated
      ? `历史提示词超过 ${IMAGE_PROMPT_MAX} 字，已按上限载入，可自行精简后再生成`
      : '已填入历史配图的提示词，可修改后再生成',
    truncated ? 'warning' : 'success'
  )
}

async function regenOnEditor() {
  const pid = marketing.currentProjectId
  const e = editor.value
  if (!pid || !e) return
  genError.value = ''
  genCollapsed.value = false
  genStarting.value = true
  try {
    // 先把当前编辑落库：生成用的是这些值，随后收弹窗也不至于丢掉改动
    if (dirty.value) {
      // 用默认 keepSnapshot=false：draftPatch 是全量正文，保存后 dirty 应归零，
      // 否则生成失败后关闭弹窗会误报「有未保存改动」
      const ok = await persistEditor({ ...draftPatch(e) }, '已保存当前编辑')
      if (!ok) return
    }
    for (const k of Object.keys(adopted)) delete adopted[k]
    // 类型取编辑器自己带着的 content_type —— 不去列表里反查：列表受 filterStatus 过滤，
    // 草稿一旦被过滤掉（如刚「标记已发布」）反查就会落空、退化成 'post'，对脚本草稿发起三路图文。
    // 场景模式没有分镜脚本产物：强制按图文重生成（编辑器里的 scene 为准）。
    const type = e.scene !== 'marketing' ? 'post' : e.content_type === 'shooting_script' ? 'shooting_script' : 'post'
    contentType.value = type
    const started = await marketing.generateContent(pid, {
      contentId: e.id,
      contentType: type,
      businessLine: type === 'shooting_script' ? businessLine.value || null : null,
      platform: e.platform || platform.value,
      topic: e.topic.trim() || null,
      customer: null,
      // 重生成沿用草稿自己的场景/素材：否则「个人分享」重生成会变成商家广告
      scene: e.scene,
      materials: e.materials
    })
    // 等待网关期间被取消/被新一轮抢走：不能弹「生成中」假成功
    if (!started) {
      showToast('已取消，未发起生成', 'warning')
      return
    }
    showToast(
      type === 'shooting_script'
        ? '新分镜脚本生成中，完成后可采用'
        : '3 个新版本生成中（同角度并行，完成一个可用一个）',
      'success'
    )
    void loadRuns()
    // 三路结果面板在弹窗后面：收起弹窗，用户马上能看到流式结果
    closeEditor()
  } catch (err) {
    genError.value = err instanceof MarketingIpcError ? humanize(err) : (err as Error)?.message || '生成失败'
  } finally {
    genStarting.value = false
  }
}

// 二次确认（插件内联，不依赖宿主组件）：破坏性/丢弃类动作统一走它
const confirmDialog = reactive({
  open: false,
  title: '',
  message: '',
  confirmText: '确定',
  danger: false,
  action: null as null | (() => void)
})

/** 确认框自己的 ESC（删除确认等场景没有 ModalShell 外层监听）；repeat 守卫防长按来回切 */
function onConfirmKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.isComposing || event.repeat) return
  event.preventDefault()
  cancelConfirm()
}

// 必须放在 confirmDialog 声明之后：watch getter 在 setup 阶段立即执行，早引用会 TDZ 白屏
watch(
  () => confirmDialog.open,
  (open) => {
    if (open) window.addEventListener('keydown', onConfirmKeydown)
    else window.removeEventListener('keydown', onConfirmKeydown)
  }
)

function openConfirm(opts: {
  title: string
  message: string
  confirmText: string
  danger?: boolean
  action: () => void
}) {
  confirmDialog.title = opts.title
  confirmDialog.message = opts.message
  confirmDialog.confirmText = opts.confirmText
  confirmDialog.danger = opts.danger === true
  confirmDialog.action = opts.action
  confirmDialog.open = true
}

function cancelConfirm() {
  confirmDialog.open = false
  confirmDialog.action = null
}

function runConfirm() {
  const action = confirmDialog.action
  cancelConfirm()
  action?.()
}

function askRemoveItem(c: ContentItem) {
  openConfirm({
    title: '删除这条内容？',
    message: `${c.title || c.topic || '（无标题草稿）'} 会连同全部版本一起删除，不能恢复。`,
    confirmText: '删除',
    danger: true,
    action: () => void removeItem(c)
  })
}

async function removeItem(c: ContentItem) {
  const pid = marketing.currentProjectId
  if (!pid || !c) return
  try {
    await marketing.removeContent(pid, c.id)
    if (editor.value?.id === c.id) closeEditor()
    showToast('已删除（版本一并清除）', 'success')
  } catch (e) {
    showToast((e as Error)?.message || '删除失败', 'error')
  }
}

// ── F1：生成记录（关窗/退出后仍能看到上次生成到哪；失败可重试） ──────────────

const runs = ref<ContentRunRowView[]>([])
let runsSeq = 0
const runsLoading = ref(false)
const runsError = ref('')

const RUN_STATUS_TEXT: Record<string, string> = {
  running: '生成中',
  waiting: '等待确认',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消'
}

function runStatusText(status: string): string {
  return RUN_STATUS_TEXT[status] ?? status
}

let runsPollTimer: ReturnType<typeof setTimeout> | null = null
/** 失败收尾后的补刷新：主进程删空占位草稿晚于流结束，补一次让列表跟上 */
let failedRefreshTimer: ReturnType<typeof setTimeout> | null = null

/** 有「生成中/等待中」记录时轻量轮询：记录在主进程异步收口，UI 不刷新就会一直显示生成中 */
let runsDisposed = false

function scheduleRunsPoll() {
  // 组件已卸载：in-flight 的 loadRuns 返回后不得再排新定时器（否则离开页面还每 3s 打 DB）
  if (runsDisposed) return
  if (runsPollTimer) return
  if (!runs.value.some((run) => run.status === 'running' || run.status === 'waiting')) return
  runsPollTimer = setTimeout(() => {
    runsPollTimer = null
    void loadRuns()
  }, 3000)
}

async function loadRuns() {
  const pid = marketing.currentProjectId
  if (!pid) {
    runs.value = []
    return
  }
  const seq = ++runsSeq
  runsLoading.value = true
  runsError.value = ''
  try {
    // 走 store（→ hostBridge）：插件 UI 只准经这一层，不直接碰宿主全局对象（plugin.accept P32）
    const rows = await marketing.loadContentRuns(pid, { limit: 10 })
    // 迟到响应丢弃：切商家后旧项目的记录不能写进来
    if (seq === runsSeq && marketing.currentProjectId === pid) runs.value = rows
  } catch {
    if (seq === runsSeq) runs.value = []
    runsError.value = '生成记录读取失败'
  } finally {
    if (seq === runsSeq) runsLoading.value = false
    // 仍有生成中的记录 → 3s 后自动刷新一次（主进程异步收口，不轮询会一直显示「生成中」）
    if (seq === runsSeq) scheduleRunsPoll()
  }
}

/** 重试 = 用落库的游标把**同一条草稿**再生成一次（不是新建内容）；失败任务本身没有可复用产物，会重新调用模型 */
async function retryRun(run: ContentRunRowView) {
  const pid = marketing.currentProjectId
  if (!pid) return
  genCollapsed.value = false
  // 与 doGenerate 同口径：新一轮生成前清掉上一轮的「已采用」标记（否则步骤条第 4 步虚增）
  for (const key of Object.keys(adopted)) delete adopted[key]
  const cursor = run.cursor ?? {}
  const platformValue = typeof cursor.platform === 'string' ? cursor.platform : platform.value
  const contentTypeValue = typeof cursor.contentType === 'string' ? cursor.contentType : 'post'
  // 对抗审查 P2-2：重试也要占住 genStarting，否则 ensureReady/建草稿窗口里可再次点击，
  // 旧请求被 abort 后可能留下空草稿。finally 必须复位（失败也要恢复按钮）。
  genStarting.value = true
  try {
    const started = await marketing.generateContent(pid, {
      platform: platformValue,
      contentType: contentTypeValue,
      businessLine: typeof cursor.businessLine === 'string' ? cursor.businessLine : null,
      topic: typeof cursor.topic === 'string' ? cursor.topic : null,
      // 带上原 contentId：重跑落在同一条草稿上，不新建内容（对抗审查 R5）。
      // 但失败空草稿会被主进程清理：allowMissingDraft 让「重试」在草稿已删时回落新建，不报 NOT_FOUND。
      contentId: typeof cursor.contentId === 'string' ? cursor.contentId : null,
      allowMissingDraft: true,
      // 场景/素材只在游标里确有值时下发：缺字段要「省略 key」而不是传 null——
      // 主进程把显式 null 当「用户清空素材」，会把草稿行上已存的场景素材擦掉。
      ...(typeof cursor.scene === 'string' ? { scene: cursor.scene } : {}),
      ...(typeof cursor.materials === 'string' ? { materials: cursor.materials } : {})
    })
    if (!started) {
      showToast('已取消等待，未发起重试', 'warning')
      return
    }
    showToast('已按上次记录重试生成', 'success')
    void loadRuns()
    // 同 doGenerate：筛选态下新草稿会被过滤掉，复位到全部并回第 1 页
    if (filterStatus.value) filterStatus.value = ''
    page.value = 1
    await reload()
  } catch (e) {
    showToast(e instanceof MarketingIpcError ? humanize(e) : '重试失败', 'error')
  } finally {
    genStarting.value = false
  }
}

// ── M1：驳回并按意见重写 ───────────────────────────────────────────────────
// 为什么不是「把状态改回 draft」就完事：只回状态，下一版还是整篇重写。这里把
// 上一版正文 + 驳回意见一起交给生成链路，模型才能定点改；修订次数有上限，防无限烧。
const rejectNote = ref('')
const CONTENT_MAX_REVISIONS = 3

async function rejectAndRewrite() {
  const pid = marketing.currentProjectId
  const c = editor.value
  if (!pid || !c) return
  const note = rejectNote.value.trim()
  if (!note) {
    editError.value = '请写一句驳回意见（模型按它改；不写就只能整篇重写）'
    return
  }
  const previousDraft = typeof c.content === 'string' ? c.content : ''
  if (!previousDraft.trim()) {
    editError.value = '还没有正文可改，先让 AI 生成一版'
    return
  }
  // 序号只做**UI 预判**（真上限由主进程按 contents.revision_count 记账并拒绝）。
  // 不能用「ai 版本行数 + 1」：一次图文生成并行落 3 条 ai 版本，会让首轮就显示「到上限」。
  const nextRevision = (c.revision_count ?? 0) + 1
  if (nextRevision > CONTENT_MAX_REVISIONS) {
    editError.value = `已到修订上限（${CONTENT_MAX_REVISIONS} 次），请直接编辑正文或新建内容`
    return
  }
  editError.value = ''
  const ok = await persistEditor({ ...draftPatch(c), status: 'draft' }, '已驳回，正在按意见重写')
  if (!ok) return
  try {
    await marketing.generateContent(pid, {
      contentId: c.id,
      platform: c.platform || platform.value,
      // 场景模式下没有分镜脚本产物；否则沿用原类型
      contentType: c.scene !== 'marketing' ? 'post' : c.content_type,
      businessLine: null,
      topic: c.topic ?? null,
      previousDraft,
      // 修订也要带场景/素材：否则「个人分享」被驳回后重写会变成商家广告
      scene: c.scene,
      materials: c.materials,
      // 修订序号不传：主进程按 contents.revision_count 记账（传了也会被忽略，见 contentManager.ts:259）
      feedback: note
    })
    rejectNote.value = ''
    showToast(`已按驳回意见重写（第 ${nextRevision} 次修订）`, 'success')
    void loadRuns()
    // 重写也是「活的流」：收起弹窗，用户才能看到三路结果（与「再生成」同一口径）
    closeEditor()
  } catch (e) {
    editError.value = e instanceof MarketingIpcError ? humanize(e) : '按意见重写失败'
  }
}

// ── M3a：配图（1–4 张）────────────────────────────────────────────────────────
const imageCount = ref(1)
const imageBusy = ref(false)
const imageError = ref('')
const imageResult = ref<ImageGenResultView | null>(null)
const imageDataUrls = ref<Record<string, string>>({})
/** P2：生成后质检（按 promptIndex 索引；失败/空数组时静默隐藏） */
const imageQuality = ref<Array<{ index: number; score: number; textAccuracy: number; composition: number; appeal: number; issues: string[] }>>([])
const qualityBusy = ref(false)
/** P2：生成后自动质检开关（默认开；每次会多一次多模态调用，用户可关） */
const imageQualityEnabled = ref(true)
let imageQualitySeq = 0
const exportBusy = ref(false)
const imageQualityByIndex = computed<Record<number, (typeof imageQuality.value)[number]>>(() => {
  const map: Record<number, (typeof imageQuality.value)[number]> = {}
  for (const item of imageQuality.value) map[item.index] = item
  return map
})
/** P2：可导出的落盘图片数（全失败/未落盘时隐藏导出按钮，避免点了才报错） */
const exportableImageCount = computed(() => {
  const res = imageResult.value
  if (!res || res.level !== 'L1') return 0
  return res.images.filter((img) => Boolean(img.assetRel)).length
})
const imageReadError = ref('')
// M3c-1：历史配图（主进程按内容索引；刷新/重开内容后回显）
const imageHistory = ref<ContentImageItem[]>([])
const imageHistoryUrls = ref<Record<string, string>>({})
/** 最近一次生成的 runId：历史区要排除它，避免和「本次结果」重复显示 */
const lastImageRunId = ref<string | null>(null)
/** 历史区最多展示多少张（避免一次把 60 张全读成 dataURL 撑内存） */
const IMAGE_HISTORY_SHOW = 8
// 只有「本次 L1 结果正显示着」时才排除同一个 run（避免同屏重复）；
// 重开内容/新一轮开始时 lastImageRunId 已清空；L3 降级卡不隐藏历史图
const visibleImageHistory = computed(() =>
  imageHistory.value
    .filter((item) => !(imageResult.value?.level === 'L1' && item.runId === lastImageRunId.value))
    .slice(-IMAGE_HISTORY_SHOW)
)
// 在途配图请求序号：关窗/切内容后在途响应必须丢弃，否则 A 的图会落到 B 的弹窗
let imageSeq = 0

// M3a：Key 设置入口状态（source: plugin=单独配置 / model=复用模型配置 / none=都没配）
/**
 * 生图提示词草稿：打开弹窗时按内容自动派生，用户可改。
 * 它只作为「逐张派生/历史回填」的基准，不再在生成后写回最终发送值（最终值在确认页逐张展示/编辑）。
 */
const imagePromptDraft = ref('')
/** 用户是否手改过描述：没改就让生成时按当前正文重算（改了正文也能跟上） */
const imagePromptEdited = ref(false)
/**
 * 生成前确认页：逐张展示「实际发送」的完整提示词（可修改/整条替换），确认后才真正调用生图。
 * 之前是点一下就按内部组装值直接花钱生成，用户看不到最终提示词，也没法改。
 */
const imageConfirmOpen = ref(false)
const imagePromptConfirmDrafts = ref<string[]>([])
/** 本次实际发给模型的提示词：只在 L1 显示（L3 未发出，由提示词卡负责） */
const lastUsedImagePrompt = ref('')
/**
 * 上次确认过的逐张提示词 + 生成时的内容快照。
 * 为什么需要：确认页上限 600，而「描述」/历史回填上限 160；全部成功后若草稿直接清掉，
 * 用户辛苦改的 600 字最终词就再也回不到确认页。内容没变、张数一致时重开确认页复用它。
 */
const lastConfirmedImageSnapshot = ref<string | null>(null)
/**
 * 是否允许生成配图：已有正文，或已有生成版本（采纳前正文仍可能是空的）。
 * 失败生成留下的空占位草稿两项都没有 → 不允许配图（用户反馈的流程错误）。
 */
const imageCopyReady = computed(() => {
  const c = editor.value
  if (!c) return false
  // 对抗审查 P1-6：标题/正文都算用户文案；只写标题也要能配图（提示文案本来就写了「标题/正文」）
  if (String(c.content ?? '').trim() || String(c.title ?? '').trim()) return true
  return versions.value.length > 0
})
/** 结果区「本次发送提示词」：优先逐张数组；老结果只有 composedPrompt 时兜底单条 */
const imageSentPrompts = computed(() => {
  const list = imageResult.value?.composedPrompts
  if (Array.isArray(list) && list.length) return list
  return lastUsedImagePrompt.value ? [lastUsedImagePrompt.value] : []
})

/**
 * 逐页「图上实际文字」预览：从**最终提示词**里解析【文字】段，和真正发给模型的字同源。
 * 为什么不在模板里直接显示 page.title：用户可能已经手改提示词；显示草稿解析结果才不撒谎。
 * clipped=true 表示与方案原标题/要点不同（按用途压缩，或用户改过提示词），UI 给出可操作提示。
 */
const imagePageTextHints = computed<Array<{ preview: string; clipped: boolean } | null>>(() =>
  imagePlanPages.value.map((page, index) => {
    const parsed = parsePromptTextSection(imagePromptConfirmDrafts.value[index] ?? '')
    if (!parsed) return null
    const parts: string[] = []
    if (parsed.title) parts.push(`${parsed.titleLabel}「${parsed.title}」`)
    if (parsed.points.length) {
      parts.push(`${parsed.pointsLabel}：${parsed.points.map((point) => `「${point}」`).join('、')}`)
    }
    if (!parts.length) return null
    const sourceTitle = String(page.title ?? '').trim()
    const sourcePoints = (page.points ?? []).map((point) => String(point).trim()).filter(Boolean)
    const titleChanged = Boolean(sourceTitle && parsed.title && sourceTitle !== parsed.title)
    const pointsChanged =
      sourcePoints.length > 0 &&
      (sourcePoints.length !== parsed.points.length ||
        sourcePoints.some((point, i) => point !== parsed.points[i]))
    return { preview: parts.join(' / '), clipped: titleChanged || pointsChanged }
  })
)

const imageKeyDraft = ref('')
/** 配图 Key 输入区默认折叠：复用模型配置是常态，避免弹窗一打开就被 Key 输入框占位 */
const imageKeyExpanded = ref(false)
const imageKeyBusy = ref(false)
const imageKeyStatus = reactive({
  loaded: false,
  source: 'none' as 'plugin' | 'model' | 'none',
  available: true,
  capability: null as null | { arkProvider: boolean; provider: string; model: string; hasArkKey: boolean }
})
/** 折叠态的短状态（只标「有没有、从哪来」，完整解释放展开区，避免一行看不懂的长句） */
const imageKeyStatusBrief = computed(() => {
  if (!imageKeyStatus.loaded) return '检查中'
  if (imageKeyStatus.source === 'plugin') return '已单独配置'
  if (imageKeyStatus.source === 'model') return '复用模型 Key'
  if (!imageKeyStatus.available) return '未配置 · 本机不可保存'
  return '未配置'
})
function toggleImageKeyExpanded() {
  imageKeyExpanded.value = !imageKeyExpanded.value
}

async function loadImageKeyStatus() {
  try {
    const status = await marketing.getImageKeyStatus()
    imageKeyStatus.source = status.source
    imageKeyStatus.available = status.available
    imageKeyStatus.capability = status.capability
  } catch {
    imageKeyStatus.source = 'none'
    imageKeyStatus.capability = null
  } finally {
    imageKeyStatus.loaded = true
  }
}

async function saveImageKey() {
  const key = imageKeyDraft.value.trim()
  if (!key) return
  imageKeyBusy.value = true
  try {
    await marketing.setImageKey(key)
    imageKeyDraft.value = ''
    showToast('配图 Key 已保存（本机安全存储，不写配置）', 'success')
    await loadImageKeyStatus()
  } catch (e) {
    showToast(e instanceof MarketingIpcError ? humanize(e) : '保存配图 Key 失败', 'error')
  } finally {
    imageKeyBusy.value = false
  }
}

async function clearImageKeyHandler() {
  imageKeyBusy.value = true
  try {
    await marketing.clearImageKey()
    showToast('已清除单独配置，之后将复用模型配置里的 Ark Key', 'success')
    await loadImageKeyStatus()
  } catch (e) {
    showToast(e instanceof MarketingIpcError ? humanize(e) : '清除配图 Key 失败', 'error')
  } finally {
    imageKeyBusy.value = false
  }
}

const IMAGE_REASON_TEXT: Record<string, string> = {
  'imagery-disabled': '配图功能已关闭',
  'skill-not-installed': '未安装 Seedream 技能（可到「技能」页安装）',
  'skill-no-api-key': '没有可用的方舟 Key（Seedream 仅支持火山方舟 Agent Plan）',
  'skill-failed': '技能调用失败',
  'skill-empty-result': '技能没有返回图片'
}

const imageReasonText = computed(() => {
  const reason = imageResult.value?.reason ?? ''
  return IMAGE_REASON_TEXT[reason] ?? reason ?? '未知原因'
})

function resetImageState() {
  imageSeq += 1
  // 关窗/切内容时可能有在途生成：旧请求的 finally 因 seq 已变不会复位，这里必须清
  // （否则重开弹窗后「生成配图/复制配图」会永久禁用，只能刷页）
  imageBusy.value = false
  imageReadError.value = ''
  // 本次提示词属于「这一次生成」，关窗/切内容后必须清（否则失败也会显示上次的值）
  lastUsedImagePrompt.value = ''
  imagePromptEdited.value = false
  // 生成前确认页属于当前内容：关窗/切内容必须收起，否则草稿会串到另一条内容
  imageConfirmOpen.value = false
  imageProposalOpen.value = false
  imagePromptConfirmDrafts.value = []
  imagePlanPages.value = []
  imagePlanProposals.value = []
  // 上次确认方案也属于当前内容：换内容后不能再复用
  lastConfirmedImagePlan.value = []
  lastConfirmedImageStyleId.value = null
  lastConfirmedImageSnapshot.value = null
  // 学风格/AI 方案是在途请求，也必须随内容身份作废（对抗审查 P2-12）
  styleLearnOpen.value = false
  styleLearnRefs.value = []
  styleLearnDraft.value = null
  styleLearnBusy.value = false
  planSuggestBusy.value = false
  imageRefPending.value = 0
  clearAbMode(false)
  imageQuality.value = []
  qualityBusy.value = false
  exportBusy.value = false
  // 关窗/切内容后本次 run 已不存在：不清掉它，历史区会把刚生成的图当成「本次」过滤掉，
  // 表现就是「关掉再打开历史配图不反显」
  lastImageRunId.value = null
  imageError.value = ''
  imageResult.value = null
  imageDataUrls.value = {}
  imageReadError.value = ''
  imageKeyDraft.value = ''
  imageHistory.value = []
  imageHistoryUrls.value = {}
}

/** 读某条内容的历史配图并转 dataURL（单张失败不影响其它） */
async function loadImageHistory(pid: string, contentId: string) {
  try {
    const rows = await marketing.listContentImages(pid, contentId)
    // 期间切了内容？丢弃
    if (editor.value?.id !== contentId) return
    imageHistory.value = rows
    // 只读最近 IMAGE_HISTORY_SHOW 张，且已缓存的跳过：否则每生成一次都会重读全部历史图
    for (const rec of rows.slice(-IMAGE_HISTORY_SHOW)) {
      const key = rec.runId + ':' + rec.assetRel
      if (imageHistoryUrls.value[key]) continue
      try {
        imageHistoryUrls.value[key] = await marketing.readImageAsset(rec.runId, rec.assetRel)
      } catch {
        /* 单张读失败：界面显示「未能读取」，不阻塞其它 */
      }
    }
  } catch {
    imageHistory.value = []
  }
}

const imageProposalOpen = ref(false)
const imagePlanProposals = ref<ImagePlanProposal[]>([])
const imagePlanStyleId = ref(IMAGE_STYLES[0].id)
const imagePlanPages = ref<ImagePagePlan[]>([])
/** 上次确认过的整套方案（不只是一串词）：重开时内容没变、张数一致可复用 */
const lastConfirmedImagePlan = ref<ImagePagePlan[]>([])
const lastConfirmedImageStyleId = ref<string | null>(null)
// ── P1：本地学到的风格 + 从参考图学风格 + AI 方案建议 ──
const learnedImageStyles = ref<LearnedImageStyleView[]>([])
/** P2：账号级默认风格锁定（按 projectId；null=未锁） */
const imageStyleLockId = ref<string | null>(null)
const styleLockBusy = ref(false)
/** 内置 12 个风格 + 用户从参考图学到的风格（整组风格下拉都用这一份） */
const allImageStyles = computed<ImageStyle[]>(() => [
  ...IMAGE_STYLES,
  ...learnedImageStyles.value.map((style) => ({
    id: style.id,
    name: style.name,
    tagline: style.tagline,
    prompt: style.prompt,
    bestFor: style.bestFor as ImageStyle['bestFor']
  }))
])
const styleLearnOpen = ref(false)
const styleLearnRefs = ref<string[]>([])
const styleLearnBusy = ref(false)
const styleLearnDraft = ref<LearnedImageStyleView | null>(null)
const planSuggestBusy = ref(false)
/** P2：封面 A/B 试稿（3 种风格各出一张封面；生成后选一版回填正稿） */
const imageAbMode = ref<{ pages: ImagePagePlan[]; original: ImagePagePlan[]; styleIds: string[] } | null>(null)
const imageAbReady = ref(false)

/** A/B 状态失效：任何换风格/换用途/改张数/重新提案/参考图变化都要清，
 * 否则旧 A/B 页会回填到新正稿（对抗审查 F1/F3）。
 * restore=true 时先恢复进入 A/B 前的正稿（换风格/换用途等操作应作用在正稿上，F2-3）。 */
function clearAbMode(restore = true): void {
  const ab = imageAbMode.value
  if (restore && ab) {
    imagePlanPages.value = clonePages(ab.original)
    imagePromptConfirmDrafts.value = imagePlanPages.value.map((page) => page.prompt)
  }
  imageAbMode.value = null
  imageAbReady.value = false
}
/** 参考图 FileReader 在途计数：读取完成前不允许确认生成（防止 refs 与 prompts 不同步） */
const imageRefPending = ref(0)

/** 把方案页的提示词同步到确认页 drafts（模板/测试仍按 drafts 走） */
function syncImagePromptDrafts() {
  imagePromptConfirmDrafts.value = imagePlanPages.value.map((page) => page.prompt)
}

function roleName(id: string): string {
  return findImageRole(id).name
}

/** 深拷贝方案页（不缓存 Vue 响应式引用） */
function clonePages(pages: ImagePagePlan[]): ImagePagePlan[] {
  return pages.map((page) => ({ ...page, points: [...page.points], references: [...page.references] }))
}

/**
 * 点击「生成配图」：先出 2–3 套方案（风格 + 分页 + 每页文字），选完再逐页改提示词。
 * 为什么先提案：用户要的是「一套图」，生成完再后悔成本太高（图 + 时间）。
 */
function openImagePromptConfirm() {
  const c = editor.value
  if (!c) return
  // 文案还没生成成功（空占位草稿）：不允许配图（用户反馈：失败草稿还能点生成图片，流程不对）
  if (!imageCopyReady.value) {
    showToast('文案还没生成成功，先重试生成或写好正文后再配图', 'warning')
    return
  }
  if (imageConfirmOpen.value || imageProposalOpen.value) {
    showToast('方案页已打开：可直接改，或先「取消」再重新生成', 'warning')
    return
  }
  // 真正开始新一次方案/确认：A/B 试稿状态不能残留到新方案上（对抗审查 P2-1）。
  // 放在早退守卫之后：早退时不能把 A/B 恢复点丢掉，否则 3 张封面会被当成正稿。
  clearAbMode(false)
  const count = Math.max(1, Math.min(4, Math.floor(Number(imageCount.value) || 1)))
  // 内容没变、张数一致、描述没手改：复用上次确认的整套方案
  if (
    !imagePromptEdited.value &&
    lastConfirmedImagePlan.value.length === count &&
    lastConfirmedImageSnapshot.value === snapshotOf(c)
  ) {
    imagePlanPages.value = clonePages(lastConfirmedImagePlan.value)
    if (lastConfirmedImageStyleId.value) imagePlanStyleId.value = lastConfirmedImageStyleId.value
    syncImagePromptDrafts()
    imageConfirmOpen.value = true
    imageError.value = ''
    return
  }
  const proposals = buildImagePlanProposals(
    { topic: c.topic, title: c.title, content: c.content },
    count,
    { preferredStyleId: imageStyleLockId.value, styles: allImageStyles.value }
  )
  // 用户手改过「描述」：当成整组补充要求，追加进每页画面描述
  const extra = imagePromptEdited.value ? imagePromptDraft.value.trim() : ''
  imagePlanProposals.value = extra
    ? proposals.map((proposal) => ({
        ...proposal,
        pages: proposal.pages.map((page) => {
          const visual = `${page.visual}${page.visual.endsWith('。') ? '' : '。'}补充：${extra}`
          return {
            ...page,
            visual,
            prompt: composePagePrompt({
              style: findImageStyle(proposal.styleId, allImageStyles.value),
              role: findImageRole(page.role),
              title: page.title,
              points: page.points,
              visual,
              referenceCount: page.references.length
            })
          }
        })
      }))
    : proposals
  imageProposalOpen.value = true
  imageConfirmOpen.value = false
  imageError.value = ''
}

/** 选中一套方案：进入逐页确认页（可改用途/提示词/加参考图） */
function applyImageProposal(proposal: ImagePlanProposal) {
  clearAbMode(false)
  imagePlanStyleId.value = proposal.styleId
  imagePlanPages.value = clonePages(proposal.pages)
  syncImagePromptDrafts()
  imageProposalOpen.value = false
  imageConfirmOpen.value = true
  imageError.value = ''
}

/** 重新提案：回到方案选择（当前逐页改动会丢，先提示） */
function reopenImageProposals() {
  const c = editor.value
  if (!c) return
  clearAbMode()
  const count = Math.max(1, Math.min(4, Math.floor(Number(imageCount.value) || 1)))
  imagePlanProposals.value = buildImagePlanProposals(
    { topic: c.topic, title: c.title, content: c.content },
    count,
    { preferredStyleId: imageStyleLockId.value, styles: allImageStyles.value }
  )
  imageProposalOpen.value = true
  imageConfirmOpen.value = false
}

/** 整组换风格：重算所有页提示词（会覆盖手改，先提示） */
function onImagePlanStyleChange() {
  if (!imagePlanPages.value.length) return
  clearAbMode()
  imagePlanPages.value = rebuildPlanPrompts(imagePlanPages.value, imagePlanStyleId.value, allImageStyles.value)
  syncImagePromptDrafts()
  showToast('已按新风格重算提示词（逐页手改会覆盖）', 'success')
}

/** 单页换用途：只重算这一页提示词，保留标题/要点/画面描述 */
function onImagePageRoleChange(index: number) {
  // 先失效 A/B（会恢复正稿），再从恢复后的数组取页；反过来会把 A/B 封面写回正稿（P2-3）
  clearAbMode()
  const page = imagePlanPages.value[index]
  if (!page) return
  imagePlanPages.value[index] = rebuildPagePrompt(page, imagePlanStyleId.value, allImageStyles.value)
  syncImagePromptDrafts()
}

/** 逐页上传参考图（data URL；Seedream 图生图会把它作为参考） */
function onPageReferenceChange(index: number, event: Event) {
  const input = event.target as HTMLInputElement | null
  const file = input?.files?.[0]
  if (input) input.value = ''
  if (!file) return
  // 与 main/IPC 同一 MIME 口径：accept 只是提示，gif/heic 不能等到生成时才报错
  if (!/^image\/(?:png|jpeg|jpg|webp)$/i.test(file.type)) {
    showToast('只能上传 png/jpg/webp 图片', 'warning')
    return
  }
  if (file.size > 8 * 1024 * 1024) {
    showToast('参考图不能超过 8MB，请压缩后再传', 'warning')
    return
  }
  // A/B 页不是正稿：上传前先退出 A/B（恢复原方案），否则参考图会被静默丢进孤儿页（P2-3 低）
  if (imageAbMode.value) cancelCoverAb()
  const page = imagePlanPages.value[index]
  if (!page) {
    showToast('已退出 A/B，原方案没有这一页，参考图未添加', 'warning')
    return
  }
  if (page.references.length >= 3) {
    showToast('单页最多 3 张参考图', 'warning')
    return
  }
  const editorId = editor.value?.id ?? null
  const pageToken = page
  imageRefPending.value += 1
  const reader = new FileReader()
  reader.onload = () => {
    imageRefPending.value = Math.max(0, imageRefPending.value - 1)
    // 读取期间切了内容/重新提案/换页：结果作废，不能把 A 的图写进 B（对抗审查 P2-4）
    if (!editorId || editor.value?.id !== editorId) return
    if (!imagePlanPages.value.includes(pageToken)) return
    if (pageToken.references.length >= 3) return
    const dataUrl = typeof reader.result === 'string' ? reader.result : ''
    if (!dataUrl.startsWith('data:image/')) return
    clearAbMode()
    pageToken.references.push(dataUrl)
    const pageIndex = imagePlanPages.value.indexOf(pageToken)
    if (pageIndex < 0) return
    imagePlanPages.value[pageIndex] = rebuildPagePrompt(pageToken, imagePlanStyleId.value, allImageStyles.value)
    syncImagePromptDrafts()
  }
  reader.onerror = () => {
    imageRefPending.value = Math.max(0, imageRefPending.value - 1)
  }
  reader.readAsDataURL(file)
}

function removePageReference(index: number, refIndex: number) {
  // 同 role：先恢复正稿，再从新数组取页，否则会把 A/B 封面写回正稿（P2-3）
  clearAbMode()
  const page = imagePlanPages.value[index]
  if (!page) return
  page.references.splice(refIndex, 1)
  imagePlanPages.value[index] = rebuildPagePrompt(page, imagePlanStyleId.value, allImageStyles.value)
  syncImagePromptDrafts()
}

/** 把某页参考图应用到全部页（同一人物/产品保持一致，免得逐页重传） */
function applyReferencesToAllPages(index: number) {
  clearAbMode()
  const source = imagePlanPages.value[index]
  if (!source?.references.length) return
  imagePlanPages.value = imagePlanPages.value.map((page, pageIndex) => {
    if (pageIndex === index) return page
    const next = { ...page, references: [...source.references] }
    return rebuildPagePrompt(next, imagePlanStyleId.value, allImageStyles.value)
  })
  syncImagePromptDrafts()
  showToast(`已把第 ${index + 1} 页的参考图应用到全部页`, 'success')
}

// ── P1：从参考图学风格 ─────────────────────────────────────────────────────

async function loadLearnedImageStyles() {
  try {
    learnedImageStyles.value = await marketing.listLearnedImageStyles()
  } catch {
    // 风格库是增强能力：读失败不影响内置 12 个风格
    learnedImageStyles.value = []
  }
}

/** P2：读当前商家的默认风格锁定 */
async function loadImageStyleLock() {
  const pid = marketing.currentProjectId
  if (!pid) {
    imageStyleLockId.value = null
    return
  }
  try {
    const lock = await marketing.getImageStyleLock(pid)
    // 在途期间切了商家：A 的锁不能覆盖 B（对抗审查 F14）
    if (marketing.currentProjectId !== pid) return
    imageStyleLockId.value = lock
  } catch {
    if (marketing.currentProjectId === pid) imageStyleLockId.value = null
  }
}

/** P2：锁定/取消锁定当前整组风格（按商家记忆） */
async function toggleImageStyleLock() {
  const pid = marketing.currentProjectId
  if (!pid || styleLockBusy.value) return
  const next = imageStyleLockId.value ? null : imagePlanStyleId.value
  styleLockBusy.value = true
  try {
    const saved = await marketing.setImageStyleLock(pid, next)
    if (marketing.currentProjectId !== pid) return
    imageStyleLockId.value = saved
    showToast(next ? '已锁定为账号默认风格' : '已取消账号默认风格', 'success')
  } catch (e) {
    showToast(e instanceof MarketingIpcError ? humanize(e) : '保存账号风格锁定失败', 'error')
  } finally {
    styleLockBusy.value = false
  }
}

function toggleStyleLearn() {
  styleLearnOpen.value = !styleLearnOpen.value
  if (!styleLearnOpen.value) {
    styleLearnRefs.value = []
    styleLearnDraft.value = null
  }
}

function onStyleLearnFiles(event: Event) {
  const input = event.target as HTMLInputElement | null
  const files = Array.from(input?.files ?? [])
  if (!files.length) return
  const remain = 5 - styleLearnRefs.value.length
  if (remain <= 0) {
    showToast('最多上传 5 张参考图', 'warning')
    if (input) input.value = ''
    return
  }
  for (const file of files.slice(0, remain)) {
    if (!file.type.startsWith('image/')) continue
    if (file.size > 8 * 1024 * 1024) {
      showToast(`「${file.name}」超过 8MB，已跳过`, 'warning')
      continue
    }
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      if (dataUrl.startsWith('data:image/') && styleLearnRefs.value.length < 5) {
        styleLearnRefs.value.push(dataUrl)
      }
    }
    reader.readAsDataURL(file)
  }
  if (input) input.value = ''
}

function removeStyleLearnRef(index: number) {
  styleLearnRefs.value.splice(index, 1)
}

async function learnStyleFromRefs() {
  const pid = marketing.currentProjectId
  const editorId = editor.value?.id ?? null
  if (!pid || !editorId || !styleLearnRefs.value.length || styleLearnBusy.value) return
  styleLearnBusy.value = true
  styleLearnDraft.value = null
  try {
    const draft = await marketing.learnImageStyle(pid, styleLearnRefs.value)
    // 在途期间切了内容/项目：结果不能写进别人的弹窗（对抗审查 P2-12）
    if (editor.value?.id !== editorId || marketing.currentProjectId !== pid) return
    styleLearnDraft.value = draft
    showToast('已提取风格，可改名字/描述后保存', 'success')
  } catch (e) {
    if (editor.value?.id === editorId && marketing.currentProjectId === pid) {
      showToast(e instanceof MarketingIpcError ? humanize(e) : '从参考图学风格失败', 'error')
    }
  } finally {
    styleLearnBusy.value = false
  }
}

async function saveLearnedStyle() {
  const draft = styleLearnDraft.value
  if (!draft || styleLearnBusy.value) return
  styleLearnBusy.value = true
  try {
    learnedImageStyles.value = await marketing.saveLearnedImageStyle(draft)
    styleLearnDraft.value = null
    styleLearnRefs.value = []
    styleLearnOpen.value = false
    showToast('风格已保存，可在「整组风格」里选用', 'success')
  } catch (e) {
    showToast(e instanceof MarketingIpcError ? humanize(e) : '保存风格失败', 'error')
  } finally {
    styleLearnBusy.value = false
  }
}

function deleteLearnedStyle(style: LearnedImageStyleView) {
  openConfirm({
    title: '删除这个风格？',
    message: `「${style.name}」会从本地风格库移除，已生成图片不受影响。`,
    confirmText: '删除',
    action: async () => {
      try {
        learnedImageStyles.value = await marketing.removeLearnedImageStyle(style.id)
        if (imagePlanStyleId.value === style.id) imagePlanStyleId.value = IMAGE_STYLES[0].id
        // 对抗审查 F5：锁定的风格被删后要清掉账号锁，否则「已锁定」与实际不符
        if (imageStyleLockId.value === style.id) {
          const pid = marketing.currentProjectId
          imageStyleLockId.value = null
          if (pid) {
            try {
              await marketing.setImageStyleLock(pid, null)
            } catch {
              // 删除已成功；清锁失败单独提示，不能把「删除」报成失败
              showToast('风格已删除，但账号默认锁定清除失败，请重试', 'warning')
            }
          }
        }
        showToast('风格已删除', 'success')
      } catch (e) {
        showToast(e instanceof MarketingIpcError ? humanize(e) : '删除风格失败', 'error')
      }
    }
  })
}

// ── P1：AI 按文案出方案（失败回落本地 3 套） ───────────────────────────────

function suggestionToProposal(
  suggestion: { styleId: string; reason: string; pages: Array<{ role: string; title: string; points: string[]; visual: string }> },
  index: number
): ImagePlanProposal {
  const style = findImageStyle(suggestion.styleId, allImageStyles.value)
  const pages: ImagePagePlan[] = suggestion.pages.map((page) => {
    const role = findImageRole(page.role)
    return {
      role: role.id,
      title: page.title,
      points: page.points,
      visual: page.visual,
      summary: (() => {
        const base = page.title
          ? `${page.title}${page.points.length ? ` / ${page.points.join(' / ')}` : ''}`
          : page.points.length
            ? page.points.join(' / ')
            : page.visual
        return role.id === 'cover' && page.title ? `${base}（图上标题会压到 7 字以内）` : base
      })(),
      references: [],
      prompt: composePagePrompt({
        style,
        role,
        title: page.title,
        points: page.points,
        visual: page.visual,
        referenceCount: 0
      })
    }
  })
  return { key: `ai-${index}-${style.id}`, styleId: style.id, styleName: style.name, reason: suggestion.reason || 'AI 按文案推荐', pages }
}

async function suggestPlansByAI() {
  const pid = marketing.currentProjectId
  const c = editor.value
  if (!pid || !c || planSuggestBusy.value) return
  const editorId = c.id
  const count = Math.max(1, Math.min(4, Math.floor(Number(imageCount.value) || 1)))
  planSuggestBusy.value = true
  try {
    const suggestions = await marketing.suggestImagePlans(pid, {
      topic: c.topic,
      title: c.title,
      content: c.content,
      count,
      styles: allImageStyles.value.map((style) => ({ id: style.id, name: style.name, tagline: style.tagline })),
      roles: IMAGE_ROLES.map((role) => ({ id: role.id, name: role.name, hint: role.hint }))
    })
    // 在途期间切了内容/项目：A 的方案不能覆盖 B 的方案页（对抗审查 P2-12）
    if (editor.value?.id !== editorId || marketing.currentProjectId !== pid) return
    if (!suggestions.length) {
      showToast('AI 没有给出可用方案，先保留本地 3 套', 'warning')
      return
    }
    imagePlanProposals.value = suggestions.map((suggestion, index) => suggestionToProposal(suggestion, index))
    showToast(`AI 已按文案给出 ${imagePlanProposals.value.length} 套方案`, 'success')
  } catch (e) {
    if (editor.value?.id === editorId && marketing.currentProjectId === pid) {
      const message = e instanceof MarketingIpcError ? humanize(e) : 'AI 生成方案失败'
      showToast(`${message}；可先用本地 3 套方案`, 'warning')
    }
  } finally {
    planSuggestBusy.value = false
  }
}

// ── P2：封面 A/B 试稿 ───────────────────────────────────────────────────────

/** 用当前封面内容 + 3 种风格生成 3 张封面变体；确认后只生成封面，选一版回填正稿 */
function startCoverAb() {
  if (imageBusy.value || !imagePlanPages.value.length) return
  if (imageAbMode.value) {
    cancelCoverAb()
    return
  }
  // 对抗审查 F2：用户真正编辑的是 drafts，进入 A/B 前先回写到 pages，否则取消/回填时手改丢失
  imagePlanPages.value = imagePlanPages.value.map((page, index) => ({
    ...page,
    prompt: imagePromptConfirmDrafts.value[index] ?? page.prompt
  }))
  const cover = imagePlanPages.value[0]
  const styles = allImageStyles.value
  const currentIndex = styles.findIndex((style) => style.id === imagePlanStyleId.value)
  const picked: ImageStyle[] = []
  for (let offset = 0; offset < styles.length && picked.length < 3; offset += 1) {
    const style = styles[(Math.max(0, currentIndex) + offset) % styles.length]
    if (style && !picked.some((item) => item.id === style.id)) picked.push(style)
  }
  if (picked.length < 2) {
    showToast('内置风格不足，无法生成 A/B 封面', 'warning')
    return
  }
  const pages: ImagePagePlan[] = picked.map((style) => ({
    role: 'cover',
    title: cover.title,
    points: [...cover.points],
    visual: cover.visual,
    references: [...cover.references],
    prompt: composePagePrompt({
      style,
      role: findImageRole('cover'),
      title: cover.title,
      points: cover.points,
      visual: cover.visual,
      referenceCount: cover.references.length
    })
  }))
  imageAbMode.value = { pages, original: clonePages(imagePlanPages.value), styleIds: picked.map((style) => style.id) }
  imageAbReady.value = false
  imagePlanPages.value = clonePages(pages)
  syncImagePromptDrafts()
  imageProposalOpen.value = false
  imageConfirmOpen.value = true
  showToast(`A/B 模式：将生成 ${pages.length} 张封面，生成完选一版回填正稿`, 'success')
}

function cancelCoverAb() {
  if (!imageAbMode.value || imageBusy.value) return
  imagePlanPages.value = clonePages(imageAbMode.value.original)
  imageAbMode.value = null
  imageAbReady.value = false
  syncImagePromptDrafts()
  showToast('已退出封面 A/B，恢复正稿', 'success')
}

/** A/B 生成全部成功后：把选中的封面版本写回正稿第 1 页 */
function applyAbVariant(index: number) {
  const ab = imageAbMode.value
  if (!ab) return
  const variant = ab.pages[index]
  if (!variant) return
  const original = clonePages(ab.original)
  const cover = original[0]
  if (!cover) return
  // A/B 页里用户改过 textarea：execute 已把最终发送词写回 imagePlanPages[index].prompt，
  // 选版必须用它；不能用 ab.pages 的初始词（P2-2）
  const selectedPrompt = imagePlanPages.value[index]?.prompt ?? variant.prompt
  original[0] = {
    ...cover,
    role: 'cover',
    prompt: selectedPrompt,
    references: [...variant.references]
  }
  imagePlanPages.value = original
  imagePlanStyleId.value = ab.styleIds[index] ?? imagePlanStyleId.value
  imageAbMode.value = null
  imageAbReady.value = false
  syncImagePromptDrafts()
  imageConfirmOpen.value = true
  showToast(`已用第 ${index + 1} 版当封面，回填后可继续生成正稿（会重新生成全部页）`, 'success')
}

/** 确认页「恢复默认」：按当前风格重算整套提示词（丢弃逐页手改） */
function resetImageConfirmDrafts() {
  if (!imagePlanPages.value.length) return
  clearAbMode()
  imagePlanPages.value = rebuildPlanPrompts(imagePlanPages.value, imagePlanStyleId.value, allImageStyles.value)
  syncImagePromptDrafts()
}

function cancelImagePromptConfirm() {
  if (imageBusy.value) return
  imageConfirmOpen.value = false
  imageProposalOpen.value = false
  imagePromptConfirmDrafts.value = []
  imagePlanPages.value = []
  imagePlanProposals.value = []
  imageAbMode.value = null
  imageAbReady.value = false
}

/** 张数变了：方案页的逐页编排已不匹配，收起等用户重新点生成 */
function setImageCount(n: number) {
  if (imageBusy.value) return
  clearAbMode()
  imageCount.value = n
  imageConfirmOpen.value = false
  imageProposalOpen.value = false
  imagePromptConfirmDrafts.value = []
  imagePlanPages.value = []
  imagePlanProposals.value = []
}

/** 用户点「确认生成」：提示词已是最终值，promptMode=final 原样发送（主进程不再追加） */
function confirmGenerateImages() {
  if (imageBusy.value) return
  if (imageRefPending.value > 0) {
    showToast('参考图还在读取，稍等一下再生成', 'warning')
    return
  }
  // 每一条都必须是最终值：空条目静默过滤会让「选 3 张」只生成 2 张，与页头条数对不上
  const drafts = imagePromptConfirmDrafts.value
  const prompts = drafts.map((p) => p.trim())
  if (prompts.some((p) => !p)) {
    showToast('有提示词为空，请补全或点「恢复默认」后再生成', 'warning')
    return
  }
  if (!prompts.length) {
    showToast('提示词不能为空，请先补全或恢复默认', 'warning')
    return
  }
  void executeImageGeneration(prompts)
}

async function executeImageGeneration(finalPrompts: string[]) {
  const pid = marketing.currentProjectId
  const c = editor.value
  if (!pid || !c) return
  const seq = ++imageSeq
  const contentId = c.id
  imageBusy.value = true
  imageError.value = ''
  imageResult.value = null
  imageDataUrls.value = {}
  imageQuality.value = []
  imageAbReady.value = false
  qualityBusy.value = false
  // 新一轮开始：旧质检响应当场作废
  imageQualitySeq += 1
  imageReadError.value = ''
  // 新一轮开始：上一轮的 runId 不再代表「本次」，清掉（否则历史区继续隐藏它）
  lastImageRunId.value = null
  try {
    // 生成前刷新 Key 来源：用户可能刚在模型配置页改了 Ark Key，状态行不该陈旧
    await loadImageKeyStatus()
    // await 期间用户可能已关窗/切内容：此时不能再发起付费生成（旧实现要等响应回来才丢弃）
    if (seq !== imageSeq || editor.value?.id !== contentId) return
    // 资产目录按 runId 隔离；runId 只含安全字符（进文件路径）
    const runId = `img-${c.id.slice(0, 8)}-${Date.now().toString(36)}`
    // 记录本次确认词 + 整套方案 + 内容快照：全部成功清掉确认草稿后，重开确认页仍能复用。
    // 对抗审查 F1：drafts 是真正发送源，必须回写到 plan.prompt；否则复用会把用户逐页改的词丢回旧值。
    // A/B 是试稿，不能写进「上次正稿」，否则 count 相同时会复用 3 张封面页（F16）。
    imagePlanPages.value = imagePlanPages.value.map((page, index) => ({
      ...page,
      prompt: finalPrompts[index] ?? page.prompt
    }))
    if (!imageAbMode.value) {
      lastConfirmedImagePlan.value = clonePages(imagePlanPages.value)
      lastConfirmedImageStyleId.value = imagePlanStyleId.value
      lastConfirmedImageSnapshot.value = snapshotOf(c)
    }
    const res = await marketing.generateImages(pid, {
      runId,
      prompts: finalPrompts,
      count: finalPrompts.length,
      promptMode: 'final',
      // 逐页参考图（data URL）：有值时主进程走 Seedream 图生图，把图「放进」生成画面
      references: imagePlanPages.value.map((page) => page.references),
      contentId: c.id
    })
    // 先判丢弃再落 ref：生成中关窗/切内容时，在途响应不能把 A 的提示词写进 B 的弹窗
    if (seq !== imageSeq || editor.value?.id !== contentId) return
    // 主进程回传的是实际发送值；老版本没有该字段时回落本次确认的提示词
    lastUsedImagePrompt.value = res.composedPrompt || finalPrompts[0] || ''
    // 期间关过弹窗/切过内容？直接丢弃，别把结果写到别人的弹窗里
    if (seq !== imageSeq || editor.value?.id !== contentId) return
    // L1：先把落盘图全部读成 dataURL，再一次性置 imageResult —— 否则「结果已置、图还没读」的
    // 窗口里点「复制配图」会回落到历史，复制到上一轮的图（审查 P2）
    const urls: Record<string, string> = {}
    if (res.level === 'L1') {
      for (const img of res.images) {
        if (!img.assetRel) continue
        try {
          urls[img.assetRel] = await marketing.readImageAsset(runId, img.assetRel)
        } catch {
          // 单张读失败不阻塞其它，但要让用户看到（否则「已落盘」是死胡同）
          imageReadError.value = '有图片没能读取出来，可用上面的本地路径直接打开'
        }
      }
    }
    if (seq !== imageSeq || editor.value?.id !== contentId) return
    imageDataUrls.value = urls
    imageResult.value = res
    // P2：L1 成功后自动质检（可关闭；失败静默，不阻塞结果展示）
    if (res.level === 'L1' && res.images.length) {
      if (imageQualityEnabled.value) void runImageQuality(res, urls, finalPrompts, c.id)
      // 封面 A/B：全部成功才允许选一版回填正稿（部分失败先让用户重试）
      if (imageAbMode.value && (res.failedCount ?? 0) === 0) imageAbReady.value = true
    }
    if (res.level === 'L1') {
      lastImageRunId.value = runId
      const failed = res.failedCount ?? 0
      if (failed > 0) {
        // 部分失败：保留确认页，用户改完可再生成；但重生成是全量（没有「只补失败张」接口），
        // 文案不能承诺「只重试失败张」，否则会让用户以为不会再花前几张的钱
        showToast(
          `${res.images.length} 张成功、${failed} 张失败；可修改提示词后再生成（会重新请求全部 ${finalPrompts.length} 张）`,
          'warning'
        )
      } else {
        // 全部成功：确认页使命完成，收起；结果区会逐张显示「本次发送提示词」
        imageConfirmOpen.value = false
        imagePromptConfirmDrafts.value = []
      }
    }
  } catch (e) {
    if (seq === imageSeq && editor.value?.id === contentId) {
      // 非 IPC 错误（如渲染端序列化/TypeError）也要把真实原因显示出来：
      // 以前一律兜底成「生成配图失败」，用户和日志都定位不到。
      const detail = e instanceof Error ? e.message : String(e)
      imageError.value = e instanceof MarketingIpcError ? humanize(e) : `生成配图失败：${detail || '未知错误'}`
      // 失败没有「本次发送」可言：清掉，别显示上一次的提示词
      lastUsedImagePrompt.value = ''
    }
  } finally {
    // 只有最新请求能复位 busy，否则旧请求会把新请求的「生成中」提前结束
    if (seq === imageSeq) {
      imageBusy.value = false
      // 索引是主进程写的：生成后重读，历史配图区立刻出现（不用关弹窗再开）
      if (editor.value?.id === contentId) void loadImageHistory(pid, contentId)
    }
  }
}

async function copyImagePrompt(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    showToast('提示词已复制', 'success')
  } catch {
    showToast('复制失败，请手动选中文本', 'error')
  }
}

/**
 * P2：生成后自动质检（advisory）。只取前 4 张，一次多模态调用；
 * 失败/空结果静默隐藏，不阻塞结果展示，也不弹错误打断用户。
 */
async function runImageQuality(
  res: ImageGenResultView,
  urls: Record<string, string>,
  prompts: string[],
  contentId: string
): Promise<void> {
  const pid = marketing.currentProjectId
  if (!pid || res.level !== 'L1') return
  const seq = ++imageQualitySeq
  const entries = res.images
    .map((img, i) => ({
      promptIndex: img.promptIndex ?? i,
      dataUrl: img.assetRel ? urls[img.assetRel] : ''
    }))
    .filter((entry) => Boolean(entry.dataUrl))
    .slice(0, 4)
  if (!entries.length) return
  qualityBusy.value = true
  imageQuality.value = []
  try {
    const scores = await marketing.evaluateImageQuality(pid, {
      images: entries.map((entry) => entry.dataUrl),
      brief: prompts.join('\n\n').slice(0, 500)
    })
    if (seq !== imageQualitySeq) return
    if (editor.value?.id !== contentId || marketing.currentProjectId !== pid) return
    imageQuality.value = scores.map((item) => ({
      ...item,
      index: entries[item.index]?.promptIndex ?? item.index
    }))
  } catch {
    // 质检是增强能力：失败就隐藏，不出 toast 打断
    if (seq === imageQualitySeq && editor.value?.id === contentId) imageQuality.value = []
  } finally {
    if (seq === imageQualitySeq && editor.value?.id === contentId) qualityBusy.value = false
  }
}

/** P2：把本次 L1 结果导出成发布包（图片 + 文案 + manifest） */
async function exportCurrentImages(): Promise<void> {
  const pid = marketing.currentProjectId
  const c = editor.value
  const res = imageResult.value
  const runId = lastImageRunId.value
  if (!pid || !c || !res || res.level !== 'L1' || !runId) return
  const images: Array<{ assetRel: string; promptIndex?: number }> = []
  for (const img of res.images) {
    if (img.assetRel) images.push({ assetRel: img.assetRel, promptIndex: img.promptIndex })
  }
  if (!images.length) {
    showToast('没有可导出的落盘图片', 'warning')
    return
  }
  exportBusy.value = true
  try {
    const out = await marketing.exportImagePackage(pid, {
      contentId: c.id,
      runId,
      images,
      title: c.title,
      content: c.content,
      platform: c.platform,
      tags: null
    })
    showToast(`已导出 ${out.imageCount} 张到 ${out.dir}`, 'success')
  } catch (e) {
    showToast(e instanceof MarketingIpcError ? humanize(e) : '导出发布包失败', 'error')
  } finally {
    exportBusy.value = false
  }
}

// 列表变短（删除/筛选）后页码可能越界：夹紧到最后一页
watch(
  () => marketing.contents.length,
  () => {
    if (page.value > totalPages.value) page.value = totalPages.value
  }
)

// 弹窗的 ESC / 焦点归还由 ModalShell 统一处理（内容中心不再自己挂 window 监听）
onMounted(async () => {
  if (!marketing.projects.length) await marketing.load()
  void loadRuns()
  void loadImageKeyStatus()
  // P1：本地学到的风格（全局风格库，进页面读一次）
  void loadLearnedImageStyles()
  // P2：账号级默认风格（跟随商家切换）
  void loadImageStyleLock()
  watch(
    () => marketing.currentProjectId,
    () => {
      void loadImageStyleLock()
    }
  )
  // 业务线是 computed（自动跟随 currentProject.industry），这里不需要预选赋值
  // 热点 payload 一次性消费（11 未上线前不会有真值；路径先行）
  const p = consumeContentPrefill()
  if (p) {
    prefill.value = p
    topic.value = p.title
    // platform 是无校验的 string|null（来源还带 weibo/… 极易混淆），非法值不预填，
    // 保留默认平台——否则生成必被主进程 VALIDATION_ERROR 拒且 prefill 已清，无 UI 恢复路径
    if (p.platform && isContentPlatform(p.platform)) platform.value = p.platform
  }
  await reload()
})

// 业务线由 computed 跟随 industry 自动更新（改行业后无需再手工重算）

watch(
  () => marketing.currentProjectId,
  () => {
    // 四路中止之二：切商家 → 停生成 + 收面板（未采纳的流式文本丢弃，防串到别家）
    marketing.clearGenerate()
    genCollapsed.value = false
    if (runsPollTimer) {
      clearTimeout(runsPollTimer)
      runsPollTimer = null
    }
    if (failedRefreshTimer) {
      clearTimeout(failedRefreshTimer)
      failedRefreshTimer = null
    }
    closeEditor()
    prefill.value = null
    filterStatus.value = ''
    page.value = 1
    contentType.value = 'post'
    // 场景/素材按商家隔离：沿用上一家的场景（尤其非营销口吻）会把内容写到错误的事实来源上
    contentScene.value = DEFAULT_CONTENT_SCENE
    sceneMaterials.value = ''
    coverOpen.value = false
    reload()
    // 生成记录按 project 隔离：不重载会显示上一个商家的记录
    void loadRuns()
  }
)

watch(
  () => marketing.contentGenStreaming,
  (streaming) => {
    // 流式结束：主进程会把 run 收口成 done/failed，这里立刻刷新一次（不再等手动刷新）
    if (!streaming && marketing.contentGen) {
      void loadRuns()
      void reload()
      // 失败时主进程会清理空占位草稿（run 收口之后），可能晚于这次刷新：补一次延迟刷新
      const failed = marketing.contentGen.angles.some((a) => a.errorCode && !a.aborted)
      if (failed) {
        if (failedRefreshTimer) clearTimeout(failedRefreshTimer)
        failedRefreshTimer = setTimeout(() => {
          failedRefreshTimer = null
          if (runsDisposed) return
          void loadRuns()
          void reload()
        }, 1500)
      }
    }
  }
)

onBeforeUnmount(() => {
  runsDisposed = true
  window.removeEventListener('keydown', onConfirmKeydown)
  // 四路中止之三：组件卸载 → 停生成 + 注销订阅（退出那路在主进程 before-quit）
  marketing.clearGenerate()
  marketing.disposeContent()
  // 最后清轮询定时器：放在中止之后，保持「卸载=停生成+注销订阅」的既有契约形状
  if (runsPollTimer) {
    clearTimeout(runsPollTimer)
    runsPollTimer = null
  }
  if (failedRefreshTimer) {
    clearTimeout(failedRefreshTimer)
    failedRefreshTimer = null
  }
})
</script>

<style scoped>
/* 页面骨架（根容器/页头/空态）吃全局 .page-container/.page-head/.empty-card */
.copy-row { display: flex; gap: var(--space-2); flex-wrap: wrap; align-items: center; margin: var(--space-3) 0 var(--space-4); }
.prompt-box { padding: var(--space-2) 10px; border-top: 1px dashed var(--border-muted); color: var(--text-muted); }
/* 放在 .ver-body 之后不够：同特异性后者赢，这里用两段选择器提高特异性 */
.prompt-section .prompt-text { margin: 0 0 6px; }
.prompt-head { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); }
.prompt-section { border-top: 1px solid var(--border-muted); }
.prompt-sec-head {
  display: flex; align-items: center; justify-content: space-between; gap: var(--space-2);
  width: 100%; padding: 6px 0; cursor: pointer;
  background: transparent; border: 0; color: var(--text-primary);
  font-family: inherit; font-size: var(--text-sm); text-align: left;
}
.step-bar { display: flex; gap: var(--space-2); flex-wrap: wrap; margin: 10px 0 var(--space-1); }
.step {
  display: flex; align-items: center; gap: 6px;
  padding: 6px 10px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: var(--surface-1);
  font-size: var(--text-sm);
}
.step-index {
  width: 18px; height: 18px; border-radius: var(--radius-pill);
  display: inline-flex; align-items: center; justify-content: center;
  font-size: var(--text-xs); background: var(--surface-3);
}
.step-detail { color: var(--text-muted); font-size: var(--text-xs); }
.step-done { border-color: var(--green); }
.step-done .step-index { background: var(--green); color: var(--bg-base); }
.step-active { border-color: var(--accent-text); }
.step-active .step-index { background: var(--accent); color: var(--bg-base); }
.step-failed { border-color: var(--red); }
.step-failed .step-index { background: var(--red); color: var(--bg-base); }
.next-step-bar {
  display: flex; align-items: center; justify-content: space-between; gap: var(--space-3);
  margin: var(--space-3) 0; padding: 10px 12px;
  border: 1px solid var(--accent); border-radius: var(--radius-sm); background: var(--accent-muted);
}
.workflow-bar { display: flex; align-items: center; gap: 6px; margin: var(--space-3) 0; flex-wrap: wrap; }
.wf-stage {
  padding: 3px 10px; border-radius: var(--radius-pill); font-size: var(--text-xs);
  border: 1px solid var(--border); color: var(--text-muted);
}
.wf-stage.done { border-color: var(--green); color: var(--green); }
.wf-stage.current { border-color: var(--accent-text); color: var(--accent-text); background: var(--accent-muted); }
.diff-body { padding: 0; overflow: auto; max-height: 320px; }
.diff-row { padding: 1px 8px; font-family: var(--font-mono); font-size: var(--text-xs); white-space: pre-wrap; }
.diff-add { color: var(--green); }
.diff-del { color: var(--red); text-decoration: line-through; }
.diff-same { opacity: 0.72; }
/* 提示词行内复制按钮：与正文留 8px，不再用内联 margin（规范 §3.1 按钮行与间距） */
.copy-inline { margin-left: var(--space-2); }

.prefill-strip { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px var(--space-4); }

/* 生成表单 */
.gen-row { display: flex; align-items: center; gap: 10px; margin-bottom: var(--space-2); flex-wrap: wrap; }
.gen-label { font-size: var(--text-sm); color: var(--text-muted); width: 56px; flex-shrink: 0; }
/* 场景说明跟在四个 tab 后面，窄屏会换行；不占 .gen-label 固定宽度 */
.scene-hint { flex: 1; min-width: 180px; }
/* 素材/要点是多行文本：与其它单行 input 对齐时按顶对齐，避免标签飘在中间 */
.scene-materials { min-height: 76px; resize: vertical; }
.gen-footer { display: flex; align-items: center; gap: var(--space-2); margin-top: var(--space-3); flex-wrap: wrap; }
.tabs { display: flex; gap: 6px; }
.tab {
  padding: 5px 12px; font-size: var(--text-sm); border-radius: var(--radius-sm);
  border: 1px solid var(--border-muted); background: var(--bg-base);
  color: var(--text-secondary); cursor: pointer; transition: all 0.12s;
}
.tab:hover { border-color: var(--accent-text); color: var(--accent-text); }
.tab.on { background: var(--accent-muted); border-color: var(--accent-text); color: var(--accent-text); }

/* 生成前提示词确认：逐张可编辑（边框区分「这块是花钱前最后一道确认」） */
.image-confirm {
  margin: 6px 0 var(--space-2);
  padding: 10px 12px;
  border: 1px solid var(--accent-text);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
}
.image-confirm-item { margin-top: 6px; display: flex; flex-direction: column; gap: 4px; }
.image-quality-badge { margin-top: 4px; display: flex; gap: 4px; align-items: center; font-size: var(--text-sm); }
.image-export-btn { margin-left: var(--space-2); }
.image-quality-toggle { display: inline-flex; align-items: center; gap: var(--space-1); }
.image-copy-blocked { margin-top: 4px; }
.image-proposal-list { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.image-plan-roles { margin: 4px 0 6px; }
.image-plan-pages { display: flex; flex-direction: column; gap: 2px; margin-bottom: 6px; }
.image-plan-blocking { margin-top: var(--space-2); }
.image-ref-upload { cursor: pointer; }
.image-ref-upload.disabled { cursor: not-allowed; opacity: 0.6; }
.image-ref-input { display: none; }
.image-ref-thumbs { display: flex; flex-wrap: wrap; gap: 6px; margin: 2px 0 4px; }
.image-ref-thumb { position: relative; display: inline-block; }
.image-ref-thumb img {
  width: 48px;
  height: 48px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-muted);
}
.image-ref-remove {
  position: absolute;
  right: -6px;
  top: -6px;
  width: 16px;
  height: 16px;
  padding: 0;
  line-height: 14px;
  font-size: var(--text-xs);
  border: none;
  border-radius: 50%;
  background: var(--danger);
  color: var(--text-on-danger);
  cursor: pointer;
}
.image-key-row { margin-top: 4px; }
.image-key-status { min-width: 0; }
.image-key-spacer { flex: 1; }
.image-key-caret {
  cursor: pointer;
  user-select: none;
  display: inline-block;
  padding: 0 6px;
  font-family: var(--font-mono);
  color: var(--text-muted);
  transform: rotate(180deg);
  transition: transform 0.12s;
}
.image-key-caret.is-expanded { transform: rotate(0deg); }
.image-key-caret:hover { color: var(--accent-text); }
.image-key-detail { margin-top: 4px; }
.image-key-hint { margin-top: 2px; }
.image-confirm-actions { margin-top: 6px; }
.image-failed-note { color: var(--warning); }
.image-sent-list { margin-top: 6px; word-break: break-all; }
.image-sent-item { margin-top: 2px; }
/* 逐页「图上文字」提示：与提示词同源解析；被压缩时用告警色，避免用户以为标题随便被吞 */
.image-text-hint { margin-top: var(--space-1); line-height: 1.6; }
.image-text-clipped { color: var(--yellow); }
.image-slot-title { padding: 6px 10px 0; }
.image-result-thumb { width: 100%; max-height: 220px; object-fit: contain; border-radius: var(--radius-sm); }
.image-local-path { padding: 0 10px 8px; word-break: break-all; }

/* 三路槽位 */
.gen-slots { margin-top: var(--space-3); display: flex; flex-direction: column; gap: var(--space-3); }
.pack-hint { margin-bottom: 2px; }
.slot { border: 1px solid var(--border-muted); border-radius: var(--radius-sm); background: var(--bg-elevated); }
.slot-head { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) 10px; flex-wrap: wrap; }
.slot-body {
  margin: 0; padding: 0 12px 12px; max-height: 280px; overflow: auto;
  font-family: var(--font-mono); font-size: var(--text-xs); line-height: var(--leading-normal);
  white-space: pre-wrap; word-break: break-word;
}
.gen-actions { display: flex; justify-content: flex-end; gap: var(--space-2); }

/* 列表 */
.items { display: flex; flex-direction: column; gap: 6px; }
.item {
  display: flex; align-items: center; gap: 10px; padding: 9px 12px; cursor: pointer;
  border: 1px solid var(--border-muted); border-radius: var(--radius-sm); background: var(--bg-elevated);
}
.item.on { border-color: var(--accent-text); }
.item-title { flex: 1; font-size: var(--text-sm); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-time { white-space: nowrap; }
/* 徽标中性修饰（基类与布局吃全局 .badge） */
.badge-plain { background: var(--bg-base); border: 1px solid var(--border-muted); }

/* 编辑弹窗 */
.edit-grid { display: flex; flex-direction: column; gap: var(--space-2); margin: var(--space-3) 0; }
.edit-grid .form-textarea { width: 100%; resize: vertical; }
.edit-actions { display: flex; gap: var(--space-2); flex-wrap: wrap; margin-top: var(--space-3); }
/* 生成结果收起后的入口条（原内联样式收编） */
.gen-collapsed-bar {
  margin-top: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px dashed var(--border);
  border-radius: var(--radius-sm);
}
.price-warn {
  /* 提示条外观吃全局 .alert.alert-warning，本地只留间距 */
  margin: 6px 0 0;
}

/* 版本 */
.versions { margin-top: var(--space-4); border-top: 1px solid var(--border-muted); padding-top: 10px; }
.ver { border: 1px solid var(--border-muted); border-radius: var(--radius-sm); margin-bottom: 6px; background: var(--bg-base); }
.ver-head { display: flex; align-items: center; gap: var(--space-2); padding: 6px 10px; flex-wrap: wrap; }
.ver-body {
  margin: 0; padding: var(--space-2) 12px; max-height: 220px; overflow: auto;
  font-family: var(--font-mono); font-size: var(--text-xs); line-height: var(--leading-normal); white-space: pre-wrap; word-break: break-word;
}
/* AI 版本徽标：purple 不是语义色，用本地修饰类（不重定义 .badge） */
.badge-ai { background: color-mix(in srgb, var(--purple) 18%, transparent); }

.err {
  /* 提示条外观吃全局 .alert.alert-danger，本地只留间距 */
  margin-top: var(--space-2);
}
</style>
