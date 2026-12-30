<template>
  <div class="page-container">
    <header class="page-head">
      <div>
        <h2>大肥鱼</h2>
        <p class="page-sub">住在 Umi Claw 里的鱼。默认关闭；启用后她会带着自己的生活和记忆陪你。</p>
      </div>
      <div class="row">
        <button
          class="btn btn-outline"
          :disabled="busy || !status.enabled"
          :title="petVisible ? '把桌宠收起到后台' : '把桌宠显示到桌面'"
          @click="togglePetVisibility"
        >
          {{ petVisible ? '收起桌宠' : '显示桌宠' }}
        </button>
        <button class="btn" :class="status.enabled ? 'btn-danger' : 'btn-primary'" :disabled="busy" @click="toggleEnabled">
          {{ status.enabled ? '停用她' : '启用她' }}
        </button>
      </div>
    </header>

    <DismissibleAlert v-if="error" type="danger" @dismiss="error = ''">{{ error }}</DismissibleAlert>
    <p v-if="toast" class="alert alert-success">{{ toast }}</p>

    <!-- 隐私与安全置顶（合规优先）；默认折叠，同意年龄确认状态在卡内查看 -->
    <CollapsibleCard title="隐私与安全" default-collapsed>
      <label class="check-row">
        <input v-model="ageConfirmed" type="checkbox" @change="saveAgeConfirm" />
        <span>我已满 18 岁（未确认前她不会主动发消息）</span>
      </label>
      <div class="row mt-3">
        <button class="btn" :disabled="busy" @click="exportData">导出她的档案</button>
        <button class="btn btn-danger" :disabled="busy" @click="deleteMemory">删除日记与关系</button>
        <button class="btn btn-danger" :disabled="busy" @click="deleteAll">删除全部</button>
      </div>
      <p class="hint">导出不含密钥；日记会归档到本机 `memory-archive/` 与 Obsidian 的「大肥鱼/归档」，不会直接删除你的笔记。</p>
    </CollapsibleCard>

    <CollapsibleCard title="大肥鱼归档" default-collapsed>
      <p class="hint">
        把 skill 生成的归档包（人格 / 知识 / 主动消息 / 记忆）一次导入：先预览、按分类勾选，确认后自动整包备份；
        只想补知识就点「只导入知识」。归档包是 <code>umi-character-pack/1</code>，不是「技能」页安装的技能包。
        只改单项时用下方对应卡片（人格 / 知识 / 主动消息语料 / 备份）。
      </p>
      <div class="row actions-row">
        <button class="btn btn-primary" :disabled="busy || packBusy || !status.enabled" @click="openArchivePreview('zip')">
          导入归档（zip）
        </button>
        <button class="btn btn-outline" :disabled="busy || packBusy || !status.enabled" @click="openArchivePreview('folder')">
          导入归档（文件夹）
        </button>
        <button class="btn btn-outline" :disabled="busy || packBusy || !status.enabled" @click="openArchivePreview('zip', true)">
          只导入知识
        </button>
        <button class="btn" :disabled="busy || packBusy" @click="exportPack">导出归档</button>
      </div>
      <p v-if="packHint" class="hint">{{ packHint }}</p>
      <div v-if="packNeedsIndex" class="row">
        <button class="btn btn-outline" :disabled="busy || !status.enabled" @click="rebuildKnowledgeIndex">重建索引</button>
        <span class="hint">导入知识后重建索引，她才能检索到。</span>
      </div>
    </CollapsibleCard>

    <CollapsibleCard title="当前状态">
      <div class="grid-3 stat-grid">
        <div><span class="k">功能</span><span class="v">{{ status.enabled ? '已启用' : '未启用' }}</span></div>
        <div><span class="k">模块</span><span class="v">{{ status.storeReady ? '已就绪' : '未就绪' }}</span></div>
        <div><span class="k">阶段</span><span class="v">{{ stageLabel }}</span></div>
        <div><span class="k">熟悉度</span><span class="v">{{ state.familiarity }} / 100</span></div>
        <div><span class="k">亲密度</span><span class="v">{{ state.intimacy }} / 100</span></div>
        <div><span class="k">心情</span><span class="v">{{ state.mood || '平静' }}</span></div>
        <div>
          <span class="k">桌宠</span>
          <span class="v">{{ petVisible ? '显示中' : status.enabled ? '已收起' : '未启用' }}</span>
        </div>
      </div>
      <div class="row mt-3">
        <span class="hint">
          {{ status.enabled ? (petVisible ? '桌宠正在桌面显示；' : '桌宠已收起；可用页头或侧栏底部小角色「出去玩玩」显示；') : '启用她后可显示桌面桌宠；' }}
          尺寸 / 点击穿透可在「详细设置 → 桌宠」调整。
        </span>
      </div>
    </CollapsibleCard>

    <CollapsibleCard title="互动" default-collapsed>
      <div class="row">
        <button class="btn" :disabled="busy || !status.enabled" @click="interact('pat')">摸摸头</button>
        <button class="btn" :disabled="busy || !status.enabled" @click="interact('feed')">投喂</button>
        <!-- 语音入口只读能力位：TTS Key 或 QQ 渠道缺任何一项，按钮直接不出现（不是点了才报错） -->
        <button
          v-if="voiceSendReady"
          class="btn"
          :disabled="busy || !status.enabled || !voiceTarget.ready"
          @click="sendVoice"
        >
          发一条语音
        </button>
      </div>
      <p v-if="status.enabled && !petVisible" class="hint">
        桌宠当前已收起；互动仍会更新关系数值，显示桌宠后可看到动作。
      </p>
      <p v-if="voiceSendReady" class="hint">{{ voiceTargetHint }}</p>
      <div v-if="voiceSendReady && !voiceTarget.ready" class="row">
        <button class="btn btn-sm btn-outline" @click="refreshCapabilities">重新检查</button>
      </div>
      <template v-if="!voiceSendReady">
        <p class="hint">语音入口需要 TTS Key 与 QQ 渠道都就绪；配置好后这里才会出现「发一条语音」。</p>
        <div class="row">
          <button v-if="!capabilities.character.ttsReady" class="btn btn-sm btn-outline" @click="go('/voice')">
            去配置 TTS
          </button>
          <button v-if="!capabilities.character.qqVoiceReady" class="btn btn-sm btn-outline" @click="go('/channelsPage')">
            去接 QQ 渠道
          </button>
        </div>
      </template>
      <p v-if="conversationVoice.tts === 'off'" class="hint">
        对话内语音（OpenClaw）当前关闭：QQ 里她只会回文字。要语音回复请到「语音」页开启并重启网关。
      </p>
      <p v-else-if="!conversationVoiceReady" class="hint">
        对话内语音已开启，但当前不可用：{{ conversationVoice.reason || '未检测到可用通道' }}。请到「语音」页处理。
      </p>
      <p v-else class="hint">
        对话内语音已开启（{{ conversationVoiceSettingLabel }}），当前通道：{{ conversationVoiceChannelLabel }}。
      </p>
    </CollapsibleCard>

    <CollapsibleCard title="首启三问">
      <div class="row">
        <label class="lab">怎么称呼你</label>
        <input v-model="addressDraft" class="form-input" maxlength="40" placeholder="默认「你」" />
      </div>
      <div class="row">
        <label class="lab">关系模式</label>
        <select v-model="modeDraft" class="form-select">
          <option value="companion">朋友（搭子）</option>
          <option value="sister">妹妹</option>
          <option value="lover">恋人未满</option>
        </select>
      </div>
      <div class="row">
        <label class="lab">不能叫的称呼</label>
        <input v-model="tabooDraft" class="form-input" placeholder="逗号分隔；留空 = 不限制任何称呼" />
      </div>
      <p class="hint">称呼只来自你；答「没有」或留空 = 空列表 = 什么都能叫（建议项不默认生效）。</p>
      <div class="row actions-row">
        <button class="btn btn-primary" :disabled="busy || !status.enabled" @click="saveOnboarding">保存引导设置</button>
        <button class="btn" :disabled="busy || !status.enabled" @click="runBootstrap">一键初始化</button>
      </div>
      <ul v-if="bootstrapReport" class="steps">
        <li v-for="step in bootstrapReport.steps" :key="step.id" :class="{ bad: !step.ok }">
          <span class="dot">{{ step.ok ? '✓' : '×' }}</span>
          <span class="name">{{ step.name }}</span>
          <span class="detail">{{ step.detail }}</span>
        </li>
      </ul>
      <div v-if="failedFlags.length" class="row flex-wrap mt-3">
        <button v-for="f in failedFlags" :key="f.key" class="btn btn-outline" @click="go(f.to)">
          {{ f.label }}未就绪 · 去配置
        </button>
      </div>
    </CollapsibleCard>

    <CollapsibleCard title="人格" default-collapsed>
      <p class="hint">
        人格 = SOUL / IDENTITY / AGENTS / USER 四个文件。导出可备份或换到别的机器；导入会先备份旧人格，
        导入后这些文件视为你手写的内容，不会再被模板覆盖。
      </p>
      <div class="row actions-row">
        <button class="btn" :disabled="busy" @click="exportPersona">导出人格包</button>
        <button class="btn" :disabled="busy" @click="pickPersonaFile">导入人格包</button>
        <button class="btn btn-outline" :disabled="busy" @click="openPersonaFolder">查看文件</button>
        <input
          ref="personaFileInput"
          type="file"
          accept="application/json,.json"
          class="hidden"
          @change="onPersonaFilePicked"
        />
      </div>
      <p v-if="personaHint" class="hint">{{ personaHint }}</p>
    </CollapsibleCard>

    <CollapsibleCard title="知识" default-collapsed>
      <p class="hint">
        把世界书/角色卡/约定写进既有 Obsidian 的「大肥鱼」目录（不新增知识库）。导入内容会进她的检索
        上下文：只导入你信任的来源。同名笔记不会覆盖（会加序号）；单文件 ≤512KB、一次 ≤20 个/2MB。
        一般 Obsidian 会自动增量索引；检索不到时再点「重建索引」，并确认「知识库」页的 MCP 已启用。
      </p>
      <div class="row">
        <label class="lab">类别</label>
        <select v-model="knowledgeCategory" class="form-select">
          <option value="世界书">世界书</option>
          <option value="角色卡">角色卡</option>
          <option value="关系/约定">关系 / 约定</option>
        </select>
        <button class="btn" :disabled="busy || !status.enabled" @click="pickKnowledgeFiles">选择文件并导入</button>
        <button class="btn btn-outline" :disabled="busy || !status.enabled" @click="rebuildKnowledgeIndex">重建索引</button>
        <button
          class="btn btn-outline"
          :disabled="busy || !knowledgeHealth?.vaultExists"
          @click="openKnowledgeFolder"
        >
          查看文件
        </button>
        <input
          ref="knowledgeFileInput"
          type="file"
          accept=".md,.txt,text/markdown,text/plain"
          multiple
          class="hidden"
          @change="onKnowledgeFilesPicked"
        />
      </div>
      <div class="grid-3 stat-grid health mt-3">
        <div>
          <span class="k">vault</span>
          <span class="v">{{ knowledgeHealth ? (knowledgeHealth.vaultExists ? '✓ 已配置' : '× 未配置/不存在') : '…' }}</span>
        </div>
        <div>
          <span class="k">MCP</span>
          <span class="v">{{ knowledgeHealth ? (knowledgeHealth.obsidianEnabled ? '✓ 已启用' : '× 未启用') : '…' }}</span>
        </div>
        <div>
          <span class="k">索引</span>
          <span class="v">{{ knowledgeIndexText }}</span>
        </div>
        <div>
          <span class="k">角色笔记</span>
          <span class="v">{{ knowledgeHealth ? knowledgeHealth.characterNotes + (knowledgeHealth.characterNotes >= 500 ? '+ 篇' : ' 篇') : '…' }}</span>
        </div>
      </div>
      <p v-if="knowledgeHealth && !knowledgeHealth.searchable" class="hint">
        她当前还检索不到这些知识：{{ knowledgeReasonText }}。按提示处理后点「重新检查」。
      </p>
      <div class="row">
        <button class="btn btn-outline" :disabled="busy" @click="refreshKnowledgeHealth">重新检查</button>
      </div>
      <p v-if="knowledgeHealth && knowledgeHealth.warnings && knowledgeHealth.warnings.length" class="hint">
        提示：{{ knowledgeWarningText }}（旧索引通常仍可用）
      </p>
      <p v-if="knowledgeHint" class="hint">{{ knowledgeHint }}</p>
    </CollapsibleCard>

    <CollapsibleCard title="连接自检" default-collapsed>
      <div class="grid-3 stat-grid">
        <div>
          <span class="k">agent</span><span class="v">{{ flag(status.agentReady) }}</span>
          <button v-if="!status.agentReady" class="btn btn-sm btn-outline" @click="go('/config')">去配置</button>
        </div>
        <div>
          <span class="k">网关</span><span class="v">{{ flag(status.gatewayReady) }}</span>
          <button v-if="!status.gatewayReady" class="btn btn-sm btn-outline" @click="go('/dashboard')">去查看</button>
        </div>
        <div>
          <span class="k">Obsidian</span><span class="v">{{ flag(status.obsidianReady) }}</span>
          <button v-if="!status.obsidianReady" class="btn btn-sm btn-outline" @click="go('/obsidian')">去配置</button>
        </div>
        <div>
          <span class="k">外部渠道</span><span class="v">{{ flag(status.qqReady) }}</span>
          <button v-if="!status.qqReady" class="btn btn-sm btn-outline" @click="go('/channelsPage')">去配置</button>
        </div>
        <div>
          <span class="k">TTS</span><span class="v">{{ flag(capabilities.character.ttsReady) }}</span>
          <button
            v-if="!capabilities.character.ttsReady"
            class="btn btn-sm btn-outline"
            @click="go('/voice')"
          >
            去配置
          </button>
        </div>
        <div>
          <span class="k">对话内语音</span><span class="v">{{ flag(conversationVoiceReady) }}</span>
          <button
            v-if="!conversationVoiceReady"
            class="btn btn-sm btn-outline"
            @click="go('/voice')"
          >
            去配置
          </button>
        </div>
        <div>
          <span class="k">记忆检索</span><span class="v">{{ flag(status.memorySearchReady) }}</span>
          <button v-if="!status.memorySearchReady" class="btn btn-sm btn-outline" @click="go('/obsidian')">去配置</button>
        </div>
      </div>
      <p class="hint">
        记忆/世界书/日记走既有 Obsidian：在「知识库」页启用 MCP 并重建索引后，她才能检索回忆。
        外部渠道（QQ/飞书/微信）任一配置即可；不配也不影响在应用里聊天。
      </p>
    </CollapsibleCard>

    <CollapsibleCard title="聊天渠道" default-collapsed>
      <p class="hint">
        勾选后，这些渠道内被渠道策略放行的会话（含群聊）会路由给大肥鱼（文本）；保存后需重启
        OpenClaw 网关生效。语音条仍需 TTS 与 QQ 凭据，和这里独立。
      </p>
      <p v-if="!status.enabled" class="hint">
        当前已停用：可以先「断开聊天渠道」，或重新启用后再勾选保存。
      </p>
      <DismissibleAlert
        v-if="chatChannelsError"
        type="danger"
        @dismiss="chatChannelsError = ''"
      >{{ chatChannelsError }}</DismissibleAlert>
      <p v-else-if="chatChannelsLoading && !chatChannels.length" class="hint">正在读取聊天渠道…</p>
      <div v-else-if="!chatChannels.length">
        <p class="hint">
          {{ chatChannelsLoaded ? '还没有已配置的聊天渠道。' : '上次读取聊天渠道失败，请点击「重新检查」重试。' }}
        </p>
        <div class="row">
          <button class="btn btn-outline" @click="go('/channelsPage')">去渠道接入</button>
        </div>
      </div>
      <div v-else class="channel-list">
        <label v-for="ch in chatChannels" :key="ch.id" class="check-row">
          <input
            v-model="chatChannelSelection"
            type="checkbox"
            :value="ch.id"
            :disabled="chatChannelsBusy || !status.enabled || Boolean(ch.blockedReason)"
          />
          <span>
            {{ ch.label }}
            <span class="hint">
              （{{ ch.id }}{{ ch.accounts.length ? ' · ' + ch.accounts.join(' / ') : '' }}{{
                ch.blockedReason === 'multi-account'
                  ? ' · 多账号渠道暂不支持自动接管，请用 OpenClaw 逐账号绑定'
                  : ch.blockedReason === 'other-agent'
                    ? ` · 已被 ${ch.blockedBy || '其它 agent'} 的默认账号/peer 规则占用，请先在 OpenClaw 解绑`
                    : ch.boundTo === 'feiyu'
                      ? ' · 已绑定大肥鱼'
                      : ch.boundTo === 'other'
                        ? ' · 其它 agent 仅 wildcard 绑定；保存后默认账号改由大肥鱼接管'
                        : ''
              }}）
            </span>
          </span>
        </label>
      </div>
      <div class="row actions-row">
        <button
          class="btn btn-primary"
          :disabled="
            chatChannelsBusy ||
            !status.enabled ||
            !chatChannelsLoaded ||
            Boolean(chatChannelsError) ||
            !chatChannels.length
          "
          @click="saveChatChannels"
        >
          {{ chatChannelsBusy ? '保存中…' : '保存聊天渠道' }}
        </button>
        <button
          class="btn btn-danger"
          :disabled="
            chatChannelsBusy ||
            !chatChannels.some((c) => c.boundTo === 'feiyu')
          "
          @click="clearChatChannelsNow"
        >
          断开聊天渠道
        </button>
        <button class="btn btn-outline" :disabled="chatChannelsBusy" @click="refreshChatChannels">
          重新检查
        </button>
      </div>
      <p v-if="chatChannelsHint" class="hint">{{ chatChannelsHint }}</p>
    </CollapsibleCard>

    <CollapsibleCard title="聊两句" default-collapsed>
      <div class="chat-log">
        <div v-for="(m, i) in messages" :key="i" class="msg" :class="m.role">
          <span class="who">{{ m.role === 'user' ? '你' : '她' }}</span>
          <img v-if="m.sticker" class="chat-sticker" :src="m.sticker" alt="表情包" />
          <span class="text">{{ m.streaming && !m.text ? '正在想…' : m.text }}<span v-if="m.streaming" class="cursor">▍</span></span>
        </div>
        <p v-if="!messages.length" class="hint">还没聊过。说句话试试。</p>
      </div>
      <div class="row">
        <input
          v-model="draft"
          class="form-input"
          :disabled="streaming"
          placeholder="跟她说点什么（Enter 发送）"
          @keydown.enter="sendMessage"
        />
        <button class="btn btn-primary" :disabled="!draft.trim() || streaming || !status.enabled" @click="sendMessage">
          发送
        </button>
        <button class="btn" :disabled="!streaming" @click="stopStreaming">停止</button>
        <button class="btn" @click="clearChat">清空</button>
      </div>
      <p class="hint">
        清空只轮换会话上下文；日记与关系记忆不受影响。首次或隔很久的回复可能要几十秒（网关/模型冷启动），
        失败会显示在页面上方。
      </p>
    </CollapsibleCard>

    <CollapsibleCard title="她的一天" default-collapsed>
      <pre v-if="lifeDoc" class="life-doc">{{ lifeDoc }}</pre>
      <p v-else class="hint">还没生成。启用后她会每天写自己的一天。</p>
      <div class="row mt-3">
        <button
          class="btn"
          :class="proactiveEnabled ? 'btn-danger' : 'btn-primary'"
          :disabled="busy || !status.enabled"
          @click="toggleProactive"
        >
          {{ proactiveEnabled ? '关闭主动消息' : '开启主动消息' }}
        </button>
        <button class="btn" :disabled="busy || !status.enabled" @click="quietDays">安静三天</button>
        <button class="btn" :disabled="busy || !status.enabled" @click="cancelQuiet">取消安静</button>
      </div>
      <p class="hint">安静期间不发主动消息，不影响聊天与好感；免打扰时段与每日上限在设置里改。</p>
    </CollapsibleCard>

    <CollapsibleCard title="主动消息语料" default-collapsed>
      <p class="hint">
        内置 {{ contentOverview?.builtinTopicCount ?? 0 }} 张话题、{{ contentOverview?.lineGroups.length ?? 0 }}
        个台词组；内置项可以「停用/恢复」，话题/台词/生活卡都可以新增、编辑、删除自己的版本。
        话题按 id 接管内置卡，台词按组追加去重；改动下一轮主动消息立即生效。
      </p>
      <div class="row actions-row">
        <button class="btn btn-outline" :disabled="contentBusy" @click="pickTopicsFile">导入话题</button>
        <button class="btn btn-outline" :disabled="contentBusy" @click="pickLinesFile">导入台词</button>
        <button class="btn" :disabled="contentBusy" @click="exportContentDeck">导出当前语料</button>
        <button class="btn btn-primary" :disabled="contentBusy" @click="openContentEditor(contentTab)">
          新增{{ contentTabLabel }}
        </button>
        <button class="btn btn-outline" :disabled="contentBusy" @click="restoreContentKind">恢复内置{{ contentTabLabel }}</button>
        <button
          class="btn btn-danger"
          :disabled="contentBusy || !hasUserContent"
          @click="resetAllContent"
        >
          清空我的语料
        </button>
        <input
          ref="topicsFileInput"
          type="file"
          accept="application/json,.json"
          class="hidden"
          @change="onTopicsFilePicked"
        />
        <input
          ref="linesFileInput"
          type="file"
          accept="application/json,.json"
          class="hidden"
          @change="onLinesFilePicked"
        />
      </div>
      <div class="row content-tabs">
        <button
          v-for="tab in CONTENT_TABS"
          :key="tab.kind"
          class="btn btn-sm"
          :class="contentTab === tab.kind ? 'btn-primary' : ''"
          :disabled="contentBusy"
          @click="switchContentTab(tab.kind)"
        >
          {{ tab.label }}
        </button>
      </div>
      <p v-if="contentHint" class="hint">{{ contentHint }}</p>
      <DismissibleAlert
        v-if="contentLibraryError"
        type="danger"
        @dismiss="contentLibraryError = ''"
      >{{ contentLibraryError }}</DismissibleAlert>

      <!-- 话题 -->
      <ul v-if="contentTab === 'topics'" class="corpus-list">
        <li
          v-for="topic in contentTopicItems"
          :key="`${topic.source}-${topic.id}`"
          class="corpus-item"
          :class="{ 'corpus-disabled': topic.disabled }"
        >
          <span class="corpus-name">{{ topic.title }}</span>
          <span class="corpus-meta">
            {{ topic.id }}<template v-if="topic.seasons?.length"> · {{ topic.seasons.join('、') }}</template>
          </span>
          <span :class="['badge', topic.source === 'user' ? 'badge-success' : 'badge-info']">
            {{ topic.source === 'user' ? '我的' : '内置' }}
          </span>
          <span v-if="topic.disabled" class="corpus-locked">已停用</span>
          <template v-if="topic.source === 'builtin'">
            <button
              v-if="!topic.disabled"
              class="btn btn-outline btn-sm"
              :disabled="contentBusy"
              @click="openContentEditor('topics', topic, true)"
            >
              编辑副本
            </button>
            <button
              class="btn btn-sm"
              :class="topic.disabled ? 'btn-success' : 'btn-danger'"
              :disabled="contentBusy"
              @click="setContentDisabled('topics', topic.id, !topic.disabled)"
            >
              {{ topic.disabled ? '恢复' : '停用' }}
            </button>
          </template>
          <template v-else>
            <button class="btn btn-outline btn-sm" :disabled="contentBusy" @click="openContentEditor('topics', topic)">
              编辑
            </button>
            <button class="btn btn-sm btn-danger" :disabled="contentBusy" @click="removeContentItem('topics', topic.id)">
              删除
            </button>
          </template>
        </li>
      </ul>

      <!-- 台词 -->
      <div v-if="contentTab === 'lines'">
        <div v-for="group in contentLineGroups" :key="group.name" class="corpus-group">
          <div class="corpus-group-head">
            <span class="corpus-name">{{ group.name }}</span>
            <span class="corpus-meta">
              内置 {{ group.builtinLines.length }} 句 · 我的 {{ group.userLines.length }} 句
            </span>
            <button
              class="btn btn-sm"
              :class="group.disabled ? 'btn-success' : 'btn-danger'"
              :disabled="contentBusy"
              @click="setContentDisabled('lines', `${group.name}::`, !group.disabled)"
            >
              {{ group.disabled ? '整组恢复' : '整组停用' }}
            </button>
            <button class="btn btn-outline btn-sm" :disabled="contentBusy" @click="openContentEditor('lines', { group: group.name })">
              新增
            </button>
          </div>
          <ul class="corpus-list">
            <li
              v-for="line in group.lines"
              :key="line.key"
              class="corpus-item"
              :class="{ 'corpus-disabled': line.disabled }"
            >
              <span class="corpus-line">{{ line.text }}</span>
              <span :class="['badge', line.source === 'user' ? 'badge-success' : 'badge-info']">
                {{ line.source === 'user' ? '我的' : '内置' }}
              </span>
              <span v-if="line.disabled" class="corpus-locked">已停用</span>
              <template v-if="line.source === 'builtin'">
                <button
                  v-if="!group.disabled"
                  class="btn btn-sm"
                  :class="line.disabled ? 'btn-success' : 'btn-danger'"
                  :disabled="contentBusy"
                  @click="setContentDisabled('lines', line.key, !line.disabled)"
                >
                  {{ line.disabled ? '恢复' : '停用' }}
                </button>
                <span v-else class="corpus-locked">整组已停用</span>
              </template>
              <template v-else>
                <button class="btn btn-outline btn-sm" :disabled="contentBusy" @click="openContentEditor('lines', line)">
                  编辑
                </button>
                <button class="btn btn-sm btn-danger" :disabled="contentBusy" @click="removeContentItem('lines', line.key)">
                  删除
                </button>
              </template>
            </li>
          </ul>
        </div>
      </div>

      <!-- 生活卡 -->
      <ul v-if="contentTab === 'lifeCards'" class="corpus-list">
        <li
          v-for="card in contentLifeItems"
          :key="`${card.source}-${card.id}`"
          class="corpus-item"
          :class="{ 'corpus-disabled': card.disabled }"
        >
          <span class="corpus-name">{{ card.activity }}</span>
          <span class="corpus-meta">
            {{ card.id }} · {{ card.slots?.join('、') }} · 阶段 {{ card.minStage }} · 权重 {{ card.weight }}
          </span>
          <span :class="['badge', card.source === 'user' ? 'badge-success' : 'badge-info']">
            {{ card.source === 'user' ? '我的' : '内置' }}
          </span>
          <span v-if="card.disabled" class="corpus-locked">已停用</span>
          <template v-if="card.source === 'builtin'">
            <button
              v-if="!card.disabled"
              class="btn btn-outline btn-sm"
              :disabled="contentBusy"
              @click="openContentEditor('lifeCards', card, true)"
            >
              编辑副本
            </button>
            <button
              class="btn btn-sm"
              :class="card.disabled ? 'btn-success' : 'btn-danger'"
              :disabled="contentBusy"
              @click="setContentDisabled('lifeCards', card.id, !card.disabled)"
            >
              {{ card.disabled ? '恢复' : '停用' }}
            </button>
          </template>
          <template v-else>
            <button class="btn btn-outline btn-sm" :disabled="contentBusy" @click="openContentEditor('lifeCards', card)">
              编辑
            </button>
            <button class="btn btn-sm btn-danger" :disabled="contentBusy" @click="removeContentItem('lifeCards', card.id)">
              删除
            </button>
          </template>
        </li>
      </ul>
    </CollapsibleCard>

    <CollapsibleCard title="桌宠形象" default-collapsed>
      <p class="hint">
        默认使用内置开源大肥鱼形象与序列帧动作（按 60fps 时间片播放；作者 YunYueSama / codex-deepseek-pet，许可见关于与 NOTICE）。
        这里导入你自己的图后，会按槽位覆盖内置形象；未导入时仍显示内置动画。
        旧版「整体形象」：导入一张图作为所有状态的兜底（PNG / JPEG / WebP / GIF，动图会动；≤8MB；不支持 SVG）。
        它与下面的「形象包」互不影响：清空只删这张整体图，不会动六态/情绪形象。
      </p>
      <div class="pet-preview">
        <img
          v-if="petAppearance && petAppearance.kind === 'image'"
          class="pet-preview-img"
          :src="petAppearance.dataUrl"
          alt="桌宠形象预览"
        />
        <img
          v-else
          class="pet-preview-img pet-preview-builtin"
          :src="PET_PORTRAIT_URL"
          alt="内置开源大肥鱼形象"
        />
      </div>
      <div class="row">
        <button class="btn" :disabled="busy" @click="pickPetAppearance">导入整体形象</button>
        <button
          v-if="petAppearance && petAppearance.kind === 'image'"
          class="btn btn-danger"
          :disabled="busy"
          @click="clearPetAppearance"
        >
          清空整体形象
        </button>
        <input
          ref="petAppearanceInput"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          class="hidden"
          @change="onPetAppearancePicked"
        />
      </div>

      <!-- D5 形象包：六态 6 张 + 情绪 ≤12 张（单图 ≤8MB） -->
      <div class="appearance-pack">
        <p class="hint">
          形象包：六态各 1 张、情绪最多 12 张；单图 ≤8MB，仅 PNG / JPEG / WebP / GIF。
          留空的状态/情绪回退到整体形象，再回退到内置开源大肥鱼动画；预览按需加载，不会一次拉全部大图。
        </p>
        <div class="appearance-grid">
          <div v-for="slot in APPEARANCE_STATE_SLOTS" :key="slot.key" class="appearance-cell">
            <img
              v-if="appearancePreviews[appearanceSlotKey({ kind: 'state', state: slot.key })]"
              class="appearance-thumb"
              :src="appearancePreviews[appearanceSlotKey({ kind: 'state', state: slot.key })]"
              :alt="slot.label"
            />
            <div v-else class="appearance-thumb appearance-art appearance-empty">未导入</div>
            <span class="appearance-label">{{ slot.label }}</span>
            <span class="hint">{{
              appearancePack?.states[slot.key]
                ? formatAppearanceBytes(appearancePack.states[slot.key]?.bytes ?? 0)
                : '内置'
            }}</span>
            <div class="row">
              <button
                class="btn"
                :disabled="busy || appearanceSlotBusy"
                @click="pickAppearanceSlot({ kind: 'state', state: slot.key })"
              >
                导入
              </button>
              <button
                v-if="appearancePack?.states[slot.key]"
                class="btn btn-ghost"
                :disabled="busy || appearanceSlotBusy"
                @click="previewAppearanceSlot({ kind: 'state', state: slot.key })"
              >
                预览
              </button>
              <button
                v-if="appearancePack?.states[slot.key]"
                class="btn btn-danger"
                :disabled="busy || appearanceSlotBusy"
                @click="removeAppearanceSlot({ kind: 'state', state: slot.key })"
              >
                清除
              </button>
            </div>
          </div>
        </div>
        <div class="row">
          <input
            v-model="appearanceEmotion"
            class="form-input"
            maxlength="12"
            placeholder="情绪名（如 开心）"
          />
          <button
            class="btn"
            :disabled="busy || appearanceSlotBusy || !appearanceEmotion.trim()"
            @click="pickAppearanceEmotion"
          >
            导入情绪图
          </button>
          <span class="hint">{{ appearancePack?.emotions.length ?? 0 }} / 12 张</span>
        </div>
        <div v-if="appearancePack?.emotions.length" class="appearance-grid">
          <div
            v-for="item in appearancePack.emotions"
            :key="item.emotion"
            class="appearance-cell"
          >
            <img
              v-if="appearancePreviews[appearanceSlotKey({ kind: 'emotion', emotion: item.emotion })]"
              class="appearance-thumb"
              :src="appearancePreviews[appearanceSlotKey({ kind: 'emotion', emotion: item.emotion })]"
              :alt="item.emotion"
            />
            <div v-else class="appearance-thumb appearance-art appearance-empty">未导入</div>
            <span class="appearance-label">{{ item.emotion }}</span>
            <span class="hint">{{ formatAppearanceBytes(item.bytes) }}</span>
            <div class="row">
              <button
                class="btn btn-ghost"
                :disabled="busy || appearanceSlotBusy"
                @click="previewAppearanceSlot({ kind: 'emotion', emotion: item.emotion })"
              >
                预览
              </button>
              <button
                class="btn btn-danger"
                :disabled="busy || appearanceSlotBusy"
                @click="removeAppearanceSlot({ kind: 'emotion', emotion: item.emotion })"
              >
                删除
              </button>
            </div>
          </div>
        </div>
        <input
          ref="appearanceSlotInput"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          class="hidden"
          @change="onAppearanceSlotPicked"
        />
      </div>

      <!-- Codex V1/V2 动画宠物包（用户本机导入，不随安装包分发） -->
      <div class="appearance-pack pet-pack-panel">
        <p class="hint">
          <strong>Codex 动画宠物包（V1 / V2）</strong><br />
          导入官方格式的 pet.json + spritesheet.webp：V1 为 1536×1872（8×9），V2 为 1536×2288
          （8×11），单格 192×208，图集 ≤20MB。宠物包只保存在本机数据目录，不随安装包分发；
          请自行确认导入包的许可。
          显示优先级：六态/情绪图覆盖对应状态 → 已启用的宠物包 → 旧版整体形象 → 内置动画。
          导入后会自动启用；导入只校验清单、图集文件头与尺寸，图集实际解码失败时桌宠会回退。
          删除全部成功时会一并清理宠物包；渠道清理失败会保留文件并给出告警。
        </p>
        <div class="row">
          <button
            class="btn"
            :disabled="busy || petPackBusy"
            @click="importPetPack('folder')"
          >
            导入宠物包文件夹
          </button>
          <button
            class="btn btn-ghost"
            :disabled="busy || petPackBusy"
            @click="importPetPack('file')"
          >
            导入 pet.json
          </button>
          <button
            v-if="activePetPackId"
            class="btn btn-ghost"
            :disabled="busy || petPackBusy"
            @click="useBuiltinPetPack"
          >
            关闭 Codex 宠物包
          </button>
        </div>
        <p v-if="!petPackList.length" class="hint">
          还没有导入 Codex 宠物包。它的动画行包括待机、左右移动、挥手、跳跃、失败、等待、运行与审查；
          V2 还带 16 个朝向行，待机时鼠标在桌宠窗口内移动会短暂跟随。
        </p>
        <div v-else class="pet-pack-list">
          <div v-for="pack in petPackList" :key="pack.id" class="pet-pack-row">
            <div class="row">
              <strong>{{ pack.displayName }}</strong>
              <span class="badge badge-blue">V{{ pack.spriteVersionNumber }}</span>
              <span v-if="pack.id === activePetPackId" class="badge badge-green">已启用</span>
            </div>
            <span class="hint">{{ pack.description || '（无描述）' }}</span>
            <span class="hint">{{ formatAppearanceBytes(pack.bytes) }} · {{ pack.id }}{{ pack.author ? ' · ' + pack.author : '' }}</span>
            <div class="row">
              <button
                v-if="pack.id !== activePetPackId"
                class="btn btn-sm"
                :disabled="busy || petPackBusy"
                @click="selectPetPack(pack.id)"
              >
                启用
              </button>
              <button
                v-else
                class="btn btn-sm btn-ghost"
                :disabled="busy || petPackBusy"
                @click="useBuiltinPetPack"
              >
                关闭宠物包
              </button>
              <button
                class="btn btn-sm btn-danger"
                :disabled="busy || petPackBusy"
                @click="removePetPack(pack)"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      </div>
    </CollapsibleCard>

    <CollapsibleCard title="今日用量" default-collapsed>
      <p class="hint">
        角色今日的模型调用：聊天 / 记忆 / 信号（主动改写）/ 语音判定 四类计数 + 粗略 token 估算（字符数 ÷ 4，非账单口径；中文偏低）。
        超过 {{ usage?.alertThreshold ?? 100000 }} tokens/天会提醒一次；重启不清零。
        范围仅宿主角色页聊天、每日记忆、主动改写与语音判定；QQ/群渠道经网关的调用暂不计入。语音判定是纯规则，token 记 0。
      </p>
      <p v-if="usage" class="hint">
        合计：{{ usage.totalCalls }} 次 / ≈{{ usage.totalTokens }} tokens（告警阈值 {{ usage.alertThreshold }}）
      </p>
      <ul v-if="usage" class="usage-list">
        <li v-for="item in usageRows" :key="item.key" class="usage-item">
          <span class="hint">{{ item.label }}：{{ item.calls }} 次 / ≈{{ item.tokens }} tokens</span>
        </li>
      </ul>
      <div class="row">
        <button class="btn" :disabled="usageBusy" @click="refreshUsage">刷新用量</button>
      </div>
    </CollapsibleCard>

    <CollapsibleCard title="表情包" default-collapsed>
      <p class="hint">
        导入本地图片当她的 QQ 表情包（PNG / JPEG / GIF / WebP，单张 ≤10MB，最多 200 张；同一张图按 sha256 去重）。
        首次启动会自动内置 33 张许可允许的鲸鱼娘表情（YunYueSama/codex-deepseek-pet，逐帧拆分；署名与修改说明见
        「关于 / NOTICE」）；内置表情也可编辑或删除，单张删除后不会自动复活；删除全部数据会重置内置种子，
        下次启动补齐缺失的内置帧；库已满 200 张时会被跳过。只内置这 33 张许可允许帧，其它素材请自行导入并确认许可。
        删除只是归档到 <code>data/character/stickers-archive/</code>，可手动找回。
        文字主动消息送达后约五分之一会按当下情绪补一张表情包；应用内聊天回复也会按心情自动配 1 张（每轮最多 1 张、同图 10 分钟冷却，可在设置关闭）。
        这里也可以「发送测试」直接验证 QQ 发图链路。
      </p>
      <p class="hint">{{ stickerTargetHint }}</p>
      <div class="row">
        <button class="btn" :disabled="busy || stickersBusy" @click="pickStickers">导入表情包</button>
        <span class="hint">共 {{ stickerList.length }} / 200 张</span>
      </div>
      <p v-if="!stickerList.length" class="hint">
        还没有表情包：点「导入表情包」选择本地图片（可多选）。QQ 凭据在「连接自检」的外部渠道里配置。
      </p>
      <ul v-else class="sticker-list">
        <li v-for="st in stickerList" :key="st.id" class="sticker-item">
          <img
            v-if="stickerPreviews[st.id]"
            class="sticker-thumb"
            :src="stickerPreviews[st.id]"
            :alt="st.name"
          />
          <div v-else class="sticker-thumb sticker-thumb-empty">🐟</div>
          <div class="sticker-body">
            <div class="row">
              <input v-model="st.name" class="form-input sticker-name" maxlength="40" placeholder="名称" />
              <label class="check-row">
                <input v-model="st.enabled" type="checkbox" @change="saveSticker(st)" />
                <span>启用</span>
              </label>
            </div>
            <div class="row">
              <input v-model="st.emotion" class="form-input" maxlength="20" placeholder="情绪（如 happy / shy / angry）" />
              <input v-model="st.tagsText" class="form-input" maxlength="200" placeholder="标签（逗号分隔）" />
            </div>
            <div class="row">
              <button class="btn" :disabled="busy || stickersBusy" @click="saveSticker(st)">保存</button>
              <button class="btn" :disabled="busy || stickersBusy || !st.enabled" @click="sendSticker(st)">
                发送测试
              </button>
              <button class="btn btn-danger" :disabled="busy || stickersBusy" @click="removeSticker(st)">删除</button>
              <span class="hint">{{ st.format.toUpperCase() }} · {{ formatBytes(st.size) }} · 已用 {{ st.use }} 次</span>
            </div>
          </div>
        </li>
      </ul>
      <p v-if="stickersHint" class="hint">{{ stickersHint }}</p>
    </CollapsibleCard>

    <CollapsibleCard title="备份" default-collapsed>
      <p class="hint">
        导出成一个 zip：她的设置/状态/关系数值/解锁/桌宠状态、人格文件、workspace 记忆日记、表情包。
        <strong>不含</strong>密钥/token/截图/日志、桌宠自定义形象文件；Obsidian vault 里的笔记不打包，
        恢复时也不会覆盖（需要时手动回填）。
        导入前会自动把现有数据导出一份 <code>character-pre-import-*.zip</code>，失败会回滚。
      </p>
      <div class="row">
        <button class="btn" :disabled="busy || backupBusy" @click="exportBackup">导出备份</button>
        <button class="btn" :disabled="busy || backupBusy" @click="importBackup">导入备份</button>
        <span class="hint">{{ backupBusy ? '处理中…' : '默认保存到 data/backups/character-<时间>.zip' }}</span>
      </div>
      <p v-if="backupHint" class="hint">{{ backupHint }}</p>
    </CollapsibleCard>

    <CollapsibleCard title="今天的日记" default-collapsed>
      <p class="hint">{{ memoryText }}</p>
      <div class="row">
        <button class="btn" :disabled="busy || !status.enabled" @click="runMemory">现在写一篇</button>
      </div>
      <p class="hint">每天 23:00 自动写；先写 workspace，再写 Obsidian 的「大肥鱼/日记」。需要先在「隐私与安全」确认年龄。</p>
      <p class="hint">问起过去时，最近 5 天日记 + 约定/大事记会直接进对话上下文（不依赖 Obsidian 索引）。</p>
    </CollapsibleCard>

    <CollapsibleCard title="记忆与关系" default-collapsed>
      <p class="hint">
        查看/修正她的日记、约定与大事记。删除是移到「大肥鱼/归档」或本地 memory-archive，不会物理删除；
        日记保存只改本地记忆（她召回用），Obsidian 原始日记不动。
      </p>
      <div class="row">
        <button class="btn btn-outline" :disabled="busy" @click="refreshMemoriesGuarded">刷新列表</button>
        <span class="hint">关系：{{ relationshipSummary }}</span>
      </div>
      <div v-if="memoryEditor" class="memo-editor">
        <div class="row">
          <strong>{{ memoryEditor.kind === 'diary' ? memoryEditor.id + ' 的日记' : memoryEditor.id }}</strong>
          <button v-if="memoryEditor.kind === 'diary'" class="btn btn-primary" :disabled="busy || !memoryEditorDirty" @click="saveMemoryEntry">保存</button>
          <span v-if="memoryEditor.kind === 'diary' && memoryEditorDirty" class="hint">未保存</span>
          <button class="btn btn-ghost" :disabled="busy" @click="confirmDiscardEdit(() => { memoryEditor = null })">关闭</button>
        </div>
        <textarea v-if="memoryEditor.kind === 'diary'" v-model="memoryEditor.content" rows="8" class="form-textarea memo-text"></textarea>
        <pre v-else class="memo-text memo-readonly">{{ memoryEditor.content }}</pre>
        <p v-if="memoryEditor.kind === 'relation'" class="hint">关系笔记在 Obsidian 里编辑（这里只读）；删除会归档。</p>
      </div>
      <h4 class="memo-title">日记（最近 30 天）</h4>
      <ul class="memo-list">
        <li v-for="d in memoryDiaries" :key="d.date" class="memo-item">
          <button class="btn btn-sm btn-ghost" @click="openMemory('diary', d.date)">{{ d.date }}</button>
          <span class="hint">{{ d.excerpt }}</span>
          <button class="btn btn-sm btn-danger" :disabled="busy" @click="deleteMemoryEntry('diary', d.date)">删除</button>
        </li>
      </ul>
      <p v-if="!memoryDiaries.length" class="hint">还没有日记；可以点上面「现在写一篇」。</p>
      <h4 class="memo-title">约定 / 大事记</h4>
      <ul class="memo-list">
        <li v-for="r in memoryRelations" :key="r.id" class="memo-item">
          <button class="btn btn-sm btn-ghost" @click="openMemory('relation', r.id)">{{ r.id }}</button>
          <span class="hint">{{ r.excerpt }}</span>
          <button class="btn btn-sm btn-danger" :disabled="busy" @click="deleteMemoryEntry('relation', r.id)">删除</button>
        </li>
      </ul>
      <p v-if="!memoryRelations.length" class="hint">还没有约定/大事记；可先在「知识」导入，或让她在聊天里记下约定。</p>
    </CollapsibleCard>

    <CharacterSettings
      ref="settingsRef"
      :settings="settingsRaw"
      :enabled="status.enabled"
      :capabilities="capabilities.character"
      :usage="usage"
      @save="saveDetailSettings"
    />

    <CharacterHardware
      ref="hardwareRef"
      :settings="settingsRaw"
      :status="deviceBridgeStatus"
      :devices="deviceBridgeDevices"
      :enabled="status.enabled"
      :busy="hardwareBusy"
      @save="saveHardwareSettings"
      @refresh="refreshDeviceBridgeStatus"
      @approve="approveDevicePairing"
      @unpair="unpairDevice"
    />

    <CollapsibleCard title="数据" default-collapsed>
      <div class="row">
        <button class="btn" :disabled="busy" @click="resetValues">重置数值</button>
      </div>
      <p class="hint">只清角色数值；记忆与日记在 C07/C09 提供更细的删除与导出。</p>
    </CollapsibleCard>

    <!-- 统一二次确认：宿主其它页面用的都是自定义 ConfirmDialog，这里不再用原生 window.confirm -->
    <ConfirmDialog
      v-model:visible="confirmVisible"
      :icon="confirmDanger ? '⚠️' : '❓'"
      :title="confirmTitle"
      :confirm-text="confirmText"
      cancel-text="取消"
      :danger="confirmDanger"
      @confirm="runConfirmedAction"
      @cancel="cancelConfirmedAction"
    >
      <p class="modal-message">{{ confirmMessage }}</p>
    </ConfirmDialog>

    <!-- 归档预览：先解析、后导入；不写盘、不备份 -->
    <ConfirmDialog
      v-model:visible="archiveDialogVisible"
      icon="📦"
      title="导入大肥鱼归档"
      confirm-text="开始导入"
      cancel-text="取消"
      size="md"
      :confirm-disabled="!hasSelectedArchiveTargets"
      @confirm="confirmArchiveImport"
      @cancel="archiveDialogVisible = false"
    >
      <div v-if="archivePreview" class="archive-preview">
        <p class="hint">
          {{ archivePreview.preview.manifest.name }} · {{ archivePreview.preview.manifest.createdAt }} ·
          {{ formatBytes(archivePreview.preview.bytes) }}<br />
          来源：<code>{{ archivePreview.path }}</code>
        </p>
        <label
          class="archive-target"
          :class="{ disabled: archivePreview.preview.counts.persona === 0 }"
        >
          <input
            v-model="archiveTargets.persona"
            type="checkbox"
            :disabled="archivePreview.preview.counts.persona === 0"
          />
          人格 {{ archivePreview.preview.counts.persona }} 个文件 → workspace（覆盖现有，先备份）
        </label>
        <label
          class="archive-target"
          :class="{ disabled: !knowledgeHealth?.vaultExists || archivePreview.preview.counts.knowledge === 0 }"
        >
          <input
            v-model="archiveTargets.knowledge"
            type="checkbox"
            :disabled="!knowledgeHealth?.vaultExists || archivePreview.preview.counts.knowledge === 0"
          />
          知识 {{ archivePreview.preview.counts.knowledge }} 篇 → Obsidian 大肥鱼/
          <template v-if="!knowledgeHealth?.vaultExists">（未配置 vault，暂时不可选）</template>
        </label>
        <label
          class="archive-target"
          :class="{
            disabled:
              archivePreview.preview.counts.topics === 0 &&
              archivePreview.preview.counts.lineGroups === 0 &&
              archivePreview.preview.counts.lifeCards === 0 &&
              !archivePreview.preview.counts.overrides
          }"
        >
          <input
            v-model="archiveTargets.proactive"
            type="checkbox"
            :disabled="
              archivePreview.preview.counts.topics === 0 &&
              archivePreview.preview.counts.lineGroups === 0 &&
              archivePreview.preview.counts.lifeCards === 0 &&
              !archivePreview.preview.counts.overrides
            "
          />
          主动消息 {{ archivePreview.preview.counts.topics }} 张话题 /
          {{ archivePreview.preview.counts.lineGroups }} 组
          {{ archivePreview.preview.counts.lines }} 句 /
          {{ archivePreview.preview.counts.lifeCards }} 张生活卡
          <template v-if="archivePreview.preview.counts.overrides">（含停用清单）</template>
          → 用户语料
        </label>
        <label
          class="archive-target"
          :class="{
            disabled:
              archivePreview.preview.counts.relations === 0 &&
              archivePreview.preview.counts.diaries === 0
          }"
        >
          <input
            v-model="archiveTargets.memory"
            type="checkbox"
            :disabled="
              archivePreview.preview.counts.relations === 0 &&
              archivePreview.preview.counts.diaries === 0
            "
          />
          记忆 {{ archivePreview.preview.counts.relations }} 篇关系 /
          {{ archivePreview.preview.counts.diaries }} 篇日记 → Obsidian / workspace
        </label>
        <p
          v-for="warning in archivePreview.preview.warnings.slice(0, 5)"
          :key="warning"
          class="hint"
        >
          ⚠ {{ warning }}
        </p>
        <div class="row">
          <button class="btn btn-outline btn-sm" type="button" @click="selectAllArchiveTargets">全选</button>
          <button class="btn btn-ghost btn-sm" type="button" @click="selectKnowledgeOnly">只选知识</button>
        </div>
      </div>
    </ConfirmDialog>

    <!-- 内容编辑：表单 + 高级 JSON；保存后由 contentLibrary upsert，宿主负责缓存失效 -->
    <ConfirmDialog
      v-model:visible="contentEditorVisible"
      icon="✏️"
      :title="contentEditorTitle"
      confirm-text="保存"
      cancel-text="取消"
      size="lg"
      @confirm="saveContentEditor"
      @cancel="contentEditorVisible = false"
    >
      <div v-if="contentEditor" class="content-editor">
        <template v-if="contentEditor.kind === 'topics'">
          <label class="form-group">
            <span class="form-label">ID</span>
            <input v-model="contentEditor.draft.id" class="form-input" :disabled="contentEditor.mode !== 'new'" />
          </label>
          <label class="form-group">
            <span class="form-label">标题</span>
            <input v-model="contentEditor.draft.title" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">什么时候用</span>
            <input v-model="contentEditor.draft.when" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">她的态度</span>
            <input v-model="contentEditor.draft.stance" class="form-input" />
          </label>
          <label class="form-group full">
            <span class="form-label">细节（每行一条）</span>
            <textarea v-model="contentEditor.draft.detailsText" class="form-textarea" rows="3"></textarea>
          </label>
          <label class="form-group full">
            <span class="form-label">开场钩子（每行一条）</span>
            <textarea v-model="contentEditor.draft.hooksText" class="form-textarea" rows="3"></textarea>
          </label>
          <label class="form-group full">
            <span class="form-label">示例一句</span>
            <textarea v-model="contentEditor.draft.sample" class="form-textarea" rows="2"></textarea>
          </label>
          <label class="content-check full">
            <input v-model="contentEditor.draft.requiresChatMention" type="checkbox" />
            需要聊天里提到才触发
          </label>
          <label class="form-group">
            <span class="form-label">时段（逗号分隔：morning/noon/afternoon/evening/night）</span>
            <input v-model="contentEditor.draft.slotsText" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">季节（逗号分隔：spring/summer/autumn/winter，空=全年）</span>
            <input v-model="contentEditor.draft.seasonsText" class="form-input" />
          </label>
        </template>
        <template v-else-if="contentEditor.kind === 'lifeCards'">
          <label class="form-group">
            <span class="form-label">ID</span>
            <input v-model="contentEditor.draft.id" class="form-input" :disabled="contentEditor.mode !== 'new'" />
          </label>
          <label class="form-group">
            <span class="form-label">今天做了什么</span>
            <input v-model="contentEditor.draft.activity" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">心情</span>
            <input v-model="contentEditor.draft.mood" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">小目标</span>
            <input v-model="contentEditor.draft.goal" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">钩子</span>
            <input v-model="contentEditor.draft.hook" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">时段（逗号分隔）</span>
            <input v-model="contentEditor.draft.slotsText" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">最低阶段（0-4）</span>
            <input v-model.number="contentEditor.draft.minStage" type="number" min="0" max="4" class="form-input" />
          </label>
          <label class="form-group">
            <span class="form-label">权重（1-10）</span>
            <input v-model.number="contentEditor.draft.weight" type="number" min="1" max="10" class="form-input" />
          </label>
        </template>
        <template v-else>
          <label class="form-group full">
            <span class="form-label">组名（小写短横线，如 greeting）</span>
            <input v-model="contentEditor.draft.group" class="form-input" />
          </label>
          <label class="form-group full">
            <span class="form-label">台词</span>
            <textarea v-model="contentEditor.draft.text" class="form-textarea" rows="3"></textarea>
          </label>
        </template>
        <details class="content-json full">
          <summary class="form-hint">高级 JSON（可复制/粘贴；粘贴后点「应用到表单」）</summary>
          <textarea v-model="contentEditorJson" class="form-textarea" rows="8"></textarea>
          <div class="row">
            <button class="btn btn-outline btn-sm" type="button" @click="applyContentEditorJson">
              应用到表单
            </button>
            <button class="btn btn-ghost btn-sm" type="button" @click="syncContentEditorJson">
              从表单刷新 JSON
            </button>
          </div>
          <p v-if="contentEditorError" class="form-error-text">{{ contentEditorError }}</p>
        </details>
      </div>
    </ConfirmDialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import ConfirmDialog from '@/views/components/ConfirmDialog.vue'
