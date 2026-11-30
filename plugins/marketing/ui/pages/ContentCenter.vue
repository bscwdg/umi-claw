<template>
  <div class="cc">
    <div class="page-header">
      <div>
        <h1>内容中心（Content Center）</h1>
        <p class="text-muted text-sm" style="margin-top: 4px">
          {{
            marketing.currentProject
              ? `${marketing.currentProject.name} · AI 生成 → 编辑 → 版本 → 人工审核发布`
              : '内容按 Project 隔离，先选一个商家'
          }}
        </p>
      </div>
      <div class="flex gap-2" v-if="marketing.currentProjectId">
        <button class="btn" :disabled="listLoading" @click="reload()">
          {{ listLoading ? '刷新中…' : '刷新' }}
        </button>
      </div>
    </div>

    <!-- 空态 -->
    <div v-if="!marketing.currentProjectId" class="card empty-card">
      <div style="font-size: 32px">✍️</div>
      <h3>还没有选择商家</h3>
      <p class="text-muted text-sm" style="max-width: 460px; line-height: 1.7">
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
          <div class="gen-row">
            <span class="gen-label">产物类型</span>
            <div class="tabs">
              <button class="tab" :class="{ on: contentType === 'post' }" @click="setContentType('post')">
                图文文案
              </button>
              <button
                class="tab"
                :class="{ on: contentType === 'shooting_script' }"
                @click="setContentType('shooting_script')"
              >
                分镜脚本
              </button>
            </div>
          </div>
          <div v-if="contentType === 'shooting_script'" class="gen-row">
            <span class="gen-label">业务线</span>
            <div class="tabs">
              <button class="tab" :class="{ on: businessLine === '' }" @click="businessLine = ''">通用</button>
              <button class="tab" :class="{ on: businessLine === 'photography' }" @click="businessLine = 'photography'">摄影</button>
              <button class="tab" :class="{ on: businessLine === 'fashion' }" @click="businessLine = 'fashion'">服饰</button>
              <button class="tab" :class="{ on: businessLine === 'ai' }" @click="businessLine = 'ai'">AI/知识</button>
            </div>
            <span class="text-sm text-muted">按商家行业预选，可改；只影响本次生成</span>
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
              placeholder="想写什么？（留空 = AI 从资料里挑最能打的点）"
              v-model="topic"
            />
          </div>
          <div class="gen-row">
            <span class="gen-label">补充</span>
            <input class="form-input" style="flex: 1" placeholder="面向的具体客户/场景（可选）" v-model="customer" />
          </div>
          <div class="gen-footer">
            <button
              class="btn btn-primary"
              :disabled="marketing.contentGenStreaming || !platform"
              @click="doGenerate()"
            >
              {{ marketing.contentGenStreaming ? '生成中…' : contentType === 'post' ? '生成 3 个版本' : '生成分镜脚本' }}
            </button>
            <button v-if="marketing.contentGenStreaming" class="btn" @click="marketing.stopGenerate()">停止生成</button>
            <span v-if="genError" class="err" style="margin-top: 0">{{ genError }}</span>
          </div>
        </div>

        <!-- 三路流式面板（按 streamId 归并；store 里已是全局单次订阅）
             收起 ≠ 丢弃：点「收起面板（结果保留）」只折叠，结果还在，可从下方入口重新打开 -->
        <div v-if="marketing.contentGen && !genCollapsed" class="gen-slots">
          <div class="pack-hint text-sm text-muted">
            AI 看见了：商家资料 {{ marketing.contentGen.pack?.knowledgeIncluded ?? 0 }}/{{ marketing.contentGen.pack?.knowledgeTotal ?? 0 }} 条注入（{{ marketing.contentGen.pack?.mode === 'truncated' ? truncationReasonText : '全量' }}）
            <template v-if="marketing.contentGen.pack?.mode === 'truncated'">
              · 上下文预算 {{ marketing.contentGen.pack?.budgetTokens }} tokens<template
                v-if="marketing.contentGen.pack?.knowledgeCap"
              >（知识预算上限 {{ marketing.contentGen.pack.knowledgeCap }}）</template>
            </template>
            <template v-if="marketing.contentGen.pack?.businessCompleteness.missing.length">
              · 缺口：{{ marketing.contentGen.pack.businessCompleteness.missing.map((f: string) => BUSINESS_FIELD_LABELS[f] || f).join('、') }}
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
            :disabled="marketing.contentGenStreaming"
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
            <span class="badge badge-plain">{{ PLATFORM_LABELS[c.platform || ''] || '未选平台' }}</span>
            <span class="item-title">{{ c.title || c.topic || '（无标题草稿）' }}</span>
            <span v-if="c.published_at" class="text-sm text-muted">发布于 {{ formatTime(c.published_at) }}</span>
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
            v-if="editorNext && editorNext.key !== 'done' && editorNext.key !== 'unknown'"
            class="btn btn-primary"
            :disabled="saving"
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
             注意：不要用 `editor.content` 当前置条件——空正文的草稿也要能看到 1–4 张选择器
             （生图 prompt 在空正文时会回落到标题/选题，见 doGenerateImages）。 -->
        <div class="gen-row" v-if="editor">
          <span class="gen-label">配图</span>
          <div class="tabs">
            <button
              v-for="n in 4"
              :key="n"
              class="tab"
              :class="{ on: imageCount === n }"
              @click="imageCount = n"
            >
              {{ n }} 张
            </button>
          </div>
          <button class="btn" :disabled="imageBusy" @click="doGenerateImages()">
            {{ imageBusy ? '生成中…' : '生成配图' }}
          </button>
        </div>

        <!-- 生图提示词：默认自动派生（选题 + 正文首句，≤160 字），可改；留空回落默认 -->
        <div class="gen-row" style="margin-top: 4px">
          <span class="gen-label">描述</span>
          <input
            class="form-input"
            :maxlength="IMAGE_PROMPT_MAX"
            v-model="imagePromptDraft"
            @input="imagePromptEdited = true"
            placeholder="画面描述：主体 / 场景 / 风格（留空自动生成）"
            title="这里只写画面，不写营销文案；比例与画质词由生成器自动追加"
          />
          <button class="btn" :disabled="imageBusy" @click="resetImagePrompt()">恢复默认</button>
        </div>

        <!-- M3a：Key 设置入口。单独配置优先；没配就复用模型配置页里 ark- 前缀的 Key。 -->
        <div class="gen-row" style="margin-top: 4px">
          <span class="gen-label">配图 Key</span>
          <span class="text-sm text-muted" style="min-width: 180px">
            <template v-if="!imageKeyStatus.loaded">检查中…</template>
            <template v-else-if="imageKeyStatus.source === 'plugin'">已单独配置（本机安全存储）</template>
            <template v-else-if="imageKeyStatus.source === 'model'">复用模型配置里的 Ark Key</template>
            <template v-else-if="!imageKeyStatus.available">未配置（本机无法单独保存，可在模型配置页配方舟 Key）</template>
            <template v-else>未配置（生成时降级为提示词卡）</template>
          </span>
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
        <div class="text-sm text-muted" style="margin-top: 2px">
          配图使用火山方舟 Seedream 5.0（默认 Flash，可切 Pro），需要方舟 Agent Plan 的 Ark Key（ark-
          开头）；其他厂商的 Key 不能用于生图。
          <template v-if="imageKeyStatus.source === 'none' && imageKeyStatus.capability && !imageKeyStatus.capability.arkProvider">
            当前模型（{{ imageKeyStatus.capability.provider }}<template v-if="imageKeyStatus.capability.model">
              /{{ imageKeyStatus.capability.model }}</template
            >）不是方舟系，请单独配置 Ark Key，或到模型配置页配置一个方舟 provider。
          </template>
        </div>

        <div v-if="imageError" class="err">{{ imageError }}</div>
        <div v-if="imageResult" class="text-sm" style="margin-top: 8px">
          <template v-if="imageResult.level === 'L3'">
            <span class="text-muted">未生成图片（{{ imageReasonText }}）。下面是配图提示词，可复制到任意生图工具：</span>
          </template>
          <template v-else>
            <span class="text-muted">已生成 {{ imageResult.images.length }} 张（耗时 {{ imageResult.durationMs }}ms）</span>
          </template>
        </div>
        <div v-if="imageResult && imageResult.level === 'L1'" class="gen-slots">
          <div v-for="(img, i) in imageResult.images" :key="i" class="slot">
            <img
              v-if="img.assetRel && imageDataUrls[img.assetRel]"
              :src="imageDataUrls[img.assetRel]"
              alt="配图"
              style="width: 100%; max-height: 220px; object-fit: contain; border-radius: 8px"
            />
            <div v-else class="text-sm text-muted">
              {{ img.downloadOk ? '图片已落盘（路径见下）' : '下载失败，可用原链接' }}
            </div>
            <div v-if="img.localPath" class="text-sm" style="word-break: break-all">
              {{ img.localPath }}
            </div>
            <div v-if="imageReadError" class="err">{{ imageReadError }}</div>
            <div v-if="!img.downloadOk && img.url" class="text-sm">{{ img.url }}</div>
          </div>
        </div>
        <!-- 本次实际发给模型的提示词（L1/L3 都显示）：想微调就改上面的「描述」再生成 -->
        <div
          v-if="lastUsedImagePrompt"
          class="text-sm text-muted"
          style="margin-top: 6px; word-break: break-all"
          title="这是实际发给生成器的完整提示词（已含自动追加的比例/构图句）"
        >
          本次发送提示词：{{ lastUsedImagePrompt }}
          <button class="btn btn-sm copy-inline" @click="copyImagePrompt(lastUsedImagePrompt)">复制</button>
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
          <div v-if="editorPriceWarn" class="price-warn">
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
          <button v-if="editor.status === 'draft'" class="btn" :disabled="saving" @click="setStatus('review')">提交审核</button>
          <button v-if="editor.status === 'review'" class="btn" :disabled="saving" @click="setStatus('approved')">审核通过</button>
          <button v-if="editor.status === 'approved' || editor.status === 'draft'" class="btn" :disabled="saving" @click="markPublished()">标记已发布</button>
          <button v-if="editor.status !== 'archived'" class="btn" :disabled="saving" @click="setStatus('archived')">归档</button>
          <button v-else class="btn" :disabled="saving" @click="setStatus('draft')">恢复为草稿</button>
          <button class="btn" @click="regenOnEditor()" :disabled="marketing.contentGenStreaming">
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
        <div v-if="editError" class="err" style="margin-top: 8px">{{ editError }}</div>

        <!-- 版本历史 -->
        <div class="versions">
          <div class="flex items-center justify-between" style="margin-bottom: 6px">
            <h4 style="margin: 0">版本历史</h4>
            <button class="btn btn-sm" :disabled="!dirty" @click="saveAsUserVersion()">把当前编辑存为新版本</button>
          </div>
          <div v-if="!versions.length" class="text-sm text-muted">暂无版本（AI 采纳/手动改稿后会有）</div>
          <div v-for="v in versions" :key="v.id" class="ver">
            <div class="ver-head">
              <span class="badge" :class="v.source === 'ai' ? 'badge-ai' : 'badge-user'">v{{ v.version }} · {{ v.source === 'ai' ? 'AI' : '手改' }}</span>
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

    <!-- 通用二次确认（插件内联实现：不 import 宿主组件，避免 pluginUiHostImport ratchet +1） -->
    <div v-if="confirmDialog.open" class="modal-mask" @click.self="cancelConfirm()">
      <div class="modal" style="max-width: 440px">
        <h3>{{ confirmDialog.title }}</h3>
        <p class="text-sm text-muted" style="margin: 8px 0 16px; line-height: 1.7">{{ confirmDialog.message }}</p>
        <div class="edit-actions">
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

    <transition name="slide">
      <div v-if="toast" class="toast" :class="toast.type">{{ toast.msg }}</div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { diffLines, diffStats, type DiffRow } from '../versionDiff'