import CollapsibleCard from '@/views/components/CollapsibleCard.vue'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'
import CharacterSettings from './CharacterSettings.vue'
import CharacterHardware from './CharacterHardware.vue'
import { PET_PORTRAIT_URL } from './pet/assets'
import { deriveCapabilities } from './capabilities'
import type { BootstrapReport } from '../../electron/main/character/bootstrap'
import type { CharacterChatStreamEvent } from '../../electron/main/character/chat'
import type {
  CharacterSettings as CharacterSettingsShape,
  CharacterSettingsPatch,
  CharacterVoiceTargetStatus
} from '../../electron/main/character/types'
import type {
  AppearancePackView,
  AppearanceSlot,
  AppearanceState
} from '../../electron/main/character/petAppearance'
import type { PetPackView } from '../../electron/main/character/petPack'
import type { UsageSummary } from '../../electron/main/character/usage'
import type { ContentOverview } from '../../electron/main/character/contentStore'
import type {
  DeviceBridgeDeviceView,
  DeviceBridgeStatus
} from '../../electron/main/device/bridgeConfig'

interface ChatBubble {
  role: 'user' | 'assistant'
  text: string
  streaming?: boolean
  /** 聊天回复自动配的表情包（dataUrl；每轮最多 1 张） */
  sticker?: string
}

const status = ref({
  enabled: false,
  ready: false,
  storeReady: false,
  agentReady: false,
  gatewayReady: false,
  obsidianReady: false,
  qqReady: false,
  ttsReady: false,
  sttReady: false,
  memorySearchReady: false,
  chatGen: 0
})
const state = ref({
  stage: 0,
  familiarity: 0,
  intimacy: 0,
  mood: '',
  addressForm: '你'
})
// 能力位输入：语音 Key / 已转正克隆 / 已配置渠道都是别的页面能改的配置事实，
// 进页时重取一次；任何一步读失败按「未配置」降级（fail-closed），绝不沿用旧值假装就绪。
const voiceFacts = ref<{ hasTtsKey: boolean; hasCloneKey: boolean; sttReady: boolean }>({
  hasTtsKey: false,
  hasCloneKey: false,
  sttReady: false
})
const voiceTarget = ref<CharacterVoiceTargetStatus>({
  ready: false,
  source: null,
  reason: null
})
const voiceTargetHint = computed(() => {
  if (voiceTarget.value.ready) {
    return voiceTarget.value.source === 'runtime'
      ? '语音条已就绪（TTS Key + QQ 渠道 + 从最近 QQ 私聊发现的 openid）。'
      : '语音条已就绪（TTS Key + QQ 渠道 + 已配置的 QQ openid）。'
  }
  if (voiceTarget.value.reason === 'missing-openid') {
    return 'TTS 与 QQ 渠道已配置，但还没有发现 QQ 私聊 openid：请先在 QQ 里给大肥鱼发一句话，再回来点「重新检查」。'
  }
  if (voiceTarget.value.reason === 'missing-app-creds') {
    return 'QQ App 凭据不完整：请先在渠道页配置 QQ 机器人的 AppID / AppSecret。'
  }
  if (voiceTarget.value.reason === 'not-wired') return '语音服务未接线。'
  return '语音条暂不可用，请确认 TTS Key 与 QQ 渠道配置。'
})
type ConversationTts = 'off' | 'tagged' | 'inbound' | 'always'
const conversationVoice = ref<{
  tts: ConversationTts
  effective: string | null
  reason: string
}>({
  tts: 'off',
  effective: null,
  reason: ''
})
const conversationVoiceSettingLabel = computed(() => {
  const labels: Record<ConversationTts, string> = {
    off: '关闭',
    tagged: '仅在回复里带语音标记时',
    inbound: '只在你发语音时回语音',
    always: '每条回复都发语音'
  }
  return labels[conversationVoice.value.tts]
})
const conversationVoiceChannelLabel = computed(() => {
  const labels: Record<string, string> = {
    bridge: '火山本地桥接（Agent Plan Key）',
    'tts-local-cli': '火山本地桥接（Agent Plan Key）',
    volcengine: '火山标准接口（语音控制台 Key）',
    'local-external': '本地 TTS 实例'
  }
  return conversationVoice.value.effective
    ? labels[conversationVoice.value.effective] ?? conversationVoice.value.effective
    : '—'
})
const conversationVoiceReady = computed(
  () => conversationVoice.value.tts !== 'off' && Boolean(conversationVoice.value.effective)
)
const activatedCloneCount = ref(0)
const configuredChannelKeys = ref<string[]>([])
const capabilities = computed(() =>
  deriveCapabilities({
    character: {
      voice: voiceFacts.value,
      activatedCloneCount: activatedCloneCount.value,
      configuredChannelKeys: configuredChannelKeys.value
    }
    // 营销能力位归营销页（同一纯函数推导）；角色页不读模型配置，不传即按未配置产出 false
  })
)
/** 语音条入口的可见性只认能力位，不读宿主 status（status.ttsReady 只看语音模块是否初始化） */
const voiceSendReady = computed(
  () => capabilities.value.character.ttsReady && capabilities.value.character.qqVoiceReady
)
const addressDraft = ref('')
const modeDraft = ref<'companion' | 'sister' | 'lover'>('companion')
const tabooDraft = ref('')
const settingsRaw = ref<CharacterSettingsShape | null>(null)
const settingsRef = ref<InstanceType<typeof CharacterSettings> | null>(null)
const hardwareRef = ref<InstanceType<typeof CharacterHardware> | null>(null)
const deviceBridgeStatus = ref<DeviceBridgeStatus | null>(null)
const deviceBridgeDevices = ref<DeviceBridgeDeviceView[]>([])
const hardwareBusy = ref(false)
const personaFileInput = ref<HTMLInputElement | null>(null)
const personaHint = ref('')
const topicsFileInput = ref<HTMLInputElement | null>(null)
const linesFileInput = ref<HTMLInputElement | null>(null)
const contentOverview = ref<ContentOverview | null>(null)
const contentBusy = ref(false)
const contentHint = ref('')
type ContentTab = 'topics' | 'lines' | 'lifeCards'
interface ContentTopicItem {
  id: string
  title: string
  when?: string
  stance?: string
  details?: string[]
  hooks?: string[]
  sample?: string
  slots?: string[]
  seasons?: string[]
  requiresChatMention?: boolean
  source: 'builtin' | 'user'
  disabled?: boolean
}
interface ContentLineItem {
  key: string
  group: string
  text: string
  source: 'builtin' | 'user'
  disabled: boolean
}
interface ContentLifeItem {
  id: string
  activity: string
  mood?: string
  goal?: string
  hook?: string
  slots?: string[]
  minStage?: number
  weight?: number
  source: 'builtin' | 'user'
  disabled?: boolean
}
const CONTENT_TABS: Array<{ kind: ContentTab; label: string }> = [
  { kind: 'topics', label: '话题' },
  { kind: 'lines', label: '台词' },
  { kind: 'lifeCards', label: '生活卡' }
]
const contentTab = ref<ContentTab>('topics')
const contentTopicItems = ref<ContentTopicItem[]>([])
const contentLineItems = ref<ContentLineItem[]>([])
const contentLifeItems = ref<ContentLifeItem[]>([])
const contentOverrides = ref<{
  kinds?: {
    lines?: { disabledGroups?: string[]; disabledLines?: Array<{ group: string; line: string }> }
  }
} | null>(null)
const contentLibraryError = ref('')
const contentTabLabel = computed(
  () => CONTENT_TABS.find((tab) => tab.kind === contentTab.value)?.label ?? '内容'
)
const contentLineGroups = computed(() => {
  const map = new Map<
    string,
    {
      name: string
      lines: ContentLineItem[]
      builtinLines: ContentLineItem[]
      userLines: ContentLineItem[]
      disabled: boolean
    }
  >()
  for (const item of contentLineItems.value) {
    const group =
      map.get(item.group) ??
      { name: item.group, lines: [], builtinLines: [], userLines: [], disabled: false }
    group.lines.push(item)
    if (item.source === 'builtin') group.builtinLines.push(item)
    else group.userLines.push(item)
    map.set(item.group, group)
  }
  for (const group of map.values()) {
    group.disabled = Boolean(
      contentOverrides.value?.kinds?.lines?.disabledGroups?.includes(group.name)
    )
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
})

interface ContentEditorState {
  kind: ContentTab
  mode: 'new' | 'edit' | 'copy'
  draft: Record<string, string | number | boolean>
  /** 台词编辑时记录原 key，保存时先删旧句再追加新句（台词没有稳定 id） */
  original?: { key: string; group: string; text: string }
}
const contentEditorVisible = ref(false)
const contentEditor = ref<ContentEditorState | null>(null)
const contentEditorJson = ref('')
const contentEditorError = ref('')
const contentEditorTitle = computed(() => {
  const editor = contentEditor.value
  if (!editor) return '编辑内容'
  const action = editor.mode === 'new' ? '新增' : editor.mode === 'copy' ? '编辑副本' : '编辑'
  const label =
    editor.kind === 'topics' ? '话题' : editor.kind === 'lifeCards' ? '生活卡' : '台词'
  return `${action}${label}`
})
const hasUserContent = computed(
  () => (contentOverview.value?.userTopicCount ?? 0) > 0 || (contentOverview.value?.userLineCount ?? 0) > 0
)
const knowledgeFileInput = ref<HTMLInputElement | null>(null)
const knowledgeCategory = ref<'世界书' | '角色卡' | '关系/约定'>('世界书')
const knowledgeHint = ref('')
interface KnowledgeHealthView {
  vaultPath: string
  vaultExists: boolean
  obsidianEnabled: boolean
  index: {
    indexing?: boolean
    noteCount?: number
    chunkCount?: number
    lastIndexedAt?: number | string | null
    lastError?: string | null
    vaultPath?: string | null
  } | null
  characterNotes: number
  searchable: boolean
  reasons: string[]
  warnings: string[]
}
const knowledgeHealth = ref<KnowledgeHealthView | null>(null)
const KNOWLEDGE_REASON_TEXT: Record<string, string> = {
  'no-vault': '未配置 Obsidian vault',
  'vault-missing': 'vault 目录不存在',
  'mcp-disabled': '「知识库」页的 Obsidian MCP 未启用',
  'no-notes': '大肥鱼/ 下还没有笔记（先导入知识）',
  'index-empty': '还没建索引',
  'index-other-vault': '索引属于另一个 vault（切换后需重建）',
  'embedding-not-configured': '向量模型未配置/未安装（语义检索不可用）',
  'indexing': '正在索引',
  'index-error': '上次索引失败'
}
const knowledgeIndexText = computed(() => {
  const index = knowledgeHealth.value?.index
  if (!index) return '—'
  if (index.indexing) return '… 索引中'
  const count = Number(index.chunkCount ?? 0)
  if (count <= 0) return '× 未建'
  return `✓ ${count} 块`
})
const KNOWLEDGE_WARNING_TEXT: Record<string, string> = {
  'indexing': '正在索引',
  'index-error': '上次索引失败（可能是取消/旧索引仍可用）'
}
const knowledgeWarningText = computed(() => {
  const list = knowledgeHealth.value?.warnings ?? []
  return list.map((w) => KNOWLEDGE_WARNING_TEXT[w] ?? w).join('；')
})
const knowledgeReasonText = computed(() => {
  const reasons = knowledgeHealth.value?.reasons ?? []
  const labels = reasons.map((r) => KNOWLEDGE_REASON_TEXT[r] ?? r)
  return labels.length ? labels.join('；') : '未知原因'
})
const bootstrapReport = ref<BootstrapReport | null>(null)
// 4.3：外部渠道聊天绑定（渠道消息 → 大肥鱼 agent）
interface ChatChannelView {
  id: string
  label: string
  accounts: string[]
  boundTo: 'feiyu' | 'other' | null
  blockedReason: 'multi-account' | 'other-agent' | null
  blockedBy?: string
}
const chatChannels = ref<ChatChannelView[]>([])
const chatChannelSelection = ref<string[]>([])
const chatChannelsBusy = ref(false)
const chatChannelsLoaded = ref(false)
const chatChannelsLoading = ref(false)
const chatChannelsHint = ref('')
const chatChannelsError = ref('')
const petVisible = computed(() =>
  Boolean(status.value.enabled && settingsRaw.value?.pet.visible)
)
const lifeDoc = ref('')
const proactiveEnabled = ref(false)
const memoryStatus = ref({ done: false, attempts: 0, lastError: '' })
const ageConfirmed = ref(false)
const MEMORY_REASON_TEXT: Record<string, string> = {
  'age-unconfirmed': '还没确认年龄（在「隐私与安全」勾选后才会写）',
  'auto-off': '自动记忆已关闭',
  'not-window': '还没到 23:00 窗口',
  'attempts': '今天尝试次数用完了',
  'cooldown': '刚失败过，5 分钟后再试',
  'done': '今天已经写好了',
  'in-flight': '正在写，别催',
  'disabled': '大肥鱼未启用'
}
const VOICE_REASON_TEXT: Record<string, string> = {
  'disabled': '语音条未开启（设置里打开语音）',
  'age-unconfirmed': '还没确认年龄（先到「隐私与安全」勾选）',
  'request-not-allowed': '语音条被设置禁用了',
  'not-unlocked': '还不熟，先多聊几句',
  'quiet': '现在是免打扰时间',
  'daily-cap': '今天的语音条额度用完了',
  'too-long': '这句话太长了，先缩到 120 字内',
  'not-wired': '语音服务未接线（缺 TTS/QQ 配置）'
}

const memoryText = computed(() => {
  if (memoryStatus.value.done) return '今天已经写好了。'
  if (memoryStatus.value.lastError) {
    return `上次失败（第 ${memoryStatus.value.attempts} 次）：${memoryStatus.value.lastError}`
  }
  return '今天还没写。23:00 后会自动写，也可以手动写。'
})
const messages = ref<ChatBubble[]>([])
const draft = ref('')
const runId = ref('')
const activeGen = ref(0)
const streaming = computed(() => Boolean(runId.value))
let cancelPending = false
const busy = ref(false)
const error = ref('')
const toast = ref('')
let toastTimer: ReturnType<typeof setTimeout> | null = null
let slowTimer: ReturnType<typeof setTimeout> | null = null
const slowHintShown = ref(false)
const router = useRouter()

function clearSlowTimer(): void {
  if (slowTimer) {
    clearTimeout(slowTimer)
    slowTimer = null
  }
}

/** 轻提示：保存/启用/导出等操作给明确反馈（3 秒自动消失） */
function showToast(message: string): void {
  toast.value = message
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toast.value = ''
    toastTimer = null
  }, 3000)
}