import {
  CONTENT_WORKFLOW_STAGES,
  contentWorkflowIndex,
  deriveGenerationSteps,
  nextContentAction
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
  type ContentImageItem
} from '../store'
import ModalShell from '../components/ModalShell.vue'
import { IMAGE_PROMPT_MAX, deriveImagePrompt, normalizeImagePrompt } from '../imagePrompt'
import { stripComposedPrompt } from '../../shared/promptText'
import { initialPromptExpanded, splitPromptSections } from '../promptSections'
import { priceConflictPrompt } from '../../domain/priceConflict'
import { useProjectSwitcher } from '../composables/useProjectSwitcher'
import { useToast } from '../../../../plugin-sdk/src/client-official'
import { consumeContentPrefill, type HotTopicPayload } from '../../../../plugin-sdk/src/client-official'

const marketing = useMarketingStore()
const switcher = useProjectSwitcher()
const { toast, showToast } = useToast()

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
/** 业务线预选：''=通用 / photography / fashion / ai（从 project.industry 推导，UI 可改） */
const businessLine = ref('')
/** 价格核对已提示过的正文签名：同一正文第二次点发布才放行（避免误报卡死老板） */
const priceConflictSignature = ref('')

function setContentType(type: 'post' | 'shooting_script'): void {
  contentType.value = type
  // 分镜脚本本质是抖音口播场景：切过去带选抖音（老板仍可手动切回小红书）
  if (type === 'shooting_script' && platform.value !== 'douyin') platform.value = 'douyin'
}

/** 从行业推导业务线预选（与主进程 deriveBusinessLine 同口径，渲染端本地副本） */
function deriveBusinessLine(industry: string | null | undefined): string {
  const s = String(industry ?? '')
  if (!s) return ''
  // 与主进程 deriveBusinessLine 同序：具体行业优先 AI（AI 摄影→摄影；K12 辅导→通用）
  if (/摄|婚纱|写真|照相/.test(s)) return 'photography'
  if (/服装|服饰|女装|男装|童装|穿搭|鞋包|箱包|配饰/.test(s)) return 'fashion'
  // 餐饮/教育/美业没有对应业务线 → 通用；不能因为行业名里带 AI 就硬套 AI 业务线
  if (/餐|饮|咖啡|茶|烘焙|甜品|小吃|火锅|教育|培训|课程|学校|辅导|考试|考研|考公|美容|美业|美甲|美睫|美发|皮肤|健身|养生|医美/.test(s)) {
    return ''
  }
  if (/AI|人工智能|大模型|智能体|科技|软件|互联网|知识|自媒体|数字化|自动化/i.test(s)) return 'ai'
  return ''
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
    const res = await marketing.generateContent(pid, {
      platform: platform.value,
      contentType: contentType.value,
      businessLine: contentType.value === 'shooting_script' ? businessLine.value || null : null,
      topic: topic.value.trim() || null,
      customer: customer.value.trim() || null,
      // 热点 payload 只跟第一次生成（新建草稿）绑定
      sourceTopicId: prefill.value?.topicId ?? null
    })
    prefill.value = null
    if (res) {
      // 新一代已替换 contentGen：这时才清 adopted（旧 slot 已不存在，避免误采纳）
      for (const k of Object.keys(adopted)) delete adopted[k]
      showToast(
        contentType.value === 'shooting_script' ? '分镜脚本生成中，完成后可采用' : '3 个版本生成中，完成一个可用一个',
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
  const key = editorNext.value?.key
  if (key === 'submit-review') return setStatus('review')
  if (key === 'approve') return setStatus('approved')
  if (key === 'publish') return markPublished()
  if (key === 'restore') return setStatus('draft')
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
    showToast('已采用为正文（草稿），可继续编辑与审核', 'success')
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
    revision_count: c.revision_count ?? 0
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
    content: e.content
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
  // 先把当前编辑落库：生成用的是这些值，随后收弹窗也不至于丢掉改动
  if (dirty.value) {
    // 用默认 keepSnapshot=false：draftPatch 是全量正文，保存后 dirty 应归零，
    // 否则生成失败后关闭弹窗会误报「有未保存改动」
    const ok = await persistEditor({ ...draftPatch(e) }, '已保存当前编辑')
    if (!ok) return
  }
  for (const k of Object.keys(adopted)) delete adopted[k]
  try {
    // 类型取编辑器自己带着的 content_type —— 不去列表里反查：列表受 filterStatus 过滤，
    // 草稿一旦被过滤掉（如刚「标记已发布」）反查就会落空、退化成 'post'，对脚本草稿发起三路图文。
    const type = e.content_type === 'shooting_script' ? 'shooting_script' : 'post'
    contentType.value = type
    await marketing.generateContent(pid, {
      contentId: e.id,
      contentType: type,
      businessLine: type === 'shooting_script' ? businessLine.value || null : null,
      platform: e.platform || platform.value,
      topic: e.topic.trim() || null,
      customer: null
    })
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
  try {
    await marketing.generateContent(pid, {
      platform: platformValue,
      contentType: contentTypeValue,
      businessLine: typeof cursor.businessLine === 'string' ? cursor.businessLine : null,
      topic: typeof cursor.topic === 'string' ? cursor.topic : null,
      // 带上原 contentId：重跑落在同一条草稿上，不新建内容（对抗审查 R5）
      contentId: typeof cursor.contentId === 'string' ? cursor.contentId : null
    })
    showToast('已按上次记录重试生成', 'success')
    void loadRuns()
    // 同 doGenerate：筛选态下新草稿会被过滤掉，复位到全部并回第 1 页
    if (filterStatus.value) filterStatus.value = ''
    page.value = 1
    await reload()
  } catch (e) {
    showToast(e instanceof MarketingIpcError ? humanize(e) : '重试失败', 'error')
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
      contentType: c.content_type,
      businessLine: null,
      topic: c.topic ?? null,
      previousDraft,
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
/** 生图提示词草稿：打开弹窗时按内容自动派生，用户可改；生成时写回实际发送值 */
const imagePromptDraft = ref('')
/** 用户是否手改过描述：没改就让生成时按当前正文重算（改了正文也能跟上） */
const imagePromptEdited = ref(false)
/** 本次实际发给模型的提示词（L1/L3 都显示，便于核对/复制） */
const lastUsedImagePrompt = ref('')
const imageKeyDraft = ref('')
const imageKeyBusy = ref(false)
const imageKeyStatus = reactive({
  loaded: false,
  source: 'none' as 'plugin' | 'model' | 'none',
  available: true,
  capability: null as null | { arkProvider: boolean; provider: string; model: string; hasArkKey: boolean }
})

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

async function doGenerateImages() {
  const pid = marketing.currentProjectId
  const c = editor.value
  if (!pid || !c) return
  const seq = ++imageSeq
  const contentId = c.id
  imageBusy.value = true
  imageError.value = ''
  imageResult.value = null
  imageDataUrls.value = {}
  imageReadError.value = ''
  // 新一轮开始：上一轮的 runId 不再代表「本次」，清掉（否则历史区继续隐藏它）
  lastImageRunId.value = null
  // 生成前刷新 Key 来源：用户可能刚在模型配置页改了 Ark Key，状态行不该陈旧
  await loadImageKeyStatus()
  try {
    // 资产目录按 runId 隔离；runId 只含安全字符（进文件路径）
    const runId = `img-${c.id.slice(0, 8)}-${Date.now().toString(36)}`
    // 用户可改「描述」；留空/清空回落到派生默认值。
    // 没手改过：按「当前」编辑中的标题/选题/正文重算（打开弹窗时预填的值可能已过时）
    const derived = deriveImagePrompt({ topic: c.topic, title: c.title, content: c.content })
    const prompt = normalizeImagePrompt(imagePromptEdited.value ? imagePromptDraft.value : '', derived)
    const res = await marketing.generateImages(pid, {
      runId,
      prompts: [prompt],
      count: imageCount.value,
      contentId: c.id
    })
    // 先判丢弃再落 ref：生成中关窗/切内容时，在途响应不能把 A 的提示词写进 B 的弹窗
    if (seq !== imageSeq || editor.value?.id !== contentId) return
    imagePromptDraft.value = prompt
    // 主进程回传的是实际发送值（含比例/构图句）；老版本没有该字段时回落草稿
    lastUsedImagePrompt.value = res.composedPrompt || prompt
    // 本次 run 的图已经显示在「本次结果」区，历史区不再重复展示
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
    if (res.level === 'L1') lastImageRunId.value = runId
  } catch (e) {
    if (seq === imageSeq && editor.value?.id === contentId) {
      imageError.value = e instanceof MarketingIpcError ? humanize(e) : '生成配图失败'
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
  businessLine.value = deriveBusinessLine(marketing.currentProject?.industry ?? null)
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

// 改行业（同一商家）后也要重新预选业务线，否则「AI 摄影」改「AI 工具教学」仍停在摄影
watch(
  () => marketing.currentProject?.industry,
  () => {
    businessLine.value = deriveBusinessLine(marketing.currentProject?.industry ?? null)
  }
)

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
    closeEditor()
    prefill.value = null
    filterStatus.value = ''
    page.value = 1
    contentType.value = 'post'
    businessLine.value = deriveBusinessLine(marketing.currentProject?.industry ?? null)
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
})
</script>

<style scoped>
.copy-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: var(--space-3) 0 var(--space-4); }
.prompt-box { padding: 8px 10px; border-top: 1px dashed var(--border-muted); color: var(--text-muted); }
/* 放在 .ver-body 之后不够：同特异性后者赢，这里用两段选择器提高特异性 */
.prompt-section .prompt-text { margin: 0 0 6px; }
.prompt-head { display: flex; align-items: center; gap: 8px; margin-bottom: var(--space-3); }
.prompt-section { border-top: 1px solid var(--border-muted); }
.prompt-sec-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  width: 100%; padding: 6px 0; cursor: pointer;
  background: transparent; border: 0; color: var(--text-primary);
  font-family: inherit; font-size: var(--text-sm); text-align: left;
}
.step-bar { display: flex; gap: 8px; flex-wrap: wrap; margin: 10px 0 4px; }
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
.step-active { border-color: var(--accent); }
.step-active .step-index { background: var(--accent); color: var(--bg-base); }
.step-failed { border-color: var(--red); }
.step-failed .step-index { background: var(--red); color: var(--bg-base); }
.next-step-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  margin: var(--space-3) 0 var(--space-3); padding: 10px 12px;
  border: 1px solid var(--accent); border-radius: var(--radius-sm); background: var(--accent-muted);
}
.workflow-bar { display: flex; align-items: center; gap: 6px; margin: var(--space-3) 0 var(--space-3); flex-wrap: wrap; }
.wf-stage {
  padding: 3px 10px; border-radius: var(--radius-pill); font-size: var(--text-xs);
  border: 1px solid var(--border); color: var(--text-muted);
}
.wf-stage.done { border-color: var(--green); color: var(--green); }
.wf-stage.current { border-color: var(--accent); color: var(--accent); background: var(--accent-muted); }
.diff-body { padding: 0; overflow: auto; max-height: 320px; }
.diff-row { padding: 1px 8px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: var(--text-xs); white-space: pre-wrap; }
.diff-add { color: var(--green); }
.diff-del { color: var(--red); text-decoration: line-through; }
.diff-same { opacity: 0.72; }
/* 提示词行内复制按钮：与正文留 8px，不再用内联 margin（规范 §3.1 按钮行与间距） */
.copy-inline { margin-left: var(--space-2); }
.cc { display: flex; flex-direction: column; gap: 20px; width: 100%; }
.page-header { display: flex; align-items: flex-start; justify-content: space-between; }

.empty-card {
  display: flex; flex-direction: column; align-items: center; gap: var(--space-3);
  padding: 48px 24px; text-align: center;
}

.prefill-strip { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 16px; }

/* 生成表单 */
.gen-row { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; }
.gen-label { font-size: 13px; color: var(--text-muted); width: 56px; flex-shrink: 0; }
.gen-footer { display: flex; align-items: center; gap: 8px; margin-top: var(--space-3); flex-wrap: wrap; }
.tabs { display: flex; gap: 6px; }
.tab {
  padding: 5px 12px; font-size: 13px; border-radius: var(--radius-sm);
  border: 1px solid var(--border-muted); background: var(--bg-base);
  color: var(--text-secondary); cursor: pointer; transition: all 0.12s;
}
.tab:hover { border-color: var(--accent); color: var(--accent); }
.tab.on { background: var(--accent-muted); border-color: var(--accent); color: var(--accent); }

/* 三路槽位 */
.gen-slots { margin-top: var(--space-3); display: flex; flex-direction: column; gap: var(--space-3); }
.pack-hint { margin-bottom: 2px; }
.slot { border: 1px solid var(--border-muted); border-radius: var(--radius-sm); background: var(--bg-elevated); }
.slot-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px; flex-wrap: wrap; }
.slot-body {
  margin: 0; padding: 0 12px 12px; max-height: 280px; overflow: auto;
  font-family: var(--font-mono); font-size: 12px; line-height: 1.6;
  white-space: pre-wrap; word-break: break-word;
}
.gen-actions { display: flex; justify-content: flex-end; gap: var(--space-2); }

/* 列表 */
.items { display: flex; flex-direction: column; gap: 6px; }
.item {
  display: flex; align-items: center; gap: 10px; padding: 9px 12px; cursor: pointer;
  border: 1px solid var(--border-muted); border-radius: var(--radius-sm); background: var(--bg-elevated);
}
.item.on { border-color: var(--accent); }
.item-title { flex: 1; font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item-time { white-space: nowrap; }
.badge-plain { background: var(--bg-base); border: 1px solid var(--border-muted); }

/* 编辑弹窗 */
.modal-mask {
  position: fixed; inset: 0; z-index: 1000; background: rgba(0, 0, 0, 0.55);
  display: flex; align-items: center; justify-content: center; padding: 24px;
}
.modal {
  width: min(860px, 96vw); max-height: 90vh; overflow: auto; padding: 18px 20px;
  border-radius: var(--radius); background: var(--bg-elevated); border: 1px solid var(--border-muted);
}
.edit-grid { display: flex; flex-direction: column; gap: 8px; margin: 12px 0; }
.edit-grid .form-textarea { width: 100%; resize: vertical; }
.edit-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: var(--space-3); }
/* 生成结果收起后的入口条（原内联样式收编） */
.gen-collapsed-bar {
  margin-top: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px dashed var(--border);
  border-radius: var(--radius-sm);
}
.price-warn {
  margin: 6px 0 0; padding: 8px 10px; border-radius: var(--radius-sm);
  background: rgba(227, 179, 65, 0.15); border: 1px solid rgba(227, 179, 65, 0.55);
  color: var(--yellow); font-size: 13px; font-weight: 600;
}

/* 版本 */
.versions { margin-top: 16px; border-top: 1px solid var(--border-muted); padding-top: 10px; }
.ver { border: 1px solid var(--border-muted); border-radius: var(--radius-sm); margin-bottom: 6px; background: var(--bg-base); }
.ver-head { display: flex; align-items: center; gap: 8px; padding: 6px 10px; flex-wrap: wrap; }
.ver-body {
  margin: 0; padding: 8px 12px; max-height: 220px; overflow: auto;
  font-family: var(--font-mono); font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-word;
}
.badge-ai { background: rgba(122, 82, 255, 0.18); }
.badge-user { background: rgba(63, 185, 80, 0.16); }

.err { font-size: 13px; color: var(--red); }

.toast {
  position: fixed; bottom: 24px; right: 24px; padding: 10px 18px;
  border-radius: var(--radius-sm); font-size: 13px; font-weight: 500; z-index: 1100;
}
.toast.success { background: rgba(63, 185, 80, 0.9); color: #fff; }
.toast.error { background: rgba(248, 81, 73, 0.9); color: #fff; }
</style>