/**
 * 统一二次确认：宿主其它页面（插件管理 / 模型配置等）都用自定义 ConfirmDialog，
 * 这里不再用原生 window.confirm，避免样式、层级与交互不一致。
 */
const confirmVisible = ref(false)
const confirmTitle = ref('')
const confirmMessage = ref('')
const confirmText = ref('确定')
const confirmDanger = ref(true)
let confirmAction: (() => void | Promise<void>) | null = null

function askConfirm(
  options: { title: string; message: string; confirmText?: string; danger?: boolean },
  action: () => void | Promise<void>
): void {
  confirmTitle.value = options.title
  confirmMessage.value = options.message
  confirmText.value = options.confirmText ?? '确定'
  confirmDanger.value = options.danger ?? true
  confirmAction = action
  confirmVisible.value = true
}

function runConfirmedAction(): void {
  const action = confirmAction
  confirmVisible.value = false
  confirmAction = null
  if (action) void action()
}

function cancelConfirmedAction(): void {
  confirmVisible.value = false
  confirmAction = null
}

/** 自检失败项 → 对应配置页（QQ/飞书/微信都在渠道接入里） */
const FLAG_FIX: Record<string, { label: string; to: string }> = {
  agentReady: { label: '模型', to: '/config' },
  gatewayReady: { label: '网关', to: '/dashboard' },
  obsidianReady: { label: 'Obsidian', to: '/obsidian' },
  qqReady: { label: '渠道', to: '/channelsPage' },
  ttsReady: { label: '语音', to: '/voice' },
  sttReady: { label: '语音识别', to: '/voice' },
  memorySearchReady: { label: '记忆检索', to: '/obsidian' }
}
const failedFlags = computed(() => {
  // 用实时 status（而不是上次初始化报告）：配置改完这里立刻反映；
  // 唯一例外是 TTS：status.ttsReady 只看语音模块是否初始化，真实可用性以能力位为准（Key 删掉就 false）
  const flags = {
    ...(status.value as unknown as Record<string, unknown>),
    ttsReady: capabilities.value.character.ttsReady,
    sttReady: capabilities.value.character.sttReady
  }
  return Object.entries(FLAG_FIX)
    .filter(([key]) => flags[key] === false)
    .map(([key, meta]) => ({ key, ...meta }))
})

function go(path: string): void {
  void router.push(path)
}

const STAGE_LABELS = ['初识', '眼熟', '熟客', '自己人', '搭子以上']
const stageLabel = computed(() => STAGE_LABELS[state.value.stage] ?? '初识')
const flag = (v: boolean): string => (v ? '✓ 就绪' : '× 未就绪')

let offEvent: (() => void) | null = null
let offStream: (() => void) | null = null
let deviceBridgeTimer: ReturnType<typeof setInterval> | null = null

onMounted(async () => {
  offEvent = window.api.character.onEvent((event) => {
    // 主动消息外发失败时会降级成 bubble；主窗口也提示，避免用户错过。
    if (event.type === 'bubble') showToast(event.payload.text)
    // 互动事件只负责桌宠动作；数值/设置刷新由管理器先发的 state 事件承担。
    if (event.type === 'interact') return
    void refresh()
    if (event.type === 'reset') {
      // 删除全部/重置会改用户形象与宠物包目录；角色页不能继续展示旧列表或「已启用」。
      void refreshPetAppearance()
      void refreshAppearancePack()
      void refreshPetPacks()
    }
  })
  offStream = window.api.character.chat.onStream(onStreamEvent)
  await refresh()
  deviceBridgeTimer = setInterval(() => {
    void refreshDeviceBridgeStatus()
  }, 3000)
  void refreshCapabilities()
  void refreshKnowledgeHealth()
  void refreshMemories()
  void refreshPetAppearance()
  void refreshAppearancePack()
  void refreshPetPacks()
  void refreshUsage()
  void refreshStickers()
  void refreshChatChannels()
  void refreshContent()
})

onBeforeUnmount(() => {
  offEvent?.()
  offEvent = null
  offStream?.()
  offStream = null
  if (deviceBridgeTimer) {
    clearInterval(deviceBridgeTimer)
    deviceBridgeTimer = null
  }
})

/**
 * 读取能力位所需的配置事实（语音 Key / 克隆声线 / 渠道状态）。
 *
 * 为什么每次都重取而不是复用 status：这三个事实分散在语音与渠道模块，
 * 用户去「语音」页删掉 Key 再回来时必须立刻变成 false，入口才会消失。
 * 单个来源读失败只降级该来源（按未配置），不能整页报错——语音模块没接线时角色页仍要可用。
 */
async function refreshCapabilities(): Promise<void> {
  let hasTtsKey = false
  let hasCloneKey = false
  let sttReady = false
  let conversationTts: ConversationTts = 'off'
  try {
    const voiceSettings = await window.api.fish.voice.settings.get()
    hasTtsKey = voiceSettings?.hasTtsKey === true
    hasCloneKey = voiceSettings?.hasCloneKey === true
    sttReady = voiceSettings?.sttReady === true
    if (
      voiceSettings?.conversationTts === 'tagged' ||
      voiceSettings?.conversationTts === 'inbound' ||
      voiceSettings?.conversationTts === 'always'
    ) {
      conversationTts = voiceSettings.conversationTts
    }
  } catch {
    // 语音模块未初始化（IPC 未注册）→ 按未配置
  }
  let targetStatus: CharacterVoiceTargetStatus = { ready: false, source: null, reason: null }
  try {
    targetStatus = await window.api.character.voice.targetStatus()
  } catch {
    // 目标状态读不到 → 视为未就绪（入口禁用 + 提示重新检查），不阻断其它配置读取
  }
  let conversationStatus: { effective: string | null; reason: string } = {
    effective: null,
    reason: ''
  }
  try {
    const status = await window.api.fish.voice.openclaw.status()
    conversationStatus = {
      effective: status?.effective ?? null,
      reason: status?.reason ?? ''
    }
  } catch {
    // 对话内语音状态读不到 → 显示未就绪，不阻断角色页其它内容
  }
  let activatedCount = 0
  try {
    const records = await window.api.fish.voice.clone.list()
    activatedCount = Array.isArray(records)
      ? records.filter((record) => record?.activated === true).length
      : 0
  } catch {
    // 同上：拿不到克隆列表就当没有可用克隆声线
  }
  let channelKeys: string[] = []
  try {
    const statuses = await window.api.channels.getStatuses()
    channelKeys = Array.isArray(statuses)
      ? statuses.filter((status) => status?.configured === true).map((status) => status.key)
      : []
  } catch {
    // 渠道模块未接线 → 按未配置
  }
  voiceFacts.value = { hasTtsKey, hasCloneKey, sttReady }
  voiceTarget.value = targetStatus
  conversationVoice.value = { tts: conversationTts, ...conversationStatus }
  activatedCloneCount.value = activatedCount
  configuredChannelKeys.value = channelKeys
}

async function refresh(): Promise<void> {
  try {
    status.value = await window.api.character.status()
    activeGen.value = status.value.chatGen ?? 0
    state.value = await window.api.character.state()
    const settings = await window.api.character.settings.get()
    settingsRaw.value = settings
    addressDraft.value = settings.relationship?.address || '你'
    modeDraft.value = settings.relationship?.mode || 'companion'
    tabooDraft.value = (settings.relationship?.taboo ?? []).join('，')
    proactiveEnabled.value = Boolean(settings.proactive?.enabled)
    ageConfirmed.value = Boolean(settings.safety?.ageConfirmed)
    const life = await window.api.character.life.get()
    lifeDoc.value = life.doc ?? ''
    const memory = await window.api.character.memory.status()
    memoryStatus.value = {
      done: Boolean(memory.done),
      attempts: memory.attempts ?? 0,
      lastError: memory.lastError ?? ''
    }
    bootstrapReport.value = await window.api.character.bootstrap.status()
    await refreshDeviceBridgeStatus()
  } catch (e) {
    error.value = (e as Error)?.message || '读取角色状态失败'
  }
}

async function refreshDeviceBridgeStatus(): Promise<void> {
  try {
    const [nextStatus, nextDevices] = await Promise.all([
      window.api.character.device.status(),
      window.api.character.device.list()
    ])
    deviceBridgeStatus.value = nextStatus
    deviceBridgeDevices.value = nextDevices
  } catch {
    deviceBridgeStatus.value = null
    deviceBridgeDevices.value = []
  }
}

async function approveDevicePairing(
  deviceId: string,
  options?: { codeConfirmed?: boolean }
): Promise<void> {
  hardwareBusy.value = true
  await run(async () => {
    // WP-C：UI 只在用户核对 6 位码一致后以 codeConfirmed:true 调用；缺省按未确认处理
    const result = await window.api.character.device.approve(deviceId, {
      codeConfirmed: options?.codeConfirmed === true
    })
    await refreshDeviceBridgeStatus()
    showToast(result.approved ? '已批准设备配对' : '批准失败：设备不在线、配对码已过期或发送失败，已刷新状态')
  })
  hardwareBusy.value = false
}

function unpairDevice(deviceId: string): void {
  askConfirm(
    {
      title: '解除设备配对',
      message: `解除 ${deviceId} 的配对？该设备会立即断开，之后需要重新批准。`,
      confirmText: '解除配对'
    },
    async () => {
      hardwareBusy.value = true
      await run(async () => {
        const result = await window.api.character.device.unpair(deviceId)
        await refreshDeviceBridgeStatus()
        showToast(result.unpaired ? '已解除配对' : '解除失败：设备不存在或配对保存失败，已刷新状态')
      })
      hardwareBusy.value = false
    }
  )
}

async function toggleEnabled(): Promise<void> {
  if (!status.value.enabled) {
    await applyEnabled(true)
    return
  }
  askConfirm(
    {
      title: '停用大肥鱼',
      message: '停用后主动消息、日记都会停止，关系与日记数据会保留。确定停用？',
      confirmText: '停用'
    },
    () => applyEnabled(false)
  )
}

async function togglePetVisibility(): Promise<void> {
  if (!status.value.enabled) return
  await run(async () => {
    const next = !petVisible.value
    settingsRaw.value = await window.api.character.settings.set({ pet: { visible: next } })
    await refresh()
    showToast(next ? '桌宠已显示' : '桌宠已收起')
  })
}

async function applyEnabled(next: boolean): Promise<void> {
  await run(async () => {
    await window.api.character.settings.set({ enabled: next } as never)
    await refresh()
    // 先成功停用、再断开外部渠道：set 失败时不会出现「绑定已断但仍启用」的反序状态。
    // 断开失败要可见（不能静默让外部渠道继续回复），失败后仍可在卡片里重试。
    if (!next) {
      try {
        await window.api.character.chatChannels.clear()
        chatChannelsHint.value = '已断开外部聊天渠道。'
        void refreshChatChannels()
        showToast('已停用（数据保留），外部聊天渠道已断开')
      } catch (e) {
        const message = (e as Error)?.message || '断开外部聊天渠道失败'
        chatChannelsError.value = message
        showToast(message)
      }
    } else {
      void refreshChatChannels()
      showToast('已启用她；建议再点「一键初始化」')
    }
  })
}

/** 读取已配置渠道 + 当前绑定归属（渠道级；群聊白名单仍由渠道自身控制） */
async function refreshChatChannels(): Promise<void> {
  chatChannelsLoading.value = true
  try {
    const list = await window.api.character.chatChannels.list()
    chatChannels.value = list
    chatChannelsError.value = ''
    chatChannelsLoaded.value = true
    chatChannelSelection.value = list
      .filter((c) => c.boundTo === 'feiyu' && !c.blockedReason)
      .map((c) => c.id)
  } catch (e) {
    chatChannels.value = []
    chatChannelsLoaded.value = false
    chatChannelsError.value = (e as Error)?.message || '读取聊天渠道失败'
  } finally {
    chatChannelsLoading.value = false
  }
}

async function saveChatChannels(): Promise<void> {
  if (chatChannelsBusy.value) return
  chatChannelsBusy.value = true
  chatChannelsHint.value = ''
  chatChannelsError.value = ''
  try {
    // ref 数组的 .value 是 Vue 的 reactive Proxy，structuredClone 无法克隆（Electron 会抛
    // DataCloneError: An object could not be cloned），跨 IPC 前必须解包成普通数组。
    const result = await window.api.character.chatChannels.set([...chatChannelSelection.value])
    chatChannels.value = result.channels
    chatChannelSelection.value = result.channels
      .filter((c) => c.boundTo === 'feiyu' && !c.blockedReason)
      .map((c) => c.id)
    chatChannelsHint.value = `已保存（新增 ${result.added.length}、移除 ${result.removed.length}）。重启 OpenClaw 网关后生效。`
    showToast('聊天渠道已保存')
  } catch (e) {
    const message = (e as Error)?.message || '保存聊天渠道失败'
    // 回读真实状态（后端可能已回滚），但保留错误信息（refresh 成功会清空，所以回读后再写回）
    await refreshChatChannels()
    chatChannelsError.value = message
  } finally {
    chatChannelsBusy.value = false
  }
}

async function clearChatChannelsNow(): Promise<void> {
  if (chatChannelsBusy.value) return
  chatChannelsBusy.value = true
  chatChannelsError.value = ''
  try {
    const result = await window.api.character.chatChannels.clear()
    chatChannelsHint.value = `已断开 ${result.removed.length} 个外部渠道。`
    await refreshChatChannels()
    showToast('已断开外部聊天渠道')
  } catch (e) {
    chatChannelsError.value = (e as Error)?.message || '断开聊天渠道失败'
  } finally {
    chatChannelsBusy.value = false
  }
}

/** 详细设置保存：由 CharacterSettings 组件 emit patch；成功后就地刷新并反馈 */
async function saveDetailSettings(patch: CharacterSettingsPatch): Promise<void> {
  settingsRef.value?.setSaving(true)
  await run(async () => {
    await window.api.character.settings.set(patch)
    await refresh()
    settingsRef.value?.markSaved()
    showToast('设置已保存')
  })
  settingsRef.value?.setSaving(false)
}

async function saveHardwareSettings(patch: CharacterSettingsPatch): Promise<void> {
  hardwareBusy.value = true
  await run(async () => {
    await window.api.character.settings.set(patch)
    await refresh()
    hardwareRef.value?.markSaved()
    showToast('硬件设备设置已保存')
  })
  hardwareBusy.value = false
}

async function sendVoice(): Promise<void> {
  await run(async () => {
    const result = await window.api.character.voice.send('本鱼在呢。')
    if (!result.delivered) {
      error.value = result.error
        ? `语音条没发出去：${result.error}`
        : `这次没发语音：${VOICE_REASON_TEXT[result.reason ?? ''] ?? result.reason ?? '未知原因'}`
      return
    }
    await refresh()
    showToast('语音条已发出')
  })
}

async function toggleProactive(): Promise<void> {
  await run(async () => {
    const next = !proactiveEnabled.value
    await window.api.character.settings.set({ proactive: { enabled: next } } as never)
    proactiveEnabled.value = next
    await refresh()
    showToast(next ? '主动消息已开启' : '主动消息已关闭')
  })
}

async function quietDays(): Promise<void> {
  await run(async () => {
    const until = Date.now() + 3 * 86_400_000
    await window.api.character.settings.set({ proactive: { silentUntil: until } } as never)
    await refresh()
    showToast('已安静三天（可点「取消安静」恢复）')
  })
}

async function runMemory(): Promise<void> {
  await run(async () => {
    const result = await window.api.character.memory.runNow()
    await refresh()
    if (result.errors?.length) error.value = result.errors.join('；')
    else if (!result.ran) error.value = `这次没写：${MEMORY_REASON_TEXT[result.reason] ?? result.reason}`
    // 成功提示由 manager 的 bubble 事件统一弹出（「日记写好了（日期）」），这里不再重复 toast
  })
}

type PetAppearanceView =
  | { kind: 'builtin' }
  | { kind: 'image'; dataUrl: string; meta?: { file: string; mime: string; bytes: number } }
const petAppearance = ref<PetAppearanceView | null>(null)
const petAppearanceInput = ref<HTMLInputElement | null>(null)

async function refreshPetAppearance(): Promise<void> {
  try {
    petAppearance.value = await window.api.character.pet.appearance.get()
  } catch {
    petAppearance.value = null
  }
}

function pickPetAppearance(): void {
  petAppearanceInput.value?.click()
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () =>
      resolve(String(reader.result ?? '').replace(/^data:[^;]+;base64,/, ''))
    reader.onerror = () => reject(new Error('读取图片失败'))
    reader.readAsDataURL(file)
  })
}

async function onPetAppearancePicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (file.size > 8 * 1024 * 1024) {
    error.value = '图片过大（最多 8MB）'
    return
  }
  // 某些 Windows 环境 file.type 为空：交给宿主魔数校验（宿主只认真正的栅格图）
  if (file.type && !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    error.value = '只支持 PNG / JPEG / WebP / GIF（不支持 SVG）'
    return
  }
  await run(async () => {
    const dataBase64 = await fileToBase64(file)
    petAppearance.value = await window.api.character.pet.appearance.import(file.name, dataBase64)
    await refreshAppearancePack()
    showToast('整体形象已更新（形象包不受影响）')
  })
}

function clearPetAppearance(): void {
  askConfirm(
    {
      title: '清空整体形象',
      message: '只会删除旧版「整体形象」这张图，不影响六态/情绪形象包；桌宠将回退到内置/形象包。确定？',
      confirmText: '清空',
      danger: true
    },
    async () => {
      await run(async () => {
        petAppearance.value = await window.api.character.pet.appearance.clear()
        await refreshAppearancePack()
        showToast('已清空整体形象')
      })
    }
  )
}

// ── D6 今日用量：四类模型调用计数 + token 估算 ────────────────────────────────
const usage = ref<UsageSummary | null>(null)
const usageBusy = ref(false)
const USAGE_LABELS: Record<string, string> = {
  chat: '聊天',
  memory: '记忆',
  signals: '信号',
  voice: '语音判定'
}
const usageRows = computed(() => {
  if (!usage.value) return []
  const calls = usage.value.calls ?? {}
  const tokens = usage.value.tokens ?? {}
  return (Object.keys(USAGE_LABELS) as Array<keyof typeof USAGE_LABELS>).map((key) => ({
    key,
    label: USAGE_LABELS[key],
    calls: calls[key as keyof typeof calls] ?? 0,
    tokens: tokens[key as keyof typeof tokens] ?? 0
  }))
})
async function refreshUsage(): Promise<void> {
  usageBusy.value = true
  try {
    usage.value = await window.api.character.usage()
  } catch {
    usage.value = null
  } finally {
    usageBusy.value = false
  }
}

// ── D5 形象包：六态 6 张 + 情绪 ≤12 张（单图 ≤8MB）─────────────────────────────
const APPEARANCE_STATE_SLOTS = [
  { key: 'idle', label: '待机' },
  { key: 'happy', label: '开心' },
  { key: 'sleepy', label: '困困' },
  { key: 'sulk', label: '闹别扭' },
  { key: 'eat', label: '吃饭' },
  { key: 'caught', label: '被抓包' }
] as const satisfies ReadonlyArray<{ key: AppearanceState; label: string }>

const appearancePack = ref<AppearancePackView | null>(null)
/** 预览按槽位懒加载：6+12 张 × 8MB 全量一次拉会把 IPC/渲染端拖爆，只在用户点「预览」/刚导入时取 */
const appearancePreviews = ref<Record<string, string>>({})
const appearanceSlotInput = ref<HTMLInputElement | null>(null)
const appearanceSlot = ref<AppearanceSlot | null>(null)
const appearanceEmotion = ref('')
const appearanceSlotBusy = ref(false)

function appearanceSlotKey(slot: AppearanceSlot): string {
  return slot.kind === 'state' ? `state:${slot.state}` : `emotion:${slot.emotion}`
}

function formatAppearanceBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0B'
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

async function refreshAppearancePack(): Promise<void> {
  try {
    appearancePack.value = await window.api.character.pet.appearance.pack()
    // 清掉已不存在的槽位预览（预览仍按需加载，不在这里批量取图）
    const valid = new Set<string>()
    for (const state of APPEARANCE_STATE_SLOTS) {
      if (appearancePack.value?.states[state.key]) valid.add(`state:${state.key}`)
    }
    for (const item of appearancePack.value?.emotions ?? []) valid.add(`emotion:${item.emotion}`)
    appearancePreviews.value = Object.fromEntries(
      Object.entries(appearancePreviews.value).filter(([key]) => valid.has(key))
    )
  } catch {
    appearancePack.value = null
    appearancePreviews.value = {}
  }
}

async function previewAppearanceSlot(slot: AppearanceSlot): Promise<void> {
  try {
    const url = await window.api.character.pet.appearance.previewSlot(slot)
    if (url) {
      appearancePreviews.value = { ...appearancePreviews.value, [appearanceSlotKey(slot)]: url }
    }
  } catch {
    error.value = '预览加载失败'
  }
}

function pickAppearanceSlot(slot: AppearanceSlot): void {
  appearanceSlot.value = slot
  appearanceSlotInput.value?.click()
}

function pickAppearanceEmotion(): void {
  const emotion = appearanceEmotion.value.trim()
  if (!emotion) {
    error.value = '先填一个情绪名（如 开心）'
    return
  }
  pickAppearanceSlot({ kind: 'emotion', emotion })
}

async function onAppearanceSlotPicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const slot = appearanceSlot.value
  appearanceSlot.value = null
  if (!file || !slot) return
  if (file.size > 8 * 1024 * 1024) {
    error.value = '图片过大（最多 8MB）'
    return
  }
  if (file.type && !/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    error.value = '只支持 PNG / JPEG / WebP / GIF（不支持 SVG）'
    return
  }
  appearanceSlotBusy.value = true
  try {
    await run(async () => {
      const dataBase64 = await fileToBase64(file)
      appearancePack.value = await window.api.character.pet.appearance.importSlot(
        slot,
        file.name,
        dataBase64
      )
      if (slot.kind === 'emotion') appearanceEmotion.value = ''
      await previewAppearanceSlot(slot)
      showToast('形象包已更新')
    })
  } finally {
    appearanceSlotBusy.value = false
  }
}

function removeAppearanceSlot(slot: AppearanceSlot): void {
  const label = slot.kind === 'state' ? '该六态形象' : `情绪「${slot.emotion}」的形象`
  askConfirm(
    {
      title: '删除形象',
      message: `确定删除${label}？删除后该槽位会回退到整体形象或内置开源动画。`,
      confirmText: '删除',
      danger: true
    },
    async () => {
      appearanceSlotBusy.value = true
      try {
        await run(async () => {
          appearancePack.value = await window.api.character.pet.appearance.removeSlot(slot)
          const next = { ...appearancePreviews.value }
          delete next[appearanceSlotKey(slot)]
          appearancePreviews.value = next
          showToast('已删除该形象')
        })
      } finally {
        appearanceSlotBusy.value = false
      }
    }
  )
}

// ── Codex V1/V2 动画宠物包（用户本机导入；不随安装包分发）──────────────────────
const petPackList = ref<PetPackView[]>([])
const activePetPackId = ref<string | null>(null)
const petPackBusy = ref(false)

async function refreshPetPacks(): Promise<void> {
  try {
    const result = await window.api.character.pet.pack.list()
    petPackList.value = result.packs
    activePetPackId.value = result.activeId
  } catch {
    petPackList.value = []
    activePetPackId.value = null
  }
}

async function importPetPack(mode: 'folder' | 'file'): Promise<void> {
  await run(async () => {
    petPackBusy.value = true
    try {
      const result = await window.api.character.pet.pack.import(mode)
      if ('canceled' in result) return
      petPackList.value = result.packs
      activePetPackId.value = result.activeId
      showToast('Codex 宠物包已导入并启用')
    } finally {
      petPackBusy.value = false
    }
  })
}

async function selectPetPack(id: string): Promise<void> {
  await run(async () => {
    petPackBusy.value = true
    try {
      const result = await window.api.character.pet.pack.select(id)
      petPackList.value = result.packs
      activePetPackId.value = result.activeId
      showToast('已启用该 Codex 宠物包')
    } finally {
      petPackBusy.value = false
    }
  })
}

async function useBuiltinPetPack(): Promise<void> {
  await run(async () => {
    petPackBusy.value = true
    try {
      const result = await window.api.character.pet.pack.select(null)
      petPackList.value = result.packs
      activePetPackId.value = result.activeId
      showToast('已关闭 Codex 宠物包')
    } finally {
      petPackBusy.value = false
    }
  })
}

function removePetPack(pack: PetPackView): void {
  askConfirm(
    {
      title: '删除 Codex 宠物包',
      message: `确定删除动画宠物包「${pack.displayName}」？如果它正在启用，没有六态/情绪槽位图的形象会回退到旧版整体图或内置动画。`,
      confirmText: '删除',
      danger: true
    },
    async () => {
      await run(async () => {
        petPackBusy.value = true
        try {
          const result = await window.api.character.pet.pack.remove(pack.id)
          petPackList.value = result.packs
          activePetPackId.value = result.activeId
          showToast('已删除该 Codex 宠物包')
        } finally {
          petPackBusy.value = false
        }
      })
    }
  )
}

// ── 表情包（4.4）：列表/缩略图/导入/元数据/发送测试/归档删除 ──────────────────
interface StickerView {
  id: string
  name: string
  file: string
  format: string
  size: number
  emotion: string
  tags: string[]
  use: number
  enabled: boolean
  /** 编辑态的标签原文（逗号分隔）；保存时再拆 */
  tagsText: string
}
const stickerList = ref<StickerView[]>([])
/** 缩略图 dataUrl（按 id 缓存；list 不塞 base64，避免 200 张大图撑爆 IPC） */
const stickerPreviews = ref<Record<string, string>>({})
const stickersBusy = ref(false)
const stickersHint = ref('')
/** 发送测试当前目标提示（宿主只返回遮罩后的 openid） */
interface StickerSendTargetView {
  ok: boolean
  targetPreview?: string
  source?: string | null
  reason?: string
  detail?: string
}
const stickerSendTarget = ref<StickerSendTargetView | null>(null)
const stickerTargetHint = computed(() => {
  const t = stickerSendTarget.value
  if (!t) return '发送测试目标：读取中…（发到最近一次 QQ 私聊会话，属于主动消息）'
  if (t.ok && t.targetPreview) {
    return `发送测试目标：QQ 私聊 ${t.targetPreview}（主动消息；发送成功后才计使用次数）`
  }
  if (t.reason === 'missing-openid') {
    return '发送测试目标：暂未发现 QQ 私聊会话——先在 QQ 私聊给大肥鱼发一句话'
  }
  if (t.reason === 'conversation-read-failed') {
    return '发送测试目标：读取 QQ 会话记录失败（运行时或会话库异常），请稍后刷新重试'
  }
  if (t.reason === 'query-failed') {
    return '发送测试目标：暂时无法读取（稍后刷新重试）'
  }
  return '发送测试目标：QQ 应用凭据未配置——请到「连接自检」→ 外部渠道填写 QQ 机器人 AppID / AppSecret'
})
/** 一次最多给多少张拉缩略图：再多就只显示占位（页面不是图库，别把主进程读图拖慢） */
const STICKER_PREVIEW_LIMIT = 60
const STICKER_SEND_REASON: Record<string, string> = {
  'no-creds': 'QQ 应用凭据未配置：先到「连接自检」→ 外部渠道填写 QQ 机器人 AppID / AppSecret',
  'missing-openid': '还没有发现 QQ 私聊会话：先在 QQ 私聊给大肥鱼发一句话',
  'conversation-read-failed': '读取 QQ 会话记录失败（运行时或会话库异常），请稍后重试',
  'sticker-not-found': '找不到这张表情包（可能已被删除）',
  'sticker-disabled': '这张表情包未启用，先勾选「启用」',
  'file-missing': '表情包文件丢失（可能被手动删除，建议重新导入）',
  'file-too-large': '图片超过 10MB，QQ 不收',
  'format-mismatch': '图片格式与记录不一致，已拒绝发送',
  'upload-failed': 'QQ 上传图片失败',
  'send-failed': 'QQ 发送失败'
}

function toStickerView(record: {
  id: string
  name: string
  file: string
  format: string
  size: number
  emotion: string
  tags: string[]
  use: number
  enabled: boolean
}): StickerView {
  return { ...record, tagsText: (record.tags ?? []).join('，') }
}

async function refreshStickers(): Promise<void> {
  void refreshStickerSendTarget()
  try {
    const list = await window.api.character.stickers.list()
    stickerList.value = list.map((record) => toStickerView(record))
    const previews: Record<string, string> = {}
    const targets = stickerList.value.slice(0, STICKER_PREVIEW_LIMIT)
    const results = await Promise.all(
      targets.map(async (item) => {
        try {
          const preview = await window.api.character.stickers.preview(item.id)
          return [item.id, preview?.dataUrl ?? ''] as const
        } catch {
          return [item.id, ''] as const
        }
      })
    )
    for (const [id, dataUrl] of results) {
      if (dataUrl) previews[id] = dataUrl
    }
    stickerPreviews.value = previews
  } catch {
    stickerList.value = []
    stickerPreviews.value = {}
  }
}

/** 查询发送测试当前目标（只读；查询失败显示「暂时无法读取」而不是停在读取中） */
async function refreshStickerSendTarget(): Promise<void> {
  try {
    stickerSendTarget.value = await window.api.character.stickers.sendTarget()
  } catch {
    // 查询本身失败：显示「暂时无法读取」而不是永远停在「读取中…」
    stickerSendTarget.value = { ok: false, reason: 'query-failed' }
  }
}

function formatBytes(bytes: number): string {
  const value = Number(bytes) || 0
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

async function pickStickers(): Promise<void> {
  stickersHint.value = ''
  await run(async () => {
    stickersBusy.value = true
    try {
      const result = await window.api.character.stickers.pickImport()
      if ('canceled' in result) return
      const imported = result.imported?.length ?? 0
      const failed = result.failed ?? []
      if (imported) showToast(`已导入 ${imported} 张表情包`)
      if (failed.length) {
        const head = failed
          .slice(0, 5)
          .map((item) => `${item.name}（${item.reason}）`)
          .join('；')
        stickersHint.value = `已导入 ${imported} 张，${failed.length} 张失败：${head}${failed.length > 5 ? '…' : ''}`
      } else {
        stickersHint.value = imported ? `已导入 ${imported} 张，共 ${result.total} 张` : ''
      }
      await refreshStickers()
    } finally {
      stickersBusy.value = false
    }
  })
}

async function saveSticker(item: StickerView): Promise<void> {
  await run(async () => {
    stickersBusy.value = true
    try {
      const updated = await window.api.character.stickers.update(item.id, {
        name: item.name,
        emotion: item.emotion,
        tags: item.tagsText
          .split(/[，,]/)
          .map((tag) => tag.trim())
          .filter(Boolean),
        enabled: item.enabled
      })
      Object.assign(item, toStickerView(updated))
      stickersHint.value = `已保存「${updated.name}」`
    } finally {
      stickersBusy.value = false
    }
  })
}

function removeSticker(item: StickerView): void {
  askConfirm(
    {
      title: '删除表情包',
      message: `「${item.name}」会被归档到 data/character/stickers-archive/（不会物理删除），确定？`,
      confirmText: '删除',
      danger: true
    },
    async () => {
      await run(async () => {
        stickersBusy.value = true
        try {
          const result = await window.api.character.stickers.remove(item.id)
          stickersHint.value = `已归档到 ${result.archivedTo}`
          showToast('表情包已归档')
          await refreshStickers()
        } finally {
          stickersBusy.value = false
        }
      })
    }
  )
}

async function sendSticker(item: StickerView): Promise<void> {
  await run(async () => {
    stickersBusy.value = true
    try {
      const result = await window.api.character.stickers.send({ id: item.id })
      if (result.ok) {
        showToast(
          result.targetPreview
            ? `已发送「${item.name}」到 QQ 私聊（${result.targetPreview}）`
            : `已发送「${item.name}」到 QQ`
        )
        void refreshStickerSendTarget()
        await refreshStickers()
        return
      }
      const label = STICKER_SEND_REASON[result.reason ?? ''] ?? `发送失败（${result.reason ?? 'unknown'}）`
      error.value = result.detail ? `${label}：${result.detail}` : label
    } finally {
      stickersBusy.value = false
    }
  })
}

// ── 单文件备份（4.4）：导出/导入（导入前二次确认；路径由宿主弹框选） ──────────
const backupBusy = ref(false)
const backupHint = ref('')
type BackupExportView = { path: string; bytes: number; counts: { kv: number; persona: number; memory: number; stickers: number } }
type BackupImportView = {
  path: string
  restored: { kv: string[]; persona: string[]; memory: string[]; stickers: number }
  warnings: string[]
  backupPath: string
  restartRequired: boolean
}

async function exportBackup(): Promise<void> {
  backupHint.value = ''
  await run(async () => {
    backupBusy.value = true
    try {
      const result = await window.api.character.backup.export()
      if ('canceled' in result) return
      const data = result as BackupExportView
      backupHint.value = `已导出：${data.path}（kv ${data.counts.kv} / 人格 ${data.counts.persona} / 日记 ${data.counts.memory} / 表情包 ${data.counts.stickers}）`
      showToast('备份已导出')
    } finally {
      backupBusy.value = false
    }
  })
}

function importBackup(): void {
  askConfirm(
    {
      title: '导入备份',
      message:
        '会用备份包恢复设置/状态、人格文件、workspace 记忆日记与表情包；导入前自动导出一份现有数据，失败会回滚。' +
        'Obsidian vault 里的笔记不会被覆盖。确定导入？',
      confirmText: '导入',
      danger: true
    },
    async () => {
      backupHint.value = ''
      await run(async () => {
        backupBusy.value = true
        try {
          const result = await window.api.character.backup.import()
          if ('canceled' in result) return
          const data = result as BackupImportView
          const warnings = data.warnings?.length
            ? `；忽略：${data.warnings.slice(0, 3).join('；')}${data.warnings.length > 3 ? '…' : ''}`
            : ''
          backupHint.value =
            `已恢复：kv ${data.restored.kv.length} 项 / 人格 ${data.restored.persona.length} 个 / ` +
            `日记 ${data.restored.memory.length} 篇 / 表情包 ${data.restored.stickers} 张；` +
            `导入前备份：${data.backupPath}${data.restartRequired ? '；重启应用后设置/状态完全生效' : ''}${warnings}`
          showToast(data.restartRequired ? '备份已恢复（重启应用后设置完全生效）' : '备份已恢复')
          await refresh()
          await refreshStickers()
        } finally {
          backupBusy.value = false
        }
      })
    }
  )
}

// ── 大肥鱼归档（5.0）：人格/知识/主动消息/记忆 一键导入导出（顶部入口 + 预览 + 按类勾选）──
const packBusy = ref(false)
const packHint = ref('')
const packNeedsIndex = ref(false)
const archiveDialogVisible = ref(false)
const archiveTargets = ref({
  persona: true,
  knowledge: true,
  proactive: true,
  memory: true
})
type ArchiveTargetKey = keyof typeof archiveTargets.value
type PackSnapshotView = {
  dir: string
  bytes: number
  counts: {
    persona: number
    topics: number
    lineGroups: number
    lifeCards: number
    knowledge: number
    relations: number
    diaries: number
  }
  warnings: string[]
}
type PackImportView = {
  source: string
  counts: {
    persona: string[]
    topics: { added: number; updated: number; total: number } | null
    lines: { groupsAdded: number; linesAdded: number; totalLines: number } | null
    lifeCards: number
    overridesApplied: boolean
    knowledge: number
    relations: number
    diaries: number
    diariesSkipped: number
  }
  warnings: string[]
  errors: string[]
  backupPath: string
}
interface ArchivePreviewView {
  source: string
  manifest: { name: string; createdAt: string; schema: string }
  bytes: number
  counts: {
    persona: number
    topics: number
    lineGroups: number
    lines: number
    lifeCards: number
    knowledge: number
    knowledgeByCategory: Partial<Record<string, number>>
    overrides: boolean
    relations: number
    diaries: number
  }
  warnings: string[]
}
interface ArchiveState {
  kind: 'folder' | 'zip'
  path: string
  preview: ArchivePreviewView
}
const archivePreview = ref<ArchiveState | null>(null)
const hasSelectedArchiveTargets = computed(() =>
  (Object.keys(archiveTargets.value) as ArchiveTargetKey[]).some((key) => archiveTargets.value[key])
)

function packWarningsText(warnings: string[]): string {
  if (!warnings?.length) return ''
  const head = warnings.slice(0, 3).join('；')
  return `；提示：${head}${warnings.length > 3 ? '…' : ''}`
}

async function exportPack(): Promise<void> {
  packHint.value = ''
  await run(async () => {
    packBusy.value = true
    try {
      const result = await window.api.character.pack.export()
      if ('canceled' in result) return
      const data = result as PackSnapshotView
      const c = data.counts
      // 导出会为「产物一定能再导入」而截断超限内容：必须明确提示，不能只说「已导出」
      const truncated = (data.warnings ?? []).some(
        (warning) => warning.includes('截断') || warning.includes('超过') || warning.includes('上限')
      )
      packHint.value =
        (truncated ? '已导出，但部分内容被截断/跳过：' : '已导出到：') +
        `${data.dir}（人格 ${c.persona} / 话题 ${c.topics} / 台词组 ${c.lineGroups} / ` +
        `生活卡 ${c.lifeCards} / 知识 ${c.knowledge} / 关系 ${c.relations} / 日记 ${c.diaries}）` +
        packWarningsText(data.warnings)
      showToast(truncated ? '归档已导出，但有内容被截断（看下方提示）' : '归档已导出')
    } finally {
      packBusy.value = false
    }
  })
}

/** 打开预览：只解析不写盘；knowledgeOnly=true 时只勾选知识 */
async function openArchivePreview(kind: 'folder' | 'zip', knowledgeOnly = false): Promise<void> {
  archivePreview.value = null
  archiveDialogVisible.value = false
  packHint.value = ''
  await run(async () => {
    packBusy.value = true
    try {
      await refreshKnowledgeHealth()
      const result = await window.api.character.pack.preview(kind)
      if ('canceled' in result) return
      const data = result as { path: string; preview: ArchivePreviewView }
      const c = data.preview.counts
      const vaultReady = Boolean(knowledgeHealth.value?.vaultExists)
      archivePreview.value = { kind, path: data.path, preview: data.preview }
      archiveTargets.value = {
        persona: !knowledgeOnly && c.persona > 0,
        knowledge: c.knowledge > 0 && vaultReady,
        proactive: !knowledgeOnly && (c.topics > 0 || c.lineGroups > 0 || c.lifeCards > 0 || c.overrides),
        memory: !knowledgeOnly && (c.relations > 0 || c.diaries > 0)
      }
      if (knowledgeOnly && !archiveTargets.value.knowledge) {
        error.value = c.knowledge === 0
          ? '这个归档里没有知识'
          : '未配置 Obsidian vault，无法只导入知识'
        return
      }
      archiveDialogVisible.value = true
    } finally {
      packBusy.value = false
    }
  })
}

function selectAllArchiveTargets(): void {
  const c = archivePreview.value?.preview.counts
  if (!c) return
  const vaultReady = Boolean(knowledgeHealth.value?.vaultExists)
  archiveTargets.value = {
    persona: c.persona > 0,
    knowledge: c.knowledge > 0 && vaultReady,
    proactive: c.topics > 0 || c.lineGroups > 0 || c.lifeCards > 0 || c.overrides,
    memory: c.relations > 0 || c.diaries > 0
  }
}

function selectKnowledgeOnly(): void {
  archiveTargets.value = {
    persona: false,
    knowledge: true,
    proactive: false,
    memory: false
  }
}

async function confirmArchiveImport(): Promise<void> {
  const state = archivePreview.value
  if (!state || !hasSelectedArchiveTargets.value) return
  const targets = (Object.keys(archiveTargets.value) as ArchiveTargetKey[]).filter(
    (key) => archiveTargets.value[key]
  )
  archiveDialogVisible.value = false
  await run(async () => {
    packBusy.value = true
    try {
      const result =
        state.kind === 'folder'
          ? await window.api.character.pack.importFolder(state.path, targets)
          : await window.api.character.pack.importZip(state.path, targets)
      if ('canceled' in result) return
      showPackImportResult(result as PackImportView)
    } finally {
      packBusy.value = false
    }
  })
}

function showPackImportResult(data: PackImportView): void {
  const c = data.counts
  const topics = c.topics ? `${c.topics.added} 新增 / ${c.topics.updated} 覆盖` : '0'
  const lines = c.lines ? `${c.lines.groupsAdded} 组 / ${c.lines.linesAdded} 句` : '0'
  const skipped = c.diariesSkipped > 0 ? `（同日跳过 ${c.diariesSkipped} 篇）` : ''
  const errors = data.errors?.length ? `；失败 ${data.errors.length} 项：${data.errors.join('；')}` : ''
  packNeedsIndex.value = c.knowledge > 0
  packHint.value =
    `已导入：人格 ${c.persona.length} 个 / 话题 ${topics} / 台词 ${lines} / 生活卡 ${c.lifeCards} 张 / 知识 ${c.knowledge} 篇 / ` +
    `关系 ${c.relations} 篇 / 日记 ${c.diaries} 篇${skipped}；导入前备份（可用「导入归档（文件夹）」恢复）：${data.backupPath}` +
    errors +
    packWarningsText(data.warnings)
  const wroteAny =
    c.persona.length > 0 ||
    Boolean(c.topics && (c.topics.added > 0 || c.topics.updated > 0)) ||
    Boolean(c.lines && c.lines.linesAdded > 0) ||
    c.lifeCards > 0 ||
    c.knowledge > 0 ||
    c.relations > 0 ||
    c.diaries > 0
  if (errors) showToast('归档已部分导入（看下方提示）')
  else if (!wroteAny) showToast('归档没有新增内容（已存在或被跳过）')
  else showToast('归档已导入')
  void refresh()
  void refreshMemories()
  void refreshContent()
  if (c.knowledge > 0) void refreshKnowledgeHealth()
}

interface MemoryDiaryView { date: string; chars: number; excerpt: string; source: string }
interface MemoryRelationView { kind: string; id: string; chars: number; excerpt: string }
const memoryDiaries = ref<MemoryDiaryView[]>([])
const memoryRelations = ref<MemoryRelationView[]>([])
const memoryEditor = ref<{ kind: 'diary' | 'relation'; id: string; content: string; original: string } | null>(
  null
)
const memoryEditorDirty = computed(
  () => Boolean(memoryEditor.value && memoryEditor.value.content !== memoryEditor.value.original)
)
const relationshipSummary = computed(() => {
  const stageLabels = ['初识', '眼熟', '熟客', '自己人', '搭子以上']
  return `${stageLabels[state.value.stage] ?? '初识'} · ${state.value.mood || '平静'} · 连续 ${state.value.streakDays ?? 0} 天`
})

async function refreshMemories(): Promise<void> {
  await run(async () => {
    const list = await window.api.character.memory.list()
    memoryDiaries.value = list.diaries ?? []
    memoryRelations.value = list.relations ?? []
  })
}

function confirmDiscardEdit(action: () => void): void {
  if (!memoryEditorDirty.value) {
    action()
    return
  }
  askConfirm(
    {
      title: '放弃未保存的修改？',
      message: '当前日记有未保存的修改，继续会丢弃这些内容。',
      confirmText: '放弃修改',
      danger: true
    },
    action
  )
}

function refreshMemoriesGuarded(): void {
  confirmDiscardEdit(() => void refreshMemories())
}

function openMemory(kind: 'diary' | 'relation', id: string): void {
  confirmDiscardEdit(() => {
    void (async () => {
      await run(async () => {
        const item = await window.api.character.memory.read(kind, id)
        memoryEditor.value = { kind, id, content: item.content, original: item.content }
      })
    })()
  })
}

async function saveMemoryEntry(): Promise<void> {
  if (!memoryEditor.value) return
  const editor = memoryEditor.value
  if (editor.kind !== 'diary') return
  await run(async () => {
    await window.api.character.memory.save(editor.id, editor.content)
    memoryEditor.value = { ...editor, original: editor.content }
    showToast('日记已保存')
    await refreshMemories()
  })
}

function deleteMemoryEntry(kind: 'diary' | 'relation', id: string): void {
  askConfirm(
    {
      title: '删除这条记忆',
      message: `${id} 会被归档（本地日记进 memory-archive，Obsidian 笔记进「大肥鱼/归档」，可找回），确定删除？`,
      confirmText: '删除',
      danger: true
    },
    async () => {
      await run(async () => {
        await window.api.character.memory.delete(kind, id)
        if (memoryEditor.value && memoryEditor.value.kind === kind && memoryEditor.value.id === id) {
          memoryEditor.value = null
        }
        showToast('已归档')
        await refreshMemories()
      })
    }
  )
}

async function cancelQuiet(): Promise<void> {
  await run(async () => {
    await window.api.character.settings.set({ proactive: { silentUntil: 0 } } as never)
    await refresh()
    showToast('已取消安静，主动消息恢复')
  })
}

async function saveAgeConfirm(): Promise<void> {
  await run(async () => {
    await window.api.character.settings.set({
      safety: { ageConfirmed: ageConfirmed.value }
    } as never)
    await refresh()
    showToast(ageConfirmed.value ? '已确认年龄' : '已取消年龄确认（主动/日记会停）')
  })
}

async function exportData(): Promise<void> {
  await run(async () => {
    const data = await window.api.character.safety.exportData()
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `fish-character-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    showToast('档案已导出（不含密钥）')
  })
}

async function exportPersona(): Promise<void> {
  await run(async () => {
    const pkg = await window.api.character.persona.export()
    const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `fish-persona-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
    personaHint.value = `已导出 ${Object.keys(pkg.files ?? {}).length} 个人格文件`
    showToast('人格包已导出')
  })
}

function pickPersonaFile(): void {
  personaHint.value = ''
  personaFileInput.value?.click()
}

/** 导入人格包：先在渲染端做体积/JSON 校验，真正的槽位/内容/备份校验在宿主（persona.ts） */
async function onPersonaFilePicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  // 不在这里按 JSON 文件体积拦截：宿主按解析后的四个槽位校验 512KB/2MB；
  // 导出的 JSON 会因引号/转义比原文大，按文件体积拦会把合法导出包拒收（对抗复核 P2）
  const MAX_PACKAGE_BYTES = 16 * 1024 * 1024
  if (file.size > MAX_PACKAGE_BYTES) {
    error.value = '人格包文件过大（上限 16MB）'
    return
  }
  let pkg: unknown
  try {
    pkg = JSON.parse(await file.text())
  } catch {
    error.value = '人格包不是合法 JSON'
    return
  }
  const files = (pkg as { files?: Record<string, unknown> })?.files
  const KNOWN_SLOTS = ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md']
  const slots =
    files && typeof files === 'object'
      ? Object.keys(files).filter((key) => KNOWN_SLOTS.includes(key))
      : []
  if (slots.length === 0) {
    error.value = '人格包里没有文件（需要 SOUL/IDENTITY/AGENTS/USER）'
    return
  }
  askConfirm(
    {
      title: '导入人格',
      message:
        `将导入 ${slots.join('、')}（未知文件会被忽略）。人格文件会成为她的系统提示词：` +
        '请只导入你信任的来源；旧人格会先备份到 workspace 的 .persona-backup。确定导入？',
      confirmText: '导入'
    },
    async () => {
      await run(async () => {
        const result = await window.api.character.persona.import(pkg)
        personaHint.value = `已导入：${result.written.join('、')}；旧人格备份在 ${result.backupDir ?? '（无旧文件）'}`
        await refresh()
        showToast('人格已导入')
      })
    }
  )
}

function pickKnowledgeFiles(): void {
  knowledgeHint.value = ''
  knowledgeFileInput.value?.click()
}

/** 知识导入：渲染端做数量/体积预检，类别/内容/落盘校验在宿主 knowledgeImport.ts */
async function onKnowledgeFilesPicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const list = [...(input.files ?? [])]
  input.value = ''
  if (!list.length) return
  if (list.length > 20) {
    error.value = '一次最多导入 20 个文件'
    return
  }
  const MAX_FILE = 512 * 1024
  const MAX_TOTAL = 2 * 1024 * 1024
  const oversize = list.find((file) => file.size > MAX_FILE)
  if (oversize) {
    error.value = `${oversize.name} 超过 512KB，请拆分后再导入`
    return
  }
  const total = list.reduce((sum, file) => sum + file.size, 0)
  if (total > MAX_TOTAL) {
    error.value = '本次导入总体积超过 2MB，请分批导入'
    return
  }
  await run(async () => {
    const files = await Promise.all(
      list.map(async (file) => ({ name: file.name, text: await file.text() }))
    )
    const result = await window.api.character.knowledge.import(files, knowledgeCategory.value)
    knowledgeHint.value = `已导入 ${result.written.length} 篇：${result.written.join('、')}；重建索引（或等 Obsidian 增量索引）后她才能检索`
    void refreshKnowledgeHealth()
    showToast('知识已写入 Obsidian')
  })
}

async function refreshKnowledgeHealth(): Promise<void> {
  try {
    knowledgeHealth.value = (await window.api.character.knowledge.status()) as KnowledgeHealthView
  } catch {
    knowledgeHealth.value = null
  }
}

async function openPersonaFolder(): Promise<void> {
  await run(async () => {
    const result = await window.api.character.persona.open()
    if (!result.ok) throw new Error(result.error || '打开人格 workspace 失败')
    personaHint.value = '已打开人格 workspace；SOUL/IDENTITY/AGENTS/USER 都在这里'
    showToast('已打开人格文件夹')
  })
}

async function openKnowledgeFolder(): Promise<void> {
  await run(async () => {
    const result = await window.api.obsidian.openVault()
    if (!result.ok) throw new Error(result.error || '打开 Obsidian vault 失败')
    knowledgeHint.value = '已打开 Obsidian vault；知识笔记在「大肥鱼/」目录'
    showToast('已打开知识文件夹')
  })
}

async function rebuildKnowledgeIndex(): Promise<void> {
  await run(async () => {
    const result = (await window.api.obsidian.rebuildIndex()) as {
      success?: boolean
      error?: string
    }
    if (!result?.success) {
      error.value = `重建索引失败：${result?.error ?? '未知原因'}`
      return
    }
    knowledgeHint.value = '索引重建完成；如果她仍检索不到，请确认「知识库」页的 Obsidian MCP 已启用'
    void refreshKnowledgeHealth()
    showToast('索引已重建')
  })
}

async function deleteMemory(): Promise<void> {
  askConfirm(
    {
      title: '删除日记与关系记忆',
      message: '删除日记与关系记忆？日记会归档到本机 memory-archive/ 与 Obsidian「大肥鱼/归档」，可手动找回。',
      confirmText: '删除'
    },
    () => deleteCharacterData('memory')
  )
}

async function deleteAll(): Promise<void> {
  askConfirm(
    {
      title: '删除全部角色数据',
      message: '删除全部角色数据（含设置与人格文件）？此操作不可撤销。',
      confirmText: '删除'
    },
    () => deleteCharacterData('all')
  )
}

async function deleteCharacterData(scope: 'memory' | 'all'): Promise<void> {
  await run(async () => {
    const result = await window.api.character.safety.deleteData(scope)
    await refresh()
    await Promise.all([refreshPetAppearance(), refreshAppearancePack(), refreshPetPacks()])
    if (result.warnings?.length) error.value = result.warnings.join('；')
    else showToast(scope === 'memory' ? '日记与关系记忆已删除（日记已归档）' : '全部角色数据已删除')
  })
}

async function saveOnboarding(): Promise<void> {
  await run(async () => {
    const address = addressDraft.value.trim() || '你'
    const taboo = tabooDraft.value
      .split(/[，,]/)
      .map((x) => x.trim())
      .filter(Boolean)
    await window.api.character.settings.set({
      relationship: { address, mode: modeDraft.value, taboo }
    } as never)
    await refresh()
    showToast('引导设置已保存')
  })
}

async function runBootstrap(): Promise<void> {
  await run(async () => {
    bootstrapReport.value = await window.api.character.bootstrap.run()
    await refresh()
    if (bootstrapReport.value?.ok) showToast('初始化完成')
    else error.value = '初始化有未通过项，下面列出了要补的配置'
  })
}

function onStreamEvent(event: CharacterChatStreamEvent): void {
  // status.chatGen 缓存未对上时（页面刚打开/清空后）先接纳首个事件的代际，避免整轮事件被丢弃
  if (activeGen.value !== event.gen) {
    if (activeGen.value === 0) activeGen.value = event.gen
    else return
  }
  const current = runId.value
  // 清空/结束后旧 run 的迟到事件必须丢弃
  if (!current) return
  if (current !== 'pending' && event.runId !== current) return
  const last = messages.value[messages.value.length - 1]
  if (event.kind === 'chunk') {
    clearSlowTimer()
    if (slowHintShown.value) {
      slowHintShown.value = false
      error.value = ''
    }
    if (last && last.role === 'assistant') last.text += event.text ?? ''
    return
  }
  if (event.kind === 'done') {
    clearSlowTimer()
    if (slowHintShown.value) {
      slowHintShown.value = false
      error.value = ''
    }
    if (last && last.role === 'assistant') {
      last.streaming = false
      if (!last.text) last.text = '……'
    }
    const finishedText = last && last.role === 'assistant' ? last.text : ''
    const replyBubble = last && last.role === 'assistant' ? last : null
    runId.value = ''
    // D4：回复完成后按本轮心情补 1 张表情包（宿主判默认开关/10 分钟冷却；失败静默）。
    // 危机求助、被中止、空回复不配图；心情只用本轮 event.emotion（渲染端旧 state.mood 不可信，
    // 后端在 event.emotion 缺失时会回退它自己的当前 mood）。表情包挂在本轮气泡上，避免竞态错挂。
    if (
      replyBubble &&
      finishedText &&
      finishedText !== '……' &&
      !event.aborted &&
      !event.blocked
    ) {
      void attachMoodSticker(event.emotion ?? '', replyBubble, event.gen, event.runId)
    }
    void refreshUsage()
    return
  }
  clearSlowTimer()
  if (last && last.role === 'assistant') last.streaming = false
  error.value = event.error || '聊天出错了'
  runId.value = ''
}

/** D4：聊天回复按心情自动配 1 张表情包（每轮最多一张；无合适图/冷却中/未开启则什么都不做） */
async function attachMoodSticker(
  mood: string,
  bubble: ChatBubble,
  gen: number,
  replyId: string
): Promise<void> {
  try {
    const picked = await window.api.character.stickers.mood(mood, replyId)
    if (!picked?.dataUrl) return
    // 异步回来时确认没被清空/换轮：贴到本轮气泡上，避免错挂到下一轮或清空后的空聊天
    if (activeGen.value !== gen || !messages.value.includes(bubble)) return
    bubble.sticker = picked.dataUrl
  } catch {
    // 配图失败不影响聊天主链路
  }
}

async function sendMessage(): Promise<void> {
  const text = draft.value.trim()
  if (!text || streaming.value) return
  busy.value = true
  error.value = ''
  draft.value = ''
  messages.value.push({ role: 'user', text })
  messages.value.push({ role: 'assistant', text: '', streaming: true })
  // 先占位，避免首帧 delta 比 send 的返回值更快到达时被丢弃
  runId.value = 'pending'
  clearSlowTimer()
  slowHintShown.value = false
  slowTimer = setTimeout(() => {
    if (!streaming.value) return
    const last = messages.value[messages.value.length - 1]
    if (last?.role === 'assistant' && !last.text) {
      slowHintShown.value = true
      error.value = '她还没回。首次/隔久后的回复可能因网关或模型冷启动较慢，可以再等等，或点「停止」重发。'
    }
  }, 45000)
  try {
    const result = await window.api.character.chat.send({ text })
    activeGen.value = result.gen
    runId.value = result.runId
    if (cancelPending) {
      cancelPending = false
      await window.api.character.chat.cancel(result.runId).catch(() => undefined)
      markLastDone()
      clearSlowTimer()
    }
  } catch (e) {
    cancelPending = false
    clearSlowTimer()
    const last = messages.value[messages.value.length - 1]
    if (last && last.role === 'assistant' && !last.text) messages.value.pop()
    error.value = (e as Error)?.message || '发送失败'
    runId.value = ''
  } finally {
    busy.value = false
  }
}

async function stopStreaming(): Promise<void> {
  const current = runId.value
  if (!current) return
  if (current === 'pending') {
    cancelPending = true
    markLastDone()
    return
  }
  try {
    await window.api.character.chat.cancel(current)
  } catch {
    /* 忽略：可能已自然结束 */
  }
  markLastDone()
}

function markLastDone(): void {
  const last = messages.value[messages.value.length - 1]
  if (last && last.role === 'assistant') last.streaming = false
  runId.value = ''
}

async function clearChat(): Promise<void> {
  await run(async () => {
    const result = await window.api.character.chat.clear()
    activeGen.value = result.gen
    messages.value = []
    runId.value = ''
  })
}

async function interact(kind: 'pat' | 'feed'): Promise<void> {  await run(async () => {
    state.value = await window.api.character.interact({ kind, source: 'page' })
  })
}

async function resetValues(): Promise<void> {
  await run(async () => {
    await window.api.character.reset({ scope: 'values' })
    await refresh()
  })
}

// ── 主动消息语料库：内置只读，用户话题/台词可查看、导入、删除（宿主已做合并与缓存失效） ──
async function refreshContent(): Promise<void> {
  try {
    contentOverview.value = await window.api.character.content.overview()
  } catch (e) {
    error.value = (e as Error)?.message || '读取语料库失败'
  }
  await refreshContentLibrary()
}

/** 三类内容 + 停用清单：内容管理页一次拉齐；失败只影响本卡，不阻断聊天 */
async function refreshContentLibrary(): Promise<void> {
  try {
    const [topics, lines, lifeCards, overrides] = await Promise.all([
      window.api.character.contentLibrary.list('topics'),
      window.api.character.contentLibrary.list('lines'),
      window.api.character.contentLibrary.list('lifeCards'),
      window.api.character.contentLibrary.overrides()
    ])
    contentTopicItems.value = topics as ContentTopicItem[]
    contentLineItems.value = lines as ContentLineItem[]
    contentLifeItems.value = lifeCards as ContentLifeItem[]
    contentOverrides.value = overrides as typeof contentOverrides.value
    contentLibraryError.value = ''
  } catch (e) {
    contentLibraryError.value = (e as Error)?.message || '读取内容库失败'
  }
}

function switchContentTab(kind: ContentTab): void {
  contentTab.value = kind
  contentHint.value = ''
  contentLibraryError.value = ''
}

function splitLines(value: string): string[] {
  return String(value ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function splitCsv(value: string): string[] {
  return String(value ?? '')
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 打开编辑器：new=新增；edit=编辑自己的；copy=以内置为底复制成自己的覆盖卡 */
function openContentEditor(
  kind: ContentTab,
  item?: ContentTopicItem | ContentLineItem | ContentLifeItem | { group: string },
  copy = false
): void {
  contentEditorError.value = ''
  contentEditorVisible.value = true
  if (kind === 'topics') {
    const topic = item as ContentTopicItem | undefined
    contentEditor.value = {
      kind,
      mode: topic ? (copy ? 'copy' : 'edit') : 'new',
      draft: {
        id: topic?.id ?? '',
        title: topic?.title ?? '',
        when: topic?.when ?? '',
        stance: topic?.stance ?? '',
        detailsText: (topic?.details ?? []).join('\n'),
        hooksText: (topic?.hooks ?? []).join('\n'),
        sample: topic?.sample ?? '',
        requiresChatMention: Boolean(topic?.requiresChatMention),
        slotsText: (topic?.slots ?? []).join(','),
        seasonsText: (topic?.seasons ?? []).join(',')
      }
    }
  } else if (kind === 'lifeCards') {
    const card = item as ContentLifeItem | undefined
    contentEditor.value = {
      kind,
      mode: card?.activity ? (copy ? 'copy' : 'edit') : 'new',
      draft: {
        id: card?.id ?? '',
        activity: card?.activity ?? '',
        mood: card?.mood ?? '',
        goal: card?.goal ?? '',
        hook: card?.hook ?? '',
        slotsText: (card?.slots ?? []).join(','),
        minStage: card?.minStage ?? 0,
        weight: card?.weight ?? 1
      }
    }
  } else {
    const line = item as ContentLineItem | undefined
    contentEditor.value = {
      kind,
      mode: line?.text ? 'edit' : 'new',
      draft: {
        group: line?.group ?? '',
        text: line?.text ?? ''
      },
      ...(line?.text && line.source === 'user'
        ? { original: { key: line.key, group: line.group, text: line.text } }
        : {})
    }
  }
  syncContentEditorJson()
}

/** 编辑器表单 → 应用契约对象（保存与高级 JSON 共用，避免两套字段漂移） */
function buildContentItem(editor: ContentEditorState): Record<string, unknown> {
  const draft = editor.draft
  if (editor.kind === 'topics') {
    return {
      id: String(draft.id ?? '').trim(),
      title: String(draft.title ?? '').trim(),
      when: String(draft.when ?? '').trim(),
      stance: String(draft.stance ?? '').trim(),
      details: splitLines(String(draft.detailsText ?? '')),
      hooks: splitLines(String(draft.hooksText ?? '')),
      sample: String(draft.sample ?? '').trim(),
      requiresChatMention: Boolean(draft.requiresChatMention),
      slots: splitCsv(String(draft.slotsText ?? '')),
      seasons: splitCsv(String(draft.seasonsText ?? ''))
    }
  }
  if (editor.kind === 'lifeCards') {
    return {
      id: String(draft.id ?? '').trim(),
      activity: String(draft.activity ?? '').trim(),
      mood: String(draft.mood ?? '').trim(),
      goal: String(draft.goal ?? '').trim(),
      hook: String(draft.hook ?? '').trim(),
      slots: splitCsv(String(draft.slotsText ?? '')),
      minStage: Number(draft.minStage ?? 0),
      weight: Number(draft.weight ?? 1)
    }
  }
  return {
    group: String(draft.group ?? '').trim(),
    text: String(draft.text ?? '').trim()
  }
}

function syncContentEditorJson(): void {
  const editor = contentEditor.value
  contentEditorJson.value = JSON.stringify(editor ? buildContentItem(editor) : {}, null, 2)
}

/** 高级 JSON → 表单：接受契约对象（数组字段）或表单字段（*Text），两者都映射到 draft */
function applyContentEditorJson(): void {
  contentEditorError.value = ''
  try {
    const parsed = JSON.parse(contentEditorJson.value)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON 顶层必须是对象')
    }
    const editor = contentEditor.value
    if (!editor) return
    const src = parsed as Record<string, unknown>
    const draft = editor.draft
    const setString = (key: string, value: unknown): void => {
      if (typeof value === 'string') draft[key] = value
    }
    if (editor.kind === 'topics') {
      if (editor.mode === 'new') setString('id', src.id)
      for (const key of ['title', 'when', 'stance', 'sample']) setString(key, src[key])
      if (Array.isArray(src.details)) draft.detailsText = src.details.map(String).join('\n')
      else setString('detailsText', src.detailsText)
      if (Array.isArray(src.hooks)) draft.hooksText = src.hooks.map(String).join('\n')
      else setString('hooksText', src.hooksText)
      if (Array.isArray(src.slots)) draft.slotsText = src.slots.map(String).join(',')
      else setString('slotsText', src.slotsText)
      if (Array.isArray(src.seasons)) draft.seasonsText = src.seasons.map(String).join(',')
      else setString('seasonsText', src.seasonsText)
      if (typeof src.requiresChatMention === 'boolean') {
        draft.requiresChatMention = src.requiresChatMention
      }
    } else if (editor.kind === 'lifeCards') {
      if (editor.mode === 'new') setString('id', src.id)
      for (const key of ['activity', 'mood', 'goal', 'hook']) setString(key, src[key])
      if (Array.isArray(src.slots)) draft.slotsText = src.slots.map(String).join(',')
      else setString('slotsText', src.slotsText)
      if (typeof src.minStage === 'number') draft.minStage = src.minStage
      if (typeof src.weight === 'number') draft.weight = src.weight
    } else {
      setString('group', src.group)
      setString('text', src.text)
    }
    contentHint.value = '已从 JSON 应用到表单，点「保存」才会写入'
    syncContentEditorJson()
  } catch (e) {
    contentEditorError.value = (e as Error)?.message || 'JSON 解析失败'
  }
}

async function saveContentEditor(): Promise<void> {
  const editor = contentEditor.value
  if (!editor) return
  contentEditorVisible.value = false
  await runContent(async () => {
    const item = buildContentItem(editor)
    const saved = await window.api.character.contentLibrary.upsert(editor.kind, item)
    // 台词没有稳定 id：先确保新句写入，再删旧句；upsert 失败时旧句不会丢
    if (
      editor.kind === 'lines' &&
      editor.original &&
      (editor.original.group !== String(item.group) || editor.original.text !== String(item.text))
    ) {
      await window.api.character.contentLibrary.remove('lines', editor.original.key)
    }
    contentHint.value =
      editor.mode === 'copy'
        ? '已保存为你的版本（会覆盖同 id 内置项）'
        : '已保存'
    await refreshContent()
    showToast(
      saved && (saved as { added?: boolean }).added === false ? '内容已更新' : '内容已保存'
    )
  })
}

async function setContentDisabled(kind: ContentTab, key: string, disabled: boolean): Promise<void> {
  await runContent(async () => {
    await window.api.character.contentLibrary.disable(kind, key, disabled)
    contentHint.value = disabled ? '已停用该内置项（可随时恢复）' : '已恢复该内置项'
    await refreshContent()
    showToast(disabled ? '已停用' : '已恢复')
  })
}

function removeContentItem(kind: ContentTab, key: string): void {
  askConfirm(
    {
      title: '删除我的内容',
      message:
        kind === 'lines'
          ? '只删除你自己添加的这句台词，内置句不受影响。确定删除？'
          : '只删除你自己添加的这张卡；若是同 id 覆盖了内置，删除后会回落到内置版本。确定删除？',
      confirmText: '删除'
    },
    () =>
      runContent(async () => {
        const changed = await window.api.character.contentLibrary.remove(kind, key)
        if (!changed) throw new Error('该内容不存在或属于内置只读项')
        contentHint.value = '已删除我的内容'
        await refreshContent()
        showToast('已删除')
      })
  )
}

function restoreContentKind(): void {
  askConfirm(
    {
      title: `恢复内置${contentTabLabel.value}`,
      message: `将清除「${contentTabLabel.value}」里所有「停用内置项」的标记，恢复后内置内容会重新参与主动消息。确定恢复？`,
      confirmText: '恢复'
    },
    () =>
      runContent(async () => {
        await window.api.character.contentLibrary.restore(contentTab.value)
        contentHint.value = `已恢复内置${contentTabLabel.value}`
        await refreshContent()
        showToast('已恢复内置内容')
      })
  )
}

async function runContent(fn: () => Promise<void>): Promise<void> {
  contentBusy.value = true
  error.value = ''
  try {
    await fn()
  } catch (e) {
    error.value = (e as Error)?.message || '语料操作失败'
  } finally {
    contentBusy.value = false
  }
}

function pickTopicsFile(): void {
  contentHint.value = ''
  topicsFileInput.value?.click()
}

function pickLinesFile(): void {
  contentHint.value = ''
  linesFileInput.value?.click()
}

/** 渲染端只做体积/JSON 预检；结构、白名单、上限校验在宿主 contentStore */
async function parsePickedJson(event: Event): Promise<unknown | null> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return null
  if (file.size > 16 * 1024 * 1024) {
    error.value = '语料文件过大（上限 16MB）'
    return null
  }
  try {
    return JSON.parse(await file.text())
  } catch {
    error.value = '语料文件不是合法 JSON'
    return null
  }
}

async function onTopicsFilePicked(event: Event): Promise<void> {
  const raw = await parsePickedJson(event)
  if (!raw) return
  askConfirm(
    {
      title: '导入话题语料',
      message:
        '同 id 话题会接管内置卡（删除你的版本后回落内置）。语料会成为她主动发起的话题：' +
        '请只导入你信任的来源。确定导入？',
      confirmText: '导入'
    },
    () =>
      runContent(async () => {
        const result = await window.api.character.content.importTopics(raw)
        contentHint.value = `新增 ${result.added} 张、更新 ${result.updated} 张，共 ${result.total} 张自定义话题`
        await refreshContent()
        showToast('话题语料已导入')
      })
  )
}

async function onLinesFilePicked(event: Event): Promise<void> {
  const raw = await parsePickedJson(event)
  if (!raw) return
  askConfirm(
    {
      title: '导入台词语料',
      message:
        '台词按组追加到同名内置组（内置句保留、重复句自动去重），新组单独建立。' +
        '语料会成为她主动消息与兜底回复：请只导入你信任的来源。确定导入？',
      confirmText: '导入'
    },
    () =>
      runContent(async () => {
        const result = await window.api.character.content.importLines(raw)
        contentHint.value =
          `新增 ${result.groupsAdded} 个组、${result.linesAdded} 句，用户台词共 ${result.totalLines} 句`
        await refreshContent()
        showToast('台词语料已导入')
      })
  )
}

function removeTopic(id: string): void {
  askConfirm(
    {
      title: '删除自定义话题',
      message: '删除后若该 id 接管了内置卡，会回落到内置版本；纯自定义卡直接移除。确定删除？',
      confirmText: '删除'
    },
    () =>
      runContent(async () => {
        const changed = await window.api.character.content.deleteTopic(id)
        if (!changed) throw new Error('该话题不存在或为内置只读卡')
        contentHint.value = '已删除自定义话题'
        await refreshContent()
        showToast('话题已删除')
      })
  )
}

function removeLine(group: string, index: number): void {
  askConfirm(
    {
      title: '删除自定义台词',
      message: `删除台词组「${group}」里的这句自定义台词（内置句不受影响）。确定删除？`,
      confirmText: '删除'
    },
    () =>
      runContent(async () => {
        const changed = await window.api.character.content.deleteLine(group, index)
        if (!changed) throw new Error('该台词不存在或已被删除')
        contentHint.value = '已删除自定义台词'
        await refreshContent()
        showToast('台词已删除')
      })
  )
}

function resetAllContent(): void {
  const topics = contentOverview.value?.userTopicCount ?? 0
  const lines = contentOverview.value?.userLineCount ?? 0
  askConfirm(
    {
      title: '清空我的语料',
      message: `将删除全部自定义话题（${topics} 张）与自定义台词（${lines} 句），内置语料不受影响。确定清空？`,
      confirmText: '清空'
    },
    () =>
      runContent(async () => {
        const result = await window.api.character.content.reset('all')
        contentHint.value = `已清空自定义语料（话题 ${result.topics} 张、台词 ${result.lines} 句）`
        await refreshContent()
        showToast('我的语料已清空')
      })
  )
}

async function exportContentDeck(): Promise<void> {
  await runContent(async () => {
    const deck = await window.api.character.content.exportMerged()
    const blob = new Blob([JSON.stringify(deck, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `fish-content-${new Date().toISOString().slice(0, 10)}.json`
    anchor.click()
    URL.revokeObjectURL(url)
    showToast('当前语料已导出')
  })
}

async function run(fn: () => Promise<void>): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    await fn()
  } catch (e) {
    error.value = (e as Error)?.message || '操作失败'
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
/* 页面骨架/卡片/按钮/表单吃全局类（page-container/card/btn 修饰符/form 控件），
   这里只保留大肥鱼页独有的布局类，颜色/圆角/字号一律引 token（规范 docs/ui-style-guide.md） */
.stat-grid > div {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: var(--text-sm);
}
/* 卡片垂直节奏：标题 12px 下间距；相邻 hint 不再重复加距；卡片末尾不留 row 尾距 */
h3 {
  margin: 0 0 var(--space-3);
}
h3 + .hint {
  margin-top: 0;
}
.hint + .row {
  margin-top: var(--space-3);
}
.row:last-child {
  margin-bottom: 0;
}
.k {
  color: var(--text-secondary);
}
.v {
  color: var(--text-primary);
}
.row {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  margin-bottom: var(--space-2);
}
/* 操作栏统一 12px 上间距；底部交给卡片 padding，避免和下方 hint/steps 的 margin 叠加 */
.actions-row {
  flex-wrap: wrap;
  margin: var(--space-3) 0 0;
}
/* 渠道列表不能复用 .row：scoped .row 的 align-items:center 会压掉全局 items-start，
   导致整列渠道被水平居中（2026-11 样式迁移实测） */
.channel-list {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  margin: var(--space-3) 0 0;
}
.lab {
  width: 120px;
  flex: 0 0 120px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
.hint {
  margin: var(--space-3) 0 0;
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.life-doc {
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--bg-base);
  color: var(--text-primary);
  font-size: var(--text-xs);
  line-height: var(--leading-relaxed);
  white-space: pre-wrap;
  word-break: break-word;
}
.check-row {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  font-size: var(--text-sm);
  color: var(--text-primary);
}
.check-row input {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
}
.steps {
  margin: var(--space-3) 0 0;
  padding: 0;
  list-style: none;
  font-size: var(--text-xs);
}
.steps li {
  display: flex;
  gap: var(--space-2);
  padding: var(--space-1) 0;
  color: var(--text-primary);
}
.steps li.bad .dot,
.steps li.bad .detail {
  color: var(--danger);
}
.steps .dot {
  width: 14px;
  color: var(--success);
}
.steps .name {
  flex: 0 0 240px;
  color: var(--text-secondary);
}
.steps .detail {
  flex: 1;
  word-break: break-all;
}
.chat-log {
  max-height: 320px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}
.msg {
  display: flex;
  gap: var(--space-2);
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
}
.msg .who {
  flex: 0 0 34px;
  color: var(--text-secondary);
}
.msg.user .text {
  color: var(--text-primary);
}
.msg.assistant .text {
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}
.cursor {
  animation: blink 1s step-end infinite;
}
@keyframes blink {
  50% {
    opacity: 0;
  }
}
.memo-editor {
  margin: var(--space-3) 0;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.memo-text {
  width: 100%;
  margin-top: var(--space-2);
  padding: var(--space-2);
  background: transparent;
  color: inherit;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font: inherit;
  resize: vertical;
}
.memo-title { margin: var(--space-4) 0 var(--space-2); font-size: var(--text-sm); }
.memo-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
.memo-item { display: flex; align-items: center; gap: var(--space-3); }
.memo-item .hint { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: 0; }
.memo-readonly { white-space: pre-wrap; max-height: 240px; overflow: auto; margin: var(--space-2) 0 0; }

/* 内容管理：tab、停用态置灰；编辑弹窗用 lg + 两列表单，标签在控件上方不横挤 */
.content-tabs { margin: var(--space-2) 0 var(--space-3); gap: var(--space-2); }
/* 停用置灰只压文字/徽标，不压行内动作按钮——否则「恢复」本身的对比度也会被 55% 透明度拖低 */
.corpus-disabled .corpus-name,
.corpus-disabled .corpus-meta,
.corpus-disabled .corpus-line,
.corpus-disabled .badge {
  opacity: 0.55;
}
.content-editor {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3) var(--space-4);
}
.content-editor .full { grid-column: 1 / -1; }
.content-editor .form-group { min-width: 0; }
.content-check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
.content-json {
  padding: var(--space-3);
  background: var(--surface-1);
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-sm);
}
.content-json .form-textarea { margin-top: var(--space-2); }
.content-json .row { margin-top: var(--space-2); }

/* 归档预览：四类目标勾选；disabled 行置灰但仍展示落点说明 */
.archive-preview { display: flex; flex-direction: column; gap: var(--space-2); max-height: 50vh; overflow: auto; }
.archive-target { display: flex; align-items: flex-start; gap: var(--space-2); font-size: var(--text-sm); line-height: 1.4; }
.archive-target.disabled { opacity: 0.5; }
.archive-target input { margin-top: 2px; flex: 0 0 auto; }

/* 主动消息语料库：内置/我的两来源列表，徽标复用全局 .badge，删除钮复用 .btn-sm.btn-danger */
.corpus-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-2); }
.corpus-item { display: flex; align-items: center; gap: var(--space-3); }
.corpus-group { margin: var(--space-3) 0 0; }
.corpus-group-head { display: flex; align-items: center; gap: var(--space-3); margin-bottom: var(--space-2); }
.corpus-name { font-size: var(--text-sm); font-weight: 500; color: var(--text-primary); flex: 0 0 auto; }
.corpus-meta {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.corpus-line {
  font-size: var(--text-sm);
  color: var(--text-primary);
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.corpus-locked { font-size: var(--text-xs); color: var(--text-muted); flex: 0 0 auto; }

.pet-preview {
  width: 160px;
  height: 176px;
  margin: var(--space-2) auto;
  display: flex;
  align-items: center;
  justify-content: center;
}
.pet-preview-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.usage-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  list-style: none;
  padding: 0;
  margin: 0;
}

.usage-item {
  padding: 2px 8px;
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-sm);
  background: var(--surface-1);
}

.sticker-list {
  list-style: none;
  margin: var(--space-3) 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.sticker-item {
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-base);
}
.sticker-thumb {
  flex: 0 0 72px;
  width: 72px;
  height: 72px;
  border-radius: var(--radius-sm);
  object-fit: contain;
  background: var(--bg-surface);
}
.sticker-thumb-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--text-title);
  opacity: 0.6;
}
.sticker-body {
  flex: 1 1 auto;
  min-width: 0;
}
.sticker-body .row {
  margin-bottom: var(--space-2);
}
.sticker-name {
  max-width: 220px;
}
.appearance-pack {
  margin-top: var(--space-4);
}
.pet-pack-panel {
  border-top: 1px solid var(--border-muted);
  padding-top: var(--space-3);
}
.pet-pack-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
.pet-pack-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-base);
}
.appearance-grid {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin-top: var(--space-2);
}
.appearance-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  width: 96px;
}
.appearance-thumb {
  width: 72px;
  height: 72px;
  object-fit: contain;
  border-radius: var(--radius-sm);
}
.appearance-art {
  width: 72px;
  height: 72px;
}
.appearance-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px dashed var(--border-muted);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: var(--text-xs);
}
.appearance-label {
  font-size: var(--text-sm);
}
.chat-sticker {
  display: block;
  max-width: 140px;
  max-height: 140px;
  margin: 4px 0;
  border-radius: var(--radius-sm);
}
</style>
