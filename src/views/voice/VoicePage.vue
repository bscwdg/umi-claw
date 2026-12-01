<template>
  <div class="page-container">
    <header class="page-head">
      <div>
        <h1>🔊 语音设置</h1>
        <p class="page-sub">预设音色与授权克隆音色共用一套本地缓存、预算和 Key 管理。</p>
      </div>
      <span class="state-pill" :class="{ ready: settings?.hasTtsKey }">
        {{ settings?.hasTtsKey ? '预设 TTS 已配置' : '预设 TTS 未配置' }}
      </span>
      <button v-if="currentJobId" class="btn" @click="cancelSpeak">
        取消合成 {{ progressDone }}/{{ progressTotal }}
      </button>
    </header>

    <nav class="tabs">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        class="tab"
        :class="{ active: activeTab === tab.id }"
        @click="activeTab = tab.id"
      >
        {{ tab.label }}
      </button>
    </nav>

    <div v-if="error" class="notice notice-error">
      <span>{{ error }}</span>
      <button class="btn btn-icon btn-sm btn-ghost" type="button" title="关闭" aria-label="关闭" @click="showError('')">✕</button>
    </div>
    <div v-else-if="notice" class="notice">
      <span>{{ notice }}</span>
      <button class="btn btn-icon btn-sm btn-ghost" type="button" title="关闭" aria-label="关闭" @click="dismissNotice">✕</button>
    </div>

    <section v-if="activeTab === 'overview'" class="tab-panel">
      <div class="stats-grid">
        <article class="card stat-card">
          <span class="stat-label">Agent Plan TTS Key</span>
          <strong>{{ settings?.hasTtsKey ? settings.ttsKeyTail : '未配置' }}</strong>
          <span class="stat-hint">负责精选音色合成</span>
        </article>
        <article class="card stat-card">
          <span class="stat-label">语音服务 Key</span>
          <strong>{{ settings?.hasCloneKey ? settings.cloneKeyTail : '未配置' }}</strong>
          <span class="stat-hint">负责克隆管理和克隆音色合成</span>
        </article>
        <article class="card stat-card">
          <span class="stat-label">今日字符 / 请求</span>
          <strong>{{ budget?.chars ?? 0 }} / {{ budget?.requests ?? 0 }}</strong>
          <span class="stat-hint">
            {{ settings?.dailyCharLimit ? `上限 ${settings.dailyCharLimit}` : '当前不限字符' }}
          </span>
        </article>
        <article class="card stat-card">
          <span class="stat-label">默认音色</span>
          <strong>{{ selectedVoice?.name ?? '未加载' }}</strong>
          <span class="stat-hint">{{ selectedVoice?.scene ?? '' }}</span>
        </article>
      </div>

      <article class="card">
        <div class="section-head">
          <div>
            <h2>快捷试听</h2>
            <p>试听会使用默认音色，并计入字符统计。</p>
          </div>
          <button class="btn btn-primary" :disabled="busy || !settings?.hasTtsKey" @click="previewText">
            {{ busy ? '合成中…' : '播放试听' }}
          </button>
        </div>
        <textarea
          v-model="quickText"
          class="form-input text-area"
          maxlength="800"
          placeholder="输入要朗读的短句"
        />
      </article>

      <article class="card">
        <div class="section-head">
          <div>
            <h2>调用边界</h2>
            <p>主进程按音色类型自动选路，页面不直接接触 Key。</p>
          </div>
        </div>
        <div class="route-grid">
          <div>
            <span>精选音色</span>
            <code>/api/v3/plan/tts/unidirectional</code>
            <small>Agent Plan Key · seed-tts-2.0</small>
          </div>
          <div>
            <span>克隆音色</span>
            <code>/api/v3/tts/unidirectional</code>
            <small>语音服务 Key · seed-icl-2.0</small>
          </div>
        </div>
      </article>
    </section>

    <section v-else-if="activeTab === 'keys'" class="tab-panel">
      <div v-if="settings && !settings.encryptionAvailable" class="notice notice-error">
        系统安全存储不可用，API Key 无法持久化。请检查系统凭据服务后重试。
      </div>

      <article class="card key-card">
        <div class="section-head">
          <div>
            <h2>Agent Plan TTS Key</h2>
            <p>用于精选音色，走 Agent Plan 语音接口。</p>
          </div>
          <span class="key-state">{{ settings?.hasTtsKey ? settings.ttsKeyTail : '未保存' }}</span>
        </div>
        <div class="key-row">
          <input
            v-model="ttsKeyInput"
            class="form-input"
            type="password"
            autocomplete="off"
            placeholder="输入后保存，明文不会回传到页面"
          />
          <button class="btn btn-primary" :disabled="busy || !ttsKeyInput.trim()" @click="saveKey('tts')">保存</button>
          <button class="btn" :disabled="busy || !settings?.hasTtsKey" @click="testKey('tts')">测试</button>
          <button class="btn btn-danger" :disabled="busy || !settings?.hasTtsKey" @click="clearKey('tts')">清除</button>
        </div>
      </article>

      <article class="card key-card">
        <div class="section-head">
          <div>
            <h2>语音服务 Key</h2>
            <p>用于克隆管理和克隆音色合成，不能复用 Agent Plan Key。</p>
          </div>
          <span class="key-state">{{ settings?.hasCloneKey ? settings.cloneKeyTail : '未保存' }}</span>
        </div>
        <div class="key-row">
          <input
            v-model="cloneKeyInput"
            class="form-input"
            type="password"
            autocomplete="off"
            placeholder="输入语音控制台 API Key"
          />
          <button class="btn btn-primary" :disabled="busy || !cloneKeyInput.trim()" @click="saveKey('clone')">保存</button>
          <button class="btn" :disabled="busy || !settings?.hasCloneKey" @click="testKey('clone')">测试</button>
          <button class="btn btn-danger" :disabled="busy || !settings?.hasCloneKey" @click="clearKey('clone')">清除</button>
        </div>
      </article>

      <article class="card">
        <div class="section-head">
          <div>
            <h2>接口与模型（高级）</h2>
            <p>升级模型只改 Resource 即可，不必等发版；接口域名固定为火山官方，避免 Key 被发到别处。</p>
          </div>
          <button class="btn btn-sm" :disabled="busy" @click="resetAdvanced">恢复默认</button>
        </div>

        <div class="advanced-form">
          <div class="form-group">
            <label class="form-label">预设 TTS 接口</label>
            <input v-model="advancedForm.ttsEndpoint" class="form-input" :placeholder="VOICE_DEFAULTS.ttsEndpoint" />
          </div>
          <div class="form-group">
            <label class="form-label">预设 Resource</label>
            <input v-model="advancedForm.ttsResourceId" class="form-input" list="presetResourceList" :placeholder="VOICE_DEFAULTS.ttsResourceId" />
            <datalist id="presetResourceList">
              <option v-for="opt in VOICE_RESOURCE_SUGGESTIONS.preset" :key="opt" :value="opt" />
            </datalist>
          </div>
          <div class="form-group">
            <label class="form-label">克隆音色合成接口</label>
            <input v-model="advancedForm.cloneEndpoint" class="form-input" :placeholder="VOICE_DEFAULTS.cloneEndpoint" />
          </div>
          <div class="form-group">
            <label class="form-label">克隆 Resource</label>
            <input v-model="advancedForm.cloneResourceId" class="form-input" list="cloneResourceList" :placeholder="VOICE_DEFAULTS.cloneResourceId" />
            <datalist id="cloneResourceList">
              <option v-for="opt in VOICE_RESOURCE_SUGGESTIONS.cloned" :key="opt" :value="opt" />
            </datalist>
          </div>
          <div class="form-group">
            <label class="form-label">克隆训练接口（voice_clone）</label>
            <input v-model="advancedForm.cloneTrainEndpoint" class="form-input" :placeholder="VOICE_DEFAULTS.cloneTrainEndpoint" />
            <p class="field-hint">上传样本、训练音色。只需 X-Api-Key，不带 Resource。</p>
          </div>
          <div class="form-group">
            <label class="form-label">克隆状态查询接口（get_voice）</label>
            <input v-model="advancedForm.cloneStatusEndpoint" class="form-input" :placeholder="VOICE_DEFAULTS.cloneStatusEndpoint" />
            <p class="field-hint">轮询训练进度、取试听地址。只需 X-Api-Key。</p>
          </div>
        </div>

        <p class="field-hint">
          接口只接受 https + openspeech.bytedance.com 的 /api/v3/ 路径；Resource 是计费与效果版本，切换后试听与合成立即生效。
          改动会与「音色」页的保存互不影响。
        </p>
        <div class="actions">
          <button class="btn btn-primary" :disabled="busy || !advancedDirty" @click="saveAdvanced">保存接口与模型</button>
        </div>
      </article>
    </section>

    <section v-else-if="activeTab === 'voices'" class="tab-panel">
      <article class="card">
        <div class="section-head">
          <div>
            <h2>精选音色</h2>
            <p>只展示随应用归档的精选子集，不拉取供应商全量音色。</p>
          </div>
          <button class="btn btn-primary" :disabled="busy || !settings?.hasTtsKey" @click="previewText">
            试听当前音色
          </button>
        </div>

        <div class="voice-form">
          <div class="form-group">
            <label class="form-label">音色</label>
            <select v-model="voiceForm.defaultSpeaker" class="form-input">
              <!-- 当前值不在任何分组里（如已删除的克隆音色）：保留回显，避免下拉显示空白 -->
              <option
                v-if="voiceForm.defaultSpeaker && !selectableSpeakers.includes(voiceForm.defaultSpeaker)"
                :value="voiceForm.defaultSpeaker"
              >
                （不可用）{{ voiceForm.defaultSpeaker }}
              </option>
              <optgroup v-if="activatedClones.length" label="克隆音色">
                <option v-for="clone in activatedClones" :key="clone.speakerId" :value="clone.speakerId">
                  {{ clone.displayName }} · 克隆
                </option>
              </optgroup>
              <optgroup label="预设音色">
                <option v-for="voice in catalog?.voices ?? []" :key="voice.voiceType" :value="voice.voiceType">
                  {{ voice.name }} · {{ voice.scene }}
                </option>
              </optgroup>
            </select>
            <p class="field-hint">{{ selectedVoice?.languageSummary }}</p>
          </div>
          <div class="form-group">
            <label class="form-label">语速 {{ voiceForm.speedRatio.toFixed(2) }}</label>
            <input v-model.number="voiceForm.speedRatio" class="range" type="range" min="0.2" max="3" step="0.05" />
          </div>
          <div class="form-group">
            <label class="form-label">情绪（可选）</label>
            <select
              v-model="voiceForm.emotion"
              class="form-input"
              :disabled="!isPresetSelected"
            >
              <option value="">不指定（用音色默认）</option>
              <optgroup v-for="group in EMOTION_GROUPS" :key="group.label" :label="group.label">
                <option v-for="item in group.options" :key="item.value" :value="item.value">
                  {{ item.label }}（{{ item.value }}）
                </option>
              </optgroup>
            </select>
            <p class="field-hint" v-if="!isPresetSelected">
              克隆音色不支持情绪，只使用你提供的样本自身音色（官方限制）。
            </p>
            <p class="field-hint" v-else>
              官方取值分中/英文两组，仅部分音色支持且范围不同；以语音指令方式下发。
            </p>
          </div>
          <div class="form-group">
            <label class="form-label">自动朗读</label>
            <select v-model="voiceForm.autoSpeak" class="form-input">
              <option value="off">关闭</option>
              <option value="tagged">仅标记事件</option>
              <option value="always">所有短提示</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">对话内语音（OpenClaw）</label>
            <select v-model="voiceForm.conversationTts" class="form-input">
              <option value="off">关闭</option>
              <option value="tagged">仅在回复里带语音标记时</option>
              <option value="inbound">只在你发语音时回语音</option>
              <option value="always">每条回复都发语音</option>
            </select>
            <p class="field-hint">
              走 OpenClaw 自带的语音通道；改完需重启网关生效（密钥只走环境变量，不写进配置文件）。
            </p>
          </div>
          <div class="form-group">
            <label class="form-label">对话内语音通道</label>
            <div class="radio-group" role="radiogroup" aria-label="对话内语音通道">
              <label class="radio-item">
                <input v-model="voiceForm.conversationChannel" type="radio" value="auto" />
                <span>自动（按已配置可用列表顺序选，失败自动切下一个）</span>
              </label>
              <label class="radio-item">
                <input
                  v-model="voiceForm.conversationChannel"
                  type="radio"
                  value="local-external"
                />
                <span>本地 TTS 实例（17493 等自建服务）</span>
              </label>
              <label class="radio-item">
                <input
                  v-model="voiceForm.conversationChannel"
                  type="radio"
                  value="volcengine"
                />
                <span>火山标准接口（语音控制台 Key）</span>
              </label>
              <label class="radio-item">
                <input v-model="voiceForm.conversationChannel" type="radio" value="bridge" />
                <span>火山本地桥接（Agent Plan Key）</span>
              </label>
            </div>
            <div
              v-if="voiceForm.conversationChannel === 'local-external'"
              class="radio-group radio-sub"
            >
              <span class="radio-sub-label">失败保底</span>
              <label class="radio-item">
                <input
                  v-model="voiceForm.conversationFallback"
                  type="radio"
                  value="volcengine"
                />
                <span>降级火山标准接口（推荐）</span>
              </label>
              <label class="radio-item">
                <input
                  v-model="voiceForm.conversationFallback"
                  type="radio"
                  value="fail"
                />
                <span>不降级，直接报错</span>
              </label>
            </div>
            <p class="field-hint">{{ openclawStatusText }}</p>
            <div class="actions">
              <button class="btn btn-sm" :disabled="busy" @click="testOpenClaw">
                测试通道
              </button>
              <button class="btn btn-sm" :disabled="busy" @click="restartOpenClaw">
                重启网关
              </button>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">应用内朗读路由</label>
            <select v-model="voiceForm.speakRoute" class="form-input">
              <option value="cloud">火山云</option>
              <option value="external">本地 TTS</option>
              <option value="auto">自动（本地不可用回落云端）</option>
            </select>
            <p class="field-hint">
              {{
                voiceForm.speakRoute === 'cloud'
                  ? '应用内提醒、试听和角色短句都使用火山云。'
                  : voiceForm.speakRoute === 'external'
                    ? '只使用选中的本地实例；失败直接报错，不偷偷回落。'
                    : '优先使用本地实例；缺失或冷却时自动回落火山云。'
              }}
            </p>
          </div>
          <div
            class="form-group"
            v-if="
              voiceForm.speakRoute !== 'cloud' ||
              voiceForm.conversationChannel === 'local-external'
            "
          >
            <label class="form-label">本地 TTS 实例</label>
            <select v-model="voiceForm.externalProviderId" class="form-input">
              <option value="">未选择</option>
              <option v-for="item in externalServices" :key="item.id" :value="item.id">
                {{ item.label }}{{ item.available ? '' : '（冷却中）' }}
              </option>
            </select>
            <p class="field-hint" v-if="selectedExternalService">
              {{ selectedExternalService.baseUrl }} · {{ selectedExternalService.model }} ·
              音色 {{ selectedExternalService.voice }}
            </p>
            <p class="field-hint" v-else>请先在下方「本地 TTS 服务」中添加并选择实例。</p>
            <p class="field-hint" v-if="voiceForm.conversationChannel === 'local-external'">
              地址/音色改动即时生效；切换实例或改 API Key 后需重启网关，否则旧 Key 会发往新实例。
            </p>
          </div>
          <div class="form-group">
            <label class="form-label">复刻模型（仅克隆音色）</label>
            <select
              v-model="voiceForm.cloneModel"
              class="form-input"
              :disabled="!isCloneSelected"
            >
              <option value="seed-tts-2.0-standard">标准版 seed-tts-2.0-standard</option>
              <option value="seed-tts-2.0-expressive">表现力增强版 seed-tts-2.0-expressive</option>
            </select>
            <p class="field-hint" v-if="isCloneSelected">
              官方只有这两个枚举。选定后不再支持语音指令（context_texts），情感风格由你训练时提供的样本音频决定；
              表现力增强版更适合需要情绪起伏的场景。
            </p>
            <p class="field-hint" v-else>只有选中克隆音色时才可设置（预设音色不传 model）。</p>
          </div>
        </div>

        <div class="actions">
          <button class="btn btn-primary" :disabled="busy" @click="saveVoiceSettings">保存语音设置</button>
        </div>
      </article>

      <article class="card">
        <div class="section-head">
          <div>
            <h2>语音转文字（入站 STT）</h2>
            <p>
              收到语音消息时转成文字（所有渠道共用）。豆包 ASR 2.0 单向流式；与上面的 TTS 复用同一把火山 Key。
            </p>
          </div>
        </div>
        <label class="check-row">
          <input v-model="sttForm.enabled" type="checkbox" />
          <span>开启入站语音转文字</span>
        </label>
        <div class="form-group">
          <label class="form-label">STT 接口（wss）</label>
          <input v-model="sttForm.endpoint" class="form-input" :placeholder="VOICE_DEFAULTS.sttEndpoint" />
        </div>
        <div class="form-group">
          <label class="form-label">STT Resource</label>
          <input v-model="sttForm.resourceId" class="form-input" :placeholder="VOICE_DEFAULTS.sttResourceId" />
        </div>
        <p class="field-hint">
          {{
            settings?.sttReady
              ? '已就绪：Key 已配置，角色收到语音条会转文字。'
              : settings?.sttEnabled
                ? '尚未就绪：先在上方保存语音 Key，保存后自动生效。'
                : '当前关闭：打开上方开关并保存后才会转写。'
          }}
          单条音频 ≤2MB（约 65 秒）；失败会诚实回「没听清」，不假装听懂；域名固定为火山官方，避免 Key 外发。
        </p>
        <div class="actions">
          <button class="btn btn-primary" :disabled="busy" @click="saveSttSettings">保存 STT 设置</button>
        </div>
      </article>

      <article class="card">
        <div class="section-head">
          <div>
            <h2>本地 TTS 服务</h2>
            <p>
              接入本机或局域网里自部署的 OpenAI Audio Speech 兼容服务。应用只保存连接信息，
              不安装、不启动、不更新远端或本机 TTS。
            </p>
          </div>
          <div class="head-actions">
            <button class="btn" :disabled="busy" @click="openExternalForm()">
              添加本地服务
            </button>
          </div>
        </div>

        <p v-if="externalStatus" class="external-status" :class="externalStatus.kind">
          {{ externalStatus.text }}
        </p>

        <div
          v-if="externalFormOpen"
          class="external-form"
          @input="clearExternalFormMessages"
          @change="clearExternalFormMessages"
        >
          <div class="form-group">
            <label class="form-label">实例名称 *</label>
            <input
              v-model="externalForm.label"
              class="form-input"
              maxlength="80"
              placeholder="例如：局域网 TTS"
            />
          </div>
          <div class="form-group">
            <label class="form-label">服务地址 *</label>
            <input
              v-model="externalForm.baseUrl"
              class="form-input"
              @input="staleExternalProfiles"
              placeholder="http://192.168.1.20:7860"
            />
            <p class="field-hint">
              填主机和端口即可（会自动补 http:// 与 /v1）；只支持 http/https。
              <span v-if="externalEditingId">修改服务地址会自动清除原 Key。</span>
            </p>
          </div>
          <div class="form-group external-form-wide">
            <label class="form-label">音色查询接口（可空）</label>
            <div class="profiles-query-row">
              <input
                v-model="externalForm.profilesPath"
                class="form-input"
                maxlength="512"
                @input="staleExternalProfiles"
                placeholder="留空默认 {服务根地址}/profiles；可填 /profiles 或完整 http(s) 地址"
              />
              <button
                class="btn"
                type="button"
                :disabled="busy || externalProfilesQuerying || !externalForm.baseUrl.trim()"
                @click="queryExternalProfiles"
              >
                {{ externalProfilesQuerying ? '查询中…' : '查询音色' }}
              </button>
            </div>
            <p class="field-hint">
              换模型服务时改成它的音色列表地址即可；不查询也能在「音色」里手填。
              跨主机查询不会发送该实例的 API Key。
              注意跨主机地址只用于查询音色，实际合成仍发往上面的服务地址。
            </p>
            <p v-if="externalProfilesError" class="external-form-error">{{ externalProfilesError }}</p>
            <div v-if="externalProfiles.length" class="profiles-result">
              <p class="profiles-result-head">
                查询到 {{ externalProfiles.length }} 个音色<span v-if="externalProfilesSource">（{{ externalProfilesSource }}）</span>，点击可用音色直接填入
              </p>
              <div class="profiles-grid">
                <button
                  v-for="(profile, profileIndex) in externalProfiles"
                  :key="`${profile.id}-${profileIndex}`"
                  type="button"
                  class="profile-chip"
                  :class="{ disabled: !profile.usable, picked: externalForm.voice === profile.id }"
                  :disabled="!profile.usable"
                  :title="profile.usable ? `使用音色 ${profile.name}` : profile.unavailableReason"
                  @click="pickExternalProfile(profile)"
                >
                  <span class="profile-name">{{ profile.name }}</span>
                  <span class="profile-meta">
                    {{ voiceTypeLabel(profile.voiceType) }}<template v-if="profile.language"> · {{ profile.language }}</template>
                  </span>
                  <span v-if="!profile.usable" class="profile-unusable">{{ profile.unavailableReason }}</span>
                </button>
              </div>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">模型名 *</label>
            <input
              v-model="externalForm.model"
              class="form-input"
              maxlength="256"
              placeholder="服务要求的 model 字段，例如 tts-1 / qwen3-tts"
            />
          </div>
          <div class="form-group">
            <label class="form-label">音色 *</label>
            <input
              v-model="externalForm.voice"
              class="form-input"
              maxlength="256"
              placeholder="服务支持的 voice 名称"
            />
            <p class="field-hint">
              Voicebox 原生服务（如 17493）：模型名可填 voicebox，音色填 /profiles 里的 name 或 id；
              仅在 OpenAI 接口 404/405 时自动改走 /generate/stream，原生固定返回 WAV、语速/响应格式不生效。
            </p>
          </div>
          <div class="form-group">
            <label class="form-label">响应格式</label>
            <select v-model="externalForm.responseFormat" class="form-input">
              <option value="mp3">mp3</option>
              <option value="wav">wav</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">API Key（可空）</label>
            <input
              v-model="externalForm.apiKey"
              class="form-input"
              type="password"
              :disabled="externalForm.clearKey"
              :placeholder="externalEditingId ? '留空则保持原 Key' : '本地服务通常可留空'"
            />
            <p class="field-hint">Key 单独加密保存，不会写入实例 JSON，也不会复用火山云 Key。</p>
            <label v-if="externalEditingId" class="field-hint">
              <input v-model="externalForm.clearKey" type="checkbox" />
              清除该实例已保存的 Key
            </label>
            <p class="field-hint">
              合成文本会发送到上面填写的服务地址；请只接入你信任的本机或局域网服务。
            </p>
            <p v-if="externalHttpKeyRisk" class="field-hint warning">
              HTTP 不加密，当前配置的 API Key 会以明文传输。请改用 HTTPS，或只在不敏感的局域网环境中使用。
            </p>
          </div>
          <p v-if="externalFormNotice" class="external-form-result" :class="externalFormNoticeKind">{{ externalFormNotice }}</p>
          <p v-if="externalFormError" class="external-form-error">{{ externalFormError }}</p>
          <div class="form-group external-form-actions">
            <button class="btn" :disabled="busy || externalDraftProbing" @click="closeExternalForm">
              取消
            </button>
            <button
              class="btn"
              :disabled="busy || externalDraftProbing"
              @click="probeExternalDraft"
            >
              {{ externalDraftProbing ? '测试中…' : '测试连接' }}
            </button>
            <button
              class="btn btn-primary"
              :disabled="busy || externalDraftProbing"
              @click="saveExternalService"
            >
              保存实例
            </button>
          </div>
        </div>

        <div v-if="!externalServices.length" class="empty-clone">
          暂无本地 TTS 实例。可填写本机或局域网里 OpenAI Audio Speech 兼容服务的地址接入。
        </div>
        <div v-else class="external-list">
          <div v-for="item in externalServices" :key="item.id" class="external-row">
            <div class="clone-main">
              <div class="clone-title">
                <strong>{{ item.label }}</strong>
                <span class="clone-status" :class="item.available ? 'active' : 'failed'">
                  {{ item.available ? '可用' : '冷却中' }}
                </span>
                <span class="clone-status" :class="item.hasKey ? 'success' : ''">
                  {{ item.hasKey ? `Key ${item.keyTail}` : '无 Key' }}
                </span>
              </div>
              <div class="clone-meta">
                {{ item.baseUrl }} · {{ item.model }} · 音色 {{ item.voice }} · {{ item.responseFormat }}
              </div>
            </div>
            <div class="clone-actions">
              <button class="btn btn-sm" :disabled="busy" @click="probeExternalService(item)">
                测试连接
              </button>
              <button
                class="btn btn-sm"
                :disabled="busy"
                @click="testExternalService(item)"
              >
                {{ externalTestingId === item.id ? '合成中…' : '试听' }}
              </button>
              <button class="btn btn-sm" :disabled="busy" @click="openExternalForm(item)">
                编辑
              </button>
              <button
                class="btn btn-sm btn-danger"
                :disabled="busy"
                @click="deleteExternalService(item)"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      </article>

      <article class="card">
        <h2>试听文本</h2>
        <textarea v-model="previewInput" class="form-input text-area" maxlength="800" />
      </article>

      <article class="card">
        <div class="section-head">
          <div>
            <h2>克隆音色</h2>
            <p>样本与 Key 只在主进程处理；删除只清理本地记录，不承诺删除供应商侧音色。</p>
          </div>
          <div class="head-actions">
            <button
              class="btn"
              :disabled="busy || !settings?.hasCloneKey || reconcileBusy"
              @click="reconcileClones"
            >
              {{ reconcileBusy ? '核对中…' : '核对远端' }}
            </button>
            <button class="btn btn-primary" :disabled="busy || !settings?.hasCloneKey" @click="openCloneWizard">
              新建克隆音色
            </button>
          </div>
        </div>

        <div v-if="cloneRecords.length" class="clone-list">
          <div v-for="record in cloneRecords" :key="record.speakerId" class="clone-row">
            <div class="clone-main">
              <div class="clone-title">
                <strong>{{ record.displayName }}</strong>
                <span class="clone-status" :class="record.status">{{ cloneStatusLabel(record) }}</span>
              </div>
              <span class="clone-meta">
                {{ languageLabel(record.language) }} · {{ record.speakerId }}
              </span>
              <span class="clone-meta">
                {{ record.activated ? '已转正，可正常朗读' : cloneExpiryText(record) }}
              </span>
              <span v-if="record.lastError" class="clone-error">{{ record.lastError }}</span>
              <span
                v-if="reconcileOf(record)"
                class="clone-reconcile"
                :class="reconcileOf(record)!.verdict"
              >
                远端核对：{{ reconcileOf(record)!.message }}
              </span>
            </div>
            <div class="clone-actions">
              <button
                v-if="record.demos.length"
                class="btn btn-sm"
                :disabled="busy"
                @click="playCloneDemo(record)"
              >
                试听样本
              </button>
              <button
                v-if="record.activated"
                class="btn btn-sm"
                :disabled="busy"
                @click="previewClone(record)"
              >
                朗读测试
              </button>
              <button
                v-if="record.activated && settings?.defaultSpeaker !== record.speakerId"
                class="btn btn-sm"
                :disabled="busy"
                @click="setCloneAsDefault(record)"
              >
                设为默认
              </button>
              <button
                v-else-if="record.status === 'success' && !isCloneExpired(record)"
                class="btn btn-sm btn-primary"
                :disabled="busy"
                @click="activateClone(record)"
              >
                确认并转正
              </button>
              <button class="btn btn-sm" :disabled="busy" @click="refreshClone(record)">刷新</button>
              <button class="btn btn-sm btn-danger" :disabled="busy" @click="deleteClone(record)">删除</button>
            </div>
          </div>
        </div>
        <div v-else class="empty-clone">
          还没有克隆音色。准备 15–30 秒清晰、单人、无背景音乐的样本后开始。
        </div>
      </article>
    </section>

    <section v-else class="tab-panel">
      <div class="stats-grid">
        <article class="card stat-card">
          <span class="stat-label">今日字符</span>
          <strong>{{ budget?.chars ?? 0 }}</strong>
          <span class="stat-hint">上限 {{ settings?.dailyCharLimit || '不限' }}</span>
        </article>
        <article class="card stat-card">
          <span class="stat-label">请求 / 失败</span>
          <strong>{{ budget?.requests ?? 0 }} / {{ budget?.failures ?? 0 }}</strong>
          <span class="stat-hint">失败请求不减少已用字符</span>
        </article>
        <article class="card stat-card">
          <span class="stat-label">缓存上限</span>
          <strong>{{ settings?.cacheLimitMB ?? 0 }} MB</strong>
          <span class="stat-hint">按最近使用时间清理</span>
        </article>
      </div>

      <article class="card">
        <div class="section-head">
          <div>
            <h2>每日字符预算</h2>
            <p>0 表示只统计、不限制。超过上限时语音请求会被主进程拒绝。</p>
          </div>
          <button class="btn btn-primary" :disabled="busy" @click="saveBudget">保存</button>
        </div>
        <div class="budget-row">
          <input v-model.number="budgetLimit" class="form-input" type="number" min="0" step="100" />
          <span>字符 / 日</span>
        </div>
      </article>

      <article class="card">
        <div class="section-head">
          <div>
            <h2>音频缓存</h2>
            <p>清理后，相同文本下次需要重新调用供应商合成。</p>
          </div>
          <button class="btn" :disabled="busy" @click="clearCache">清理缓存</button>
        </div>
      </article>
    </section>

    <Teleport to="body">
      <div v-if="cloneWizardOpen" class="modal-mask" @click.self="closeCloneWizard">
        <div class="clone-modal">
          <div class="modal-head">
            <div>
              <h2>新建克隆音色</h2>
              <p>训练成功后先试听；首次正式合成会收取槽位费。</p>
            </div>
            <button class="btn btn-icon btn-sm" title="关闭" aria-label="关闭" :disabled="cloneBusy" @click="closeCloneWizard">✕</button>
          </div>

          <!--
            向导内的提示条：页面级 error/notice 是普通文档流且位于遮罩（z-index 80）之下，
            训练成功/失败时用户看不到任何反馈（历史现象：点了「开始训练」像没反应）。
            所以向导内部单独渲染同一份状态，保证「成功/失败」在弹窗里立刻可见。
          -->
          <div v-if="error" class="notice notice-error clone-inline-notice">
            <span>{{ error }}</span>
            <button class="btn btn-icon btn-sm btn-ghost" type="button" title="关闭" aria-label="关闭" @click="showError('')">✕</button>
          </div>
          <div v-else-if="notice" class="notice clone-inline-notice">
            <span>{{ notice }}</span>
            <button class="btn btn-icon btn-sm btn-ghost" type="button" title="关闭" aria-label="关闭" @click="dismissNotice">✕</button>
          </div>

          <div class="clone-form">
            <div class="form-group">
              <label class="form-label">音色名称</label>
              <input v-model="cloneForm.displayName" class="form-input" maxlength="40" placeholder="例如：我的工作声线" />
            </div>
            <div class="form-group">
              <label class="form-label">样本语种</label>
              <select v-model.number="cloneForm.language" class="form-input">
                <option v-for="lang in VOICE_CLONE_LANGUAGES" :key="lang.value" :value="lang.value">
                  {{ lang.label }}
                </option>
              </select>
            </div>
            <div class="form-group form-span">
              <label class="form-label">样本对应文字（可选，越准确越稳）</label>
              <textarea v-model="cloneForm.text" class="form-input text-area" maxlength="2000" />
            </div>
            <div class="form-group">
              <label class="form-label">试听文本（4–300 字，需与语种一致）</label>
              <input v-model="cloneForm.demoText" class="form-input" maxlength="300" :placeholder="defaultDemoTextPlaceholder" />
            </div>
            <div class="form-group">
              <label class="form-label">音频降噪</label>
              <select v-model="cloneForm.enableAudioDenoise" class="form-input">
                <option :value="false">关闭（样本干净时推荐）</option>
                <option :value="true">开启（样本有底噪时推荐）</option>
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">音量归一化</label>
              <select v-model="cloneForm.disableVolumeNormalization" class="form-input">
                <option :value="false">开启（默认，多音色音量统一）</option>
                <option :value="true">关闭（更贴近样本音量，相似度更高）</option>
              </select>
              <p class="field-hint">
                关闭后合成音量随你的样本走，适合在意音色相似度的场景；日常播报建议保持开启。
              </p>
            </div>
          </div>

          <div class="sample-box">
            <div>
              <strong>{{ cloneSample ? cloneSample.fileName : '尚未选择样本' }}</strong>
              <span v-if="cloneSample">{{ formatBytes(cloneSample.sizeBytes) }} · {{ cloneSample.format.toUpperCase() }}</span>
            </div>
            <button class="btn" :disabled="cloneBusy" @click="pickCloneSample">选择音频</button>
          </div>
          <div v-if="cloneValidation?.warnings.length" class="notice">
            <div v-for="warning in cloneValidation.warnings" :key="warning">{{ warning }}</div>
          </div>

          <label class="consent-row">
            <input v-model="cloneForm.consent" type="checkbox" />
            <span>我确认样本为本人声音，或已取得声音权利人的明确授权，仅用于本次音色复刻。</span>
          </label>

          <div v-if="cloneWizardRecord" class="wizard-status">
            <strong>{{ cloneStatusLabel(cloneWizardRecord) }}</strong>
            <span>{{ cloneWizardRecord.speakerId }}</span>
            <span v-if="cloneWizardRecord.lastError" class="clone-error">{{ cloneWizardRecord.lastError }}</span>
            <span v-else-if="cloneWizardRecord.status === 'success'">
              已训练成功。请先试听；确认效果满意后再转正。
            </span>
          </div>

          <div class="modal-foot">
            <button
              class="btn btn-primary"
              :disabled="cloneBusy || !cloneSample || !cloneForm.consent || !cloneForm.displayName.trim() || !!cloneWizardRecord"
              @click="startCloneTraining"
            >
              {{ cloneBusy ? '提交中…' : cloneWizardRecord?.status === 'training' ? '训练中…' : '开始训练' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- 二次确认统一走宿主 ConfirmDialog（与插件管理/角色页一致，不用原生 window.confirm） -->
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
      <p class="modal-message" style="white-space: pre-line">{{ confirmMessage }}</p>
    </ConfirmDialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import ConfirmDialog from '@/views/components/ConfirmDialog.vue'
import type {
  VoiceCatalogFile,
  VoiceCatalogVoice,
  VoiceReconcileItem,
  VoiceCloneRecord,
  VoiceCloneSample,
  VoiceCloneValidation,
  VoiceKeyKind,
  VoiceSettingsView,
  VoiceUsageDay,
  VoiceOpenClawStatus
} from '../../../electron/main/fish/voice/core/types'
import type {
  ExternalTtsVoiceProfile,
  ExternalTtsServiceInput,
  ExternalTtsServiceView
} from '../../../electron/main/fish/voice/external/types'
import {
  VOICE_ENDPOINTS,
  VOICE_RESOURCES,
  VOICE_RESOURCE_SUGGESTIONS,
  VOICE_STT_ENDPOINT,
  VOICE_STT_RESOURCE
} from '../../../electron/main/fish/voice/core/settings'
import {
  VOICE_CLONE_LANGUAGES,
  defaultDemoText
} from '../../../electron/main/fish/voice/core/cloneLanguage'
import {
  EMOTION_GROUPS
} from '../../../electron/main/fish/voice/core/emotionOptions'

const VOICE_DEFAULTS = {
  ttsEndpoint: VOICE_ENDPOINTS.presetTts,
  ttsResourceId: VOICE_RESOURCES.preset,
  cloneEndpoint: VOICE_ENDPOINTS.clonedTts,
  cloneResourceId: VOICE_RESOURCES.cloned,
  cloneTrainEndpoint: VOICE_ENDPOINTS.cloneTrain,
  cloneStatusEndpoint: VOICE_ENDPOINTS.cloneStatus,
  sttEndpoint: VOICE_STT_ENDPOINT,
  sttResourceId: VOICE_STT_RESOURCE
} as const

type TabId = 'overview' | 'keys' | 'voices' | 'budget'

const tabs: Array<{ id: TabId; label: string }> = [
  { id: 'overview', label: '概览' },
  { id: 'keys', label: '供应商与密钥' },
  { id: 'voices', label: '音色' },
  { id: 'budget', label: '预算与缓存' }
]

const api = window.api.fish.voice
const activeTab = ref<TabId>('overview')
const settings = ref<VoiceSettingsView | null>(null)
const catalog = ref<VoiceCatalogFile | null>(null)
const budget = ref<VoiceUsageDay | null>(null)
const openclawStatus = ref<VoiceOpenClawStatus | null>(null)
const externalServices = ref<ExternalTtsServiceView[]>([])
const externalFormOpen = ref(false)
const externalEditingId = ref('')
const externalTestingId = ref('')
const externalFormError = ref('')
const externalFormNotice = ref('')
const externalFormNoticeKind = ref<'ok' | 'warn'>('ok')
/** 用户一旦动过表单，异步探测到的默认值就不再覆盖。 */
const externalFormTouched = ref(false)
const externalStatus = ref<{ text: string; kind: 'ok' | 'warn' } | null>(null)
const externalDraftProbing = ref(false)
const externalForm = reactive({
  label: '',
  baseUrl: '',
  profilesPath: '',
  model: '',
  voice: '',
  responseFormat: 'mp3' as 'mp3' | 'wav',
  apiKey: '',
  clearKey: false
})
const externalProfilesQuerying = ref(false)
const externalProfiles = ref<ExternalTtsVoiceProfile[]>([])
const externalProfilesSource = ref('')
const externalProfilesError = ref('')
/** 查询序号：地址/查询路径一变或表单关闭就递增，在途回包序号不符直接丢弃，防止旧主机音色回填 */
let externalProfilesSeq = 0
const cloneRecords = ref<VoiceCloneRecord[]>([])
/** 最近一次远端对账结果，按 speakerId 索引。 */
const reconcileItems = ref<VoiceReconcileItem[]>([])
const reconcileBusy = ref(false)
function reconcileOf(record: VoiceCloneRecord): VoiceReconcileItem | undefined {
  return reconcileItems.value.find((item) => item.speakerId === record.speakerId)
}
const busy = ref(false)
const error = ref('')
const notice = ref('')
const ttsKeyInput = ref('')
const cloneKeyInput = ref('')
const quickText = ref('你好，我是大肥鱼。今天也一起把事情推进一点。')
const previewInput = ref('你好，我是大肥鱼。今天也一起把事情推进一点。')
const budgetLimit = ref(0)
const cloneWizardOpen = ref(false)
const cloneBusy = ref(false)
const cloneSample = ref<VoiceCloneSample | null>(null)
const cloneValidation = ref<VoiceCloneValidation | null>(null)
const cloneWizardRecord = ref<VoiceCloneRecord | null>(null)
const cloneForm = reactive({
  displayName: '',
  language: 0,
  text: '',
  demoText: '',
  enableAudioDenoise: false,
  disableVolumeNormalization: false,
  consent: false
})
let currentAudio: HTMLAudioElement | null = null
let objectUrl = ''
let clonePollTimer: ReturnType<typeof setTimeout> | null = null
// 状态提示自动消失；错误提示不自动消失（错误通常需要用户看完再处理）。
let noticeTimer: ReturnType<typeof setTimeout> | null = null
const currentJobId = ref('')
const progressDone = ref(0)
const progressTotal = ref(0)
let progressCleanup: (() => void) | null = null

const voiceForm = reactive({
  defaultSpeaker: '',
  speedRatio: 1,
  emotion: '',
  autoSpeak: 'off' as 'off' | 'tagged' | 'always',
  speakRoute: 'cloud' as 'cloud' | 'external' | 'auto',
  externalProviderId: '',
  conversationTts: 'off' as 'off' | 'always' | 'inbound' | 'tagged',
  conversationChannel: 'auto' as 'auto' | 'bridge' | 'volcengine' | 'local-external',
  conversationFallback: 'volcengine' as 'volcengine' | 'fail',
  cloneModel: 'seed-tts-2.0-standard' as 'seed-tts-2.0-standard' | 'seed-tts-2.0-expressive'
})

/** 入站 STT 编辑态（与 voiceForm 分开：保存互不影响） */
const sttForm = reactive({
  enabled: false,
  endpoint: VOICE_STT_ENDPOINT,
  resourceId: VOICE_STT_RESOURCE
})

/** 接口/模型高级配置的编辑态：与 settings 分开，取消不脏数据。 */
const advancedForm = reactive({
  ttsEndpoint: '',
  ttsResourceId: '',
  cloneEndpoint: '',
  cloneResourceId: '',
  cloneTrainEndpoint: '',
  cloneStatusEndpoint: ''
})
const advancedDirty = computed(() => {
  const s = settings.value
  if (!s) return false
  return (
    advancedForm.ttsEndpoint.trim() !== s.ttsEndpoint ||
    advancedForm.ttsResourceId.trim() !== s.ttsResourceId ||
    advancedForm.cloneEndpoint.trim() !== s.cloneEndpoint ||
    advancedForm.cloneResourceId.trim() !== s.cloneResourceId ||
    advancedForm.cloneTrainEndpoint.trim() !== s.cloneTrainEndpoint ||
    advancedForm.cloneStatusEndpoint.trim() !== s.cloneStatusEndpoint
  )
})

const defaultDemoTextPlaceholder = computed(() => defaultDemoText(cloneForm.language))

/** 已转正的克隆音色：只有转正后才能被选为默认（转正收槽位费，需用户明确确认）。 */
const activatedClones = computed(() =>
  cloneRecords.value.filter((record) => record.activated)
)

/** 下拉里所有可选项，用于判断当前默认值是否已失效。 */
/** 当前默认音色是否为预设音色：只有预设（豆包 2.0 音色）支持情绪指令。 */
const isPresetSelected = computed(() => {
  const id = voiceForm.defaultSpeaker || settings.value?.defaultSpeaker
  return (catalog.value?.voices ?? []).some((voice) => voice.voiceType === id)
})

const selectedExternalService = computed(() =>
  externalServices.value.find((item) => item.id === voiceForm.externalProviderId) ?? null
)
const editingExternalHasKey = computed(
  () =>
    !!externalEditingId.value &&
    !!externalServices.value.find((item) => item.id === externalEditingId.value)?.hasKey
)
const externalHttpKeyRisk = computed(() => {
  const raw = externalForm.baseUrl.trim().toLowerCase()
  const explicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
  // 省略协议时后端会补 http://，同样属于明文传输
  const isHttp = raw.startsWith('http://') || (raw.length > 0 && !explicitScheme)
  return isHttp && (!!externalForm.apiKey.trim() || editingExternalHasKey.value)
})

const selectableSpeakers = computed(() => [
  ...(catalog.value?.voices ?? []).map((voice) => voice.voiceType),
  ...activatedClones.value.map((clone) => clone.speakerId)
])

const selectedVoice = computed<VoiceCatalogVoice | undefined>(() => {
  const id = voiceForm.defaultSpeaker || settings.value?.defaultSpeaker
  return catalog.value?.voices.find((voice) => voice.voiceType === id)
})

/** 清掉提示与其计时器（切换消息、卸载、手动关闭都要走这里）。 */
function clearNoticeTimer(): void {
  if (noticeTimer) {
    clearTimeout(noticeTimer)
    noticeTimer = null
  }
}

function showError(e: unknown): void {
  clearNoticeTimer()
  notice.value = ''
  error.value = e instanceof Error ? e.message : String(e)
}

/**
 * 显示一条状态提示，并在一段时间后自动消失。
 *
 * 旧实现只赋值不回收，于是「已命中本地缓存」这类一次性的成功提示会一直挂在
 * 页面上，连点若干次试听后还留着最后一条，用户无法判断当前是否还在进行。
 */
const NOTICE_AUTO_HIDE_MS = 4000
function showNotice(message: string): void {
  clearNoticeTimer()
  error.value = ''
  notice.value = message
  noticeTimer = setTimeout(() => {
    noticeTimer = null
    notice.value = ''
  }, NOTICE_AUTO_HIDE_MS)
}

/** 手动关闭提示（模板上的「×」按钮用）。 */
function dismissNotice(): void {
  clearNoticeTimer()
  notice.value = ''
}

/**
 * 统一二次确认：宿主其它页面（插件管理 / 角色页等）都用 ConfirmDialog，
 * 这里不再用原生 window.confirm，避免样式、层级与键盘行为不一致。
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

async function refreshSettings(): Promise<void> {
  const next = await api.settings.get()
  settings.value = next
  voiceForm.defaultSpeaker = next.defaultSpeaker
  voiceForm.speedRatio = next.speedRatio
  voiceForm.emotion = next.emotion
  voiceForm.autoSpeak = next.autoSpeak
  voiceForm.speakRoute = next.speakRoute
  voiceForm.externalProviderId = next.externalProviderId
  voiceForm.conversationTts = next.conversationTts
  voiceForm.conversationChannel = next.conversationChannel
  voiceForm.conversationFallback = next.conversationFallback
  voiceForm.cloneModel = next.cloneModel
  sttForm.enabled = next.sttEnabled
  sttForm.endpoint = next.sttEndpoint
  sttForm.resourceId = next.sttResourceId
  budgetLimit.value = next.dailyCharLimit
  syncAdvancedForm(next)
}

const openclawStatusText = computed(() => {
  const s = openclawStatus.value
  if (!s) return '正在检测对话内语音通道…'
  if (s.effective === 'local-external') {
    return `当前生效：本地 TTS 实例 · ${s.reason}`
  }
  if (s.effective === 'bridge') return `当前生效：本地桥接 · ${s.reason}`
  if (s.effective === 'volcengine') return `当前生效：OpenClaw 标准接口 · ${s.reason}`
  return `当前不可用：${s.reason}`
})

async function refreshOpenClawStatus(): Promise<void> {
  try {
    openclawStatus.value = await api.openclaw.status()
  } catch {
    openclawStatus.value = null
  }
}

async function testOpenClaw(): Promise<void> {
  busy.value = true
  try {
    const result = await api.openclaw.test()
    if (result.audio) await playAudio(result.audio.audioId, result.audio.mime)
    showNotice(`${result.message}（通道：${result.channel ?? '无'}）`)
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function restartOpenClaw(): Promise<void> {
  askConfirm(
    { title: '重启网关', message: '重启 OpenClaw 网关？当前对话会短暂中断。', confirmText: '重启' },
    () => doRestartOpenClaw()
  )
}

async function doRestartOpenClaw(): Promise<void> {
  busy.value = true
  try {
    const restarted = await window.api.claw.restart()
    if (!restarted?.success) {
      showError(new Error(restarted?.error || '重启失败'))
      return
    }
    // 进程起了不等于网关可用：必须等 /health 通（openclaw 要加载插件/渠道，可能数分钟）
    showNotice('网关重启中，正在等待就绪（首次可能较慢）…')
    const ready = await window.api.claw.waitReady()
    if (!ready.ready) {
      showError(new Error(ready.error || '网关启动失败，请查看日志'))
      return
    }
    showNotice(`网关已就绪（本次启动 ${Math.round(ready.elapsedMs / 1000)}s）；对话内语音配置已生效`)
    await refreshOpenClawStatus()
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function refreshBudget(): Promise<void> {
  budget.value = await api.budget.get()
}

async function refreshExternalServices(): Promise<void> {
  externalServices.value = await api.external.list()
  if (
    voiceForm.externalProviderId &&
    !externalServices.value.some((item) => item.id === voiceForm.externalProviderId)
  ) {
    voiceForm.externalProviderId = ''
  }
}

/** 本机 Gradio→OpenAI 适配器的约定默认值（只在真的探到 /models 时才填，避免空环境误填）。 */
const LOCAL_ADAPTER_DEFAULTS = {
  label: '本机 TTS（127.0.0.1:7862）',
  baseUrl: 'http://127.0.0.1:7862',
  model: 'tts-1',
  voice: 'Vivian',
  responseFormat: 'mp3' as const
}

function openExternalForm(service?: ExternalTtsServiceView): void {
  error.value = ''
  externalFormError.value = ''
  externalFormNotice.value = ''
  externalStatus.value = null
  externalEditingId.value = service?.id ?? ''
  externalForm.label = service?.label ?? ''
  // 新实例先留空；本机适配器在线时 detectLocalAdapterDefaults() 会异步填入默认值，
  // 用户一旦开始输入就不再覆盖（externalFormTouched）。
  externalForm.baseUrl = service?.baseUrl ?? ''
  externalForm.profilesPath = service?.profilesPath ?? ''
  externalForm.model = service?.model ?? ''
  externalForm.voice = service?.voice ?? ''
  externalForm.responseFormat = service?.responseFormat ?? 'mp3'
  externalFormTouched.value = false
  externalForm.apiKey = ''
  externalForm.clearKey = false
  staleExternalProfiles()
  externalFormOpen.value = true
  if (!service) void detectLocalAdapterDefaults()
}

/** 本机适配器在线才填默认值；没装/没启动就保持空表单，不预填一个连不上的地址。 */
async function detectLocalAdapterDefaults(): Promise<void> {
  try {
    const probe = await api.external.probeDraft({ baseUrl: LOCAL_ADAPTER_DEFAULTS.baseUrl })
    if (!probe.ok) return
    if (!externalFormOpen.value || externalEditingId.value || externalFormTouched.value) return
    if (
      externalForm.label.trim() ||
      externalForm.baseUrl.trim() ||
      externalForm.model.trim() ||
      externalForm.voice.trim()
    ) {
      return
    }
    externalForm.label = LOCAL_ADAPTER_DEFAULTS.label
    externalForm.baseUrl = LOCAL_ADAPTER_DEFAULTS.baseUrl
    externalForm.model = LOCAL_ADAPTER_DEFAULTS.model
    externalForm.voice = LOCAL_ADAPTER_DEFAULTS.voice
    externalForm.responseFormat = LOCAL_ADAPTER_DEFAULTS.responseFormat
    externalFormNotice.value = '检测到本机 TTS 适配器，已填入默认值；接其它服务请改地址/模型/音色。'
    externalFormNoticeKind.value = 'ok'
  } catch {
    // 本机没有适配器：保持空表单，由用户填写自己的地址
  }
}

function closeExternalForm(): void {
  externalFormOpen.value = false
  externalEditingId.value = ''
  externalFormError.value = ''
  externalFormNotice.value = ''
  staleExternalProfiles()
}

/** 服务地址或查询地址一变，上次的查询结果就失效，避免把旧主机的音色填进新表单。 */
function staleExternalProfiles(): void {
  externalProfilesSeq += 1
  externalProfilesQuerying.value = false
  externalProfiles.value = []
  externalProfilesSource.value = ''
  externalProfilesError.value = ''
}

function voiceTypeLabel(type: ExternalTtsVoiceProfile['voiceType']): string {
  if (type === 'preset') return '预设'
  if (type === 'cloned') return '克隆'
  if (type === 'designed') return '设计'
  return '未知'
}

async function queryExternalProfiles(): Promise<void> {
  if (!externalForm.baseUrl.trim()) {
    externalProfilesError.value = '请先填写服务地址'
    return
  }
  externalProfilesError.value = ''
  const seq = ++externalProfilesSeq
  externalProfilesQuerying.value = true
  try {
    const result = await api.external.queryProfiles({
      baseUrl: externalForm.baseUrl,
      profilesPath: externalForm.profilesPath,
      apiKey: externalForm.clearKey ? '' : externalForm.apiKey,
      // 与测试连接同一把尺子：clearKey 时不复用旧 Key，避免反馈与保存后的行为不一致
      id: externalForm.clearKey ? undefined : externalEditingId.value || undefined
    })
    // 查询在途时用户可能改了地址或关了表单：迟到回包一律丢弃，不能把旧主机音色回填
    if (seq !== externalProfilesSeq) return
    externalProfiles.value = result.profiles
    externalProfilesSource.value = result.crossHost
      ? `跨主机 · ${result.sourceUrl}`
      : result.sourceUrl
  } catch (e) {
    if (seq !== externalProfilesSeq) return
    externalProfiles.value = []
    externalProfilesSource.value = ''
    externalProfilesError.value = errorMessageOf(e)
  } finally {
    if (seq === externalProfilesSeq) externalProfilesQuerying.value = false
  }
}

function pickExternalProfile(profile: ExternalTtsVoiceProfile): void {
  if (!profile.usable) return
  externalForm.voice = profile.id
  externalFormTouched.value = true
  showNotice(`已填入音色「${profile.name}」（${profile.id}）`)
}

/** 输入变化时清掉上一次的测试结果/错误，避免旧提示误导；同时标记用户已动过表单。 */
function clearExternalFormMessages(): void {
  externalFormTouched.value = true
  externalFormError.value = ''
  externalFormNotice.value = ''
}

/** 保存前校验必填项：错误显示在按钮上方，避免顶部提示被滚出视野后像“按钮没反应”。 */
function validateExternalForm(): string {
  const missing: string[] = []
  if (!externalForm.label.trim()) missing.push('实例名称')
  if (!externalForm.baseUrl.trim()) missing.push('服务地址')
  if (!externalForm.model.trim()) missing.push('模型名')
  if (!externalForm.voice.trim()) missing.push('音色')
  if (missing.length) return `请先填写：${missing.join('、')}`
  const rawUrl = externalForm.baseUrl.trim()
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl) && !/^https?:\/\//i.test(rawUrl)) {
    return '服务地址只支持 http:// 或 https://'
  }
  if (/[\s]/.test(rawUrl)) return '服务地址不能包含空格'
  return ''
}

function errorMessageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function probeExternalDraft(): Promise<void> {
  if (!externalForm.baseUrl.trim()) {
    externalFormError.value = '请先填写服务地址'
    return
  }
  externalFormError.value = ''
  externalFormNotice.value = ''
  externalDraftProbing.value = true
  try {
    const result = await api.external.probeDraft({
      baseUrl: externalForm.baseUrl,
      apiKey: externalForm.clearKey ? '' : externalForm.apiKey,
      // clearKey 表示准备删 Key，此时不能拿旧 Key 去测试，否则反馈与实际保存不一致
      id: externalForm.clearKey ? undefined : externalEditingId.value || undefined
    })
    externalFormNotice.value = result.ok
      ? result.weak
        ? `连接测试：${result.detail}（${result.latencyMs}ms）；模型/音色请以试听结果为准`
        : `连接测试：${result.detail}（${result.latencyMs}ms）；模型/音色需用试听确认`
      : `连接失败：${result.detail}（${result.latencyMs}ms）`
    externalFormNoticeKind.value = result.ok && result.weak ? 'warn' : 'ok'
  } catch (e) {
    externalFormError.value = errorMessageOf(e)
  } finally {
    externalDraftProbing.value = false
  }
}

async function saveExternalService(): Promise<void> {
  const invalid = validateExternalForm()
  if (invalid) {
    externalFormError.value = invalid
    return
  }
  externalFormError.value = ''
  busy.value = true
  error.value = ''
  try {
    const input: ExternalTtsServiceInput = {
      id: externalEditingId.value || undefined,
      label: externalForm.label,
      baseUrl: externalForm.baseUrl,
      profilesPath: externalForm.profilesPath.trim(),
      model: externalForm.model,
      voice: externalForm.voice,
      responseFormat: externalForm.responseFormat
    }
    if (externalForm.clearKey) input.clearKey = true
    else if (externalForm.apiKey.trim()) input.apiKey = externalForm.apiKey
    const saved = await api.external.save(input)
    await refreshExternalServices()
    if (!voiceForm.externalProviderId) voiceForm.externalProviderId = saved.id
    closeExternalForm()
    externalStatus.value = { text: `已保存「${saved.label}」，正在测试连接…`, kind: 'ok' }
    // 保存后立刻探活：地址填错/服务没起来时用户马上知道原因。
    // 注意：探活失败不能覆盖「保存成功」的事实，所以这里只改状态行，不弹错误横幅。
    try {
      const probe = await api.external.probe(saved.id)
      externalStatus.value = {
        text: probe.ok
          ? probe.weak
            ? `已保存「${saved.label}」：${probe.detail}（${probe.latencyMs}ms）；模型/音色请以试听结果为准`
            : `已保存「${saved.label}」：${probe.detail}（${probe.latencyMs}ms）；模型/音色需用试听确认`
          : `已保存「${saved.label}」，但连接测试失败：${probe.detail}（${probe.latencyMs}ms）`,
        kind: probe.ok ? (probe.weak ? 'warn' : 'ok') : 'warn'
      }
    } catch (e) {
      externalStatus.value = {
        text: `已保存「${saved.label}」，但连接测试失败：${errorMessageOf(e)}`,
        kind: 'warn'
      }
    }
  } catch (e) {
    externalFormError.value = errorMessageOf(e)
  } finally {
    busy.value = false
  }
}

async function probeExternalService(service: ExternalTtsServiceView): Promise<void> {
  busy.value = true
  try {
    const result = await api.external.probe(service.id)
    externalStatus.value = {
      text: `${service.label}：${result.detail}（${result.latencyMs}ms）`,
      kind: result.weak ? 'warn' : 'ok'
    }
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function testExternalService(service: ExternalTtsServiceView): Promise<void> {
  busy.value = true
  externalTestingId.value = service.id
  try {
    const result = await api.external.test(service.id)
    if (result.audio) await playAudio(result.audio.audioId, result.audio.mime)
    showNotice(`${service.label}：${result.message}`)
  } catch (e) {
    showError(e)
  } finally {
    await refreshExternalServices().catch(() => undefined)
    externalTestingId.value = ''
    busy.value = false
  }
}

function deleteExternalService(service: ExternalTtsServiceView): void {
  askConfirm(
    {
      title: '删除本地 TTS 实例',
      message: `删除「${service.label}」及其本地保存的 API Key？\n\n不会影响你部署的服务本身；已缓存音频保留到缓存清理。`,
      confirmText: '删除'
    },
    () => doDeleteExternalService(service)
  )
}

async function doDeleteExternalService(service: ExternalTtsServiceView): Promise<void> {
  busy.value = true
  try {
    await api.external.remove(service.id)
    await refreshExternalServices()
    if (settings.value?.externalProviderId === service.id) {
      settings.value = await api.settings.get()
      voiceForm.externalProviderId = settings.value.externalProviderId
      // 主进程已把对话通道从 local-external 收回 auto：单选必须同步，避免界面停在已失效通道
      voiceForm.conversationChannel = settings.value.conversationChannel
      await refreshOpenClawStatus()
    }
    showNotice('本地 TTS 实例已删除')
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

/** 逐条核对本地记录与远端实际状态（只调 get_voice，不需要 AK/SK）。 */
async function reconcileClones(): Promise<void> {
  reconcileBusy.value = true
  error.value = ''
  try {
    reconcileItems.value = await api.clone.reconcile()
    const changed = reconcileItems.value.filter((i) => i.verdict !== 'remote-ok').length
    showNotice(
      changed
        ? `核对完成：${changed} 条与远端不一致，详见列表`
        : '核对完成：本地记录与远端全部一致'
    )
  } catch (e) {
    showError(e)
  } finally {
    reconcileBusy.value = false
  }
}

async function refreshClones(): Promise<void> {
  cloneRecords.value = await api.clone.list()
  if (cloneWizardRecord.value?.status === 'training') {
    const updated = cloneRecords.value.find(
      (record) => record.speakerId === cloneWizardRecord.value?.speakerId
    )
    if (updated) cloneWizardRecord.value = updated
  }
  const hasTraining = cloneRecords.value.some((record) => record.status === 'training')
  if (hasTraining && !clonePollTimer) {
    clonePollTimer = setTimeout(() => {
      clonePollTimer = null
      void refreshClones().catch(() => undefined)
    }, 3000)
  }
}

async function load(): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    const [nextSettings, nextCatalog, nextBudget, nextClones, nextExternal] = await Promise.all([
      api.settings.get(),
      api.catalog.get(),
      api.budget.get(),
      api.clone.list(),
      api.external.list()
    ])
    settings.value = nextSettings
    catalog.value = nextCatalog
    budget.value = nextBudget
    cloneRecords.value = nextClones
    externalServices.value = nextExternal
    voiceForm.defaultSpeaker = nextSettings.defaultSpeaker
    voiceForm.speedRatio = nextSettings.speedRatio
    voiceForm.emotion = nextSettings.emotion
    voiceForm.autoSpeak = nextSettings.autoSpeak
    voiceForm.speakRoute = nextSettings.speakRoute
    voiceForm.externalProviderId = nextSettings.externalProviderId
    voiceForm.conversationTts = nextSettings.conversationTts
    voiceForm.conversationChannel = nextSettings.conversationChannel
    voiceForm.conversationFallback = nextSettings.conversationFallback
    voiceForm.cloneModel = nextSettings.cloneModel
    sttForm.enabled = nextSettings.sttEnabled
    sttForm.endpoint = nextSettings.sttEndpoint
    sttForm.resourceId = nextSettings.sttResourceId
    budgetLimit.value = nextSettings.dailyCharLimit
    syncAdvancedForm(nextSettings)
    void refreshOpenClawStatus()
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function saveKey(kind: VoiceKeyKind): Promise<void> {
  const value = kind === 'tts' ? ttsKeyInput.value : cloneKeyInput.value
  busy.value = true
  try {
    settings.value = await api.key.set(kind, value)
    if (kind === 'tts') ttsKeyInput.value = ''
    else cloneKeyInput.value = ''
    showNotice(kind === 'tts' ? 'TTS Key 已安全保存' : '语音服务 Key 已安全保存')
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function clearKey(kind: VoiceKeyKind): Promise<void> {
  busy.value = true
  try {
    settings.value = await api.key.clear(kind)
    showNotice(kind === 'tts' ? 'TTS Key 已清除' : '语音服务 Key 已清除')
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

function releaseAudio(): void {
  currentAudio?.pause()
  currentAudio = null
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl)
    objectUrl = ''
  }
}

async function playPayload(payload: { mime: string; bytes: Uint8Array }, mime?: string): Promise<void> {
  releaseAudio()
  const bytes = new Uint8Array(payload.bytes)
  objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime || payload.mime }))
  currentAudio = new Audio(objectUrl)
  currentAudio.onended = releaseAudio
  await currentAudio.play()
}

async function playAudio(audioId: string, mime: string): Promise<void> {
  await playPayload(await api.audio(audioId), mime)
}

async function testKey(kind: VoiceKeyKind): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    const result = await api.test(kind)
    if (result.audio) await playAudio(result.audio.audioId, result.audio.mime)
    await refreshBudget()
    showNotice(result.message)
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function previewText(): Promise<void> {
  const text = activeTab.value === 'overview' ? quickText.value : previewInput.value
  const jobId = crypto.randomUUID()
  currentJobId.value = jobId
  progressDone.value = 0
  progressTotal.value = 0
  busy.value = true
  error.value = ''
  try {
    const result = await api.speak({
      text,
      jobId,
      options: {
        speaker: voiceForm.defaultSpeaker || settings.value?.defaultSpeaker,
        speedRatio: voiceForm.speedRatio,
        emotion: voiceForm.emotion
      }
    })
    await playAudio(result.audioId, result.mime)
    await refreshBudget()
    showNotice(result.cached ? '已命中本地缓存' : `已合成 ${result.chars} 字`)
  } catch (e) {
    showError(e)
  } finally {
    currentJobId.value = ''
    busy.value = false
  }
}

async function saveVoiceSettings(): Promise<void> {
  busy.value = true
  try {
    settings.value = await api.settings.set({
      defaultSpeaker: voiceForm.defaultSpeaker,
      speedRatio: voiceForm.speedRatio,
      emotion: voiceForm.emotion,
      autoSpeak: voiceForm.autoSpeak,
      speakRoute: voiceForm.speakRoute,
      externalProviderId: voiceForm.externalProviderId,
      conversationTts: voiceForm.conversationTts,
      conversationChannel: voiceForm.conversationChannel,
      conversationFallback: voiceForm.conversationFallback,
      cloneModel: voiceForm.cloneModel
    })
    await refreshOpenClawStatus()
    showNotice(
      voiceForm.conversationTts === 'off'
        ? '语音设置已保存'
        : '已保存；音色已即时生效，Key/TTS 模式或通道变更需重启网关'
    )
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function saveSttSettings(): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    settings.value = await api.settings.set({
      sttEnabled: sttForm.enabled,
      sttEndpoint: sttForm.endpoint.trim(),
      sttResourceId: sttForm.resourceId.trim()
    })
    sttForm.enabled = settings.value.sttEnabled
    sttForm.endpoint = settings.value.sttEndpoint
    sttForm.resourceId = settings.value.sttResourceId
    showNotice(
      settings.value.sttReady
        ? 'STT 设置已保存，入站语音会转文字'
        : settings.value.sttEnabled
          ? 'STT 设置已保存；配置语音 Key 后生效'
          : 'STT 设置已保存；开关打开后才会转写'
    )
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}
function syncAdvancedForm(from: VoiceSettingsView): void {
  advancedForm.ttsEndpoint = from.ttsEndpoint
  advancedForm.ttsResourceId = from.ttsResourceId
  advancedForm.cloneEndpoint = from.cloneEndpoint
  advancedForm.cloneResourceId = from.cloneResourceId
  advancedForm.cloneTrainEndpoint = from.cloneTrainEndpoint
  advancedForm.cloneStatusEndpoint = from.cloneStatusEndpoint
}

async function saveAdvanced(): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    settings.value = await api.settings.set({
      ttsEndpoint: advancedForm.ttsEndpoint.trim(),
      ttsResourceId: advancedForm.ttsResourceId.trim(),
      cloneEndpoint: advancedForm.cloneEndpoint.trim(),
      cloneResourceId: advancedForm.cloneResourceId.trim(),
      cloneTrainEndpoint: advancedForm.cloneTrainEndpoint.trim(),
      cloneStatusEndpoint: advancedForm.cloneStatusEndpoint.trim()
    })
    syncAdvancedForm(settings.value)
    showNotice('接口与模型已更新，后续合成立即生效')
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function resetAdvanced(): Promise<void> {
  advancedForm.ttsEndpoint = VOICE_DEFAULTS.ttsEndpoint
  advancedForm.ttsResourceId = VOICE_DEFAULTS.ttsResourceId
  advancedForm.cloneEndpoint = VOICE_DEFAULTS.cloneEndpoint
  advancedForm.cloneResourceId = VOICE_DEFAULTS.cloneResourceId
  advancedForm.cloneTrainEndpoint = VOICE_DEFAULTS.cloneTrainEndpoint
  advancedForm.cloneStatusEndpoint = VOICE_DEFAULTS.cloneStatusEndpoint
  await saveAdvanced()
}

async function saveBudget(): Promise<void> {
  busy.value = true
  try {
    settings.value = await api.budget.set(Math.max(0, Number(budgetLimit.value) || 0))
    showNotice('每日字符预算已保存')
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function clearCache(): Promise<void> {
  busy.value = true
  try {
    const result = await api.cache.clear()
    showNotice(`已清理 ${(result.freedBytes / 1024 / 1024).toFixed(1)} MB 音频缓存`)
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

function openCloneWizard(): void {
  cloneWizardOpen.value = true
  cloneWizardRecord.value = null
  cloneSample.value = null
  cloneValidation.value = null
  cloneForm.displayName = ''
  cloneForm.language = 0
  cloneForm.text = ''
  cloneForm.demoText = ''
  cloneForm.enableAudioDenoise = false
  cloneForm.disableVolumeNormalization = false
  cloneForm.consent = false
  error.value = ''
  notice.value = ''
}

function closeCloneWizard(): void {
  if (cloneBusy.value) return
  cloneWizardOpen.value = false
  if (clonePollTimer) {
    clearTimeout(clonePollTimer)
    clonePollTimer = null
  }
  void refreshClones().catch(() => undefined)
}

async function pickCloneSample(): Promise<void> {
  cloneBusy.value = true
  try {
    const sample = await api.clone.pickSample()
    if (!sample) return
    cloneSample.value = sample
    cloneValidation.value = await api.clone.validate(sample.token)
  } catch (e) {
    showError(e)
  } finally {
    cloneBusy.value = false
  }
}

async function startCloneTraining(): Promise<void> {
  if (!cloneSample.value) return
  cloneBusy.value = true
  error.value = ''
  try {
    const record = await api.clone.train({
      token: cloneSample.value.token,
      consent: cloneForm.consent,
      displayName: cloneForm.displayName.trim(),
      text: cloneForm.text.trim() || undefined,
      language: cloneForm.language,
      demoText: cloneForm.demoText.trim() || undefined,
      enableAudioDenoise: cloneForm.enableAudioDenoise,
      disableVolumeNormalization: cloneForm.disableVolumeNormalization
    })
    cloneWizardRecord.value = record
    await refreshClones()
    if (record.status === 'training') {
      clonePollTimer = setTimeout(() => {
        clonePollTimer = null
        void refreshClones().catch(() => undefined)
      }, 2500)
      showNotice('训练任务已提交，关闭页面后主进程仍会继续轮询')
    } else {
      showNotice('音色训练任务已返回')
    }
  } catch (e) {
    showError(e)
    await refreshClones().catch(() => undefined)
  } finally {
    cloneBusy.value = false
  }
}

const cloneStatusLabels: Record<VoiceCloneRecord['status'], string> = {
  training: '训练中',
  success: '待转正',
  failed: '训练失败',
  active: '已启用',
  not_found: '未找到'
}

function cloneStatusLabel(record: VoiceCloneRecord): string {
  return cloneStatusLabels[record.status] || record.status
}

function languageLabel(language: number): string {
  return ['中文', '英文', '日语', '西班牙语', '印尼语', '葡萄牙语', '德语', '法语', '韩语'][language] || '中文'
}

function cloneExpiryText(record: VoiceCloneRecord): string {
  if (!record.expiresAt || record.activated) return '已转正'
  const days = Math.max(0, Math.ceil((record.expiresAt - Date.now()) / 86_400_000))
  return days > 0 ? `${days} 天后未转正将自动删除` : '已过 7 天保留期，请刷新状态后重新训练'
}

function isCloneExpired(record: VoiceCloneRecord): boolean {
  return !record.activated && !!record.expiresAt && record.expiresAt < Date.now()
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function playCloneDemo(record: VoiceCloneRecord): Promise<void> {
  const demo = record.demos.find((item) => item.modelType === 5) || record.demos[0]
  if (!demo) return
  busy.value = true
  try {
    await playPayload(await api.clone.demoAudio(record.speakerId, demo.modelType))
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function setCloneAsDefault(record: VoiceCloneRecord): Promise<void> {
  busy.value = true
  try {
    settings.value = await api.settings.set({ defaultSpeaker: record.speakerId })
    voiceForm.defaultSpeaker = record.speakerId
    showNotice(`已将「${record.displayName}」设为默认音色`)
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function previewClone(record: VoiceCloneRecord): Promise<void> {
  const jobId = crypto.randomUUID()
  currentJobId.value = jobId
  progressDone.value = 0
  progressTotal.value = 0
  busy.value = true
  try {
    const result = await api.speak({
      text: previewInput.value,
      jobId,
      options: { speaker: record.speakerId }
    })
    await playAudio(result.audioId, result.mime)
    await refreshBudget()
    showNotice(result.cached ? '已命中本地缓存' : `已合成 ${result.chars} 字`)
  } catch (e) {
    showError(e)
  } finally {
    currentJobId.value = ''
    busy.value = false
  }
}

async function cancelSpeak(): Promise<void> {
  if (!currentJobId.value) return
  const jobId = currentJobId.value
  try {
    await api.cancel(jobId)
    showNotice('已取消本次合成')
  } catch (e) {
    showError(e)
  } finally {
    currentJobId.value = ''
  }
}

function activateClone(record: VoiceCloneRecord): void {
  askConfirm(
    {
      title: '首次正式合成（转正）',
      message: `确认使用「${record.displayName}」进行首次正式合成？\n\n这一步会让供应商将音色转正并收取音色槽位费，之后该 ID 不能再次复刻。`,
      confirmText: '转正并启用'
    },
    () => doActivateClone(record)
  )
}

async function doActivateClone(record: VoiceCloneRecord): Promise<void> {
  busy.value = true
  try {
    const result = await api.clone.activate({
      speakerId: record.speakerId,
      confirmSlotFee: true,
      text: previewInput.value
    })
    await playAudio(result.audioId, result.mime)
    await refreshClones()
    await refreshBudget()
    showNotice('克隆音色已转正并启用')
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

async function refreshClone(record: VoiceCloneRecord): Promise<void> {
  busy.value = true
  try {
    await api.clone.status(record.speakerId)
    await refreshClones()
    showNotice('克隆状态已刷新')
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

function deleteClone(record: VoiceCloneRecord): void {
  askConfirm(
    {
      title: '删除克隆记录',
      message: `删除本地克隆记录「${record.displayName}」？\n\n只会清理本地样本、试听和启用状态，供应商侧音色可能仍保留。`,
      confirmText: '删除'
    },
    () => doDeleteClone(record)
  )
}

async function doDeleteClone(record: VoiceCloneRecord): Promise<void> {
  busy.value = true
  try {
    await api.clone.remove(record.speakerId)
    await refreshClones()
    showNotice('本地克隆记录已删除')
  } catch (e) {
    showError(e)
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void load()
  progressCleanup = api.onProgress((event) => {
    if (event.jobId === currentJobId.value) {
      progressDone.value = event.index
      progressTotal.value = event.total
    }
  })
})

onBeforeUnmount(() => {
  releaseAudio()
  if (clonePollTimer) clearTimeout(clonePollTimer)
  clearNoticeTimer()
  progressCleanup?.()
})
</script>

<style scoped>
/* 布局类保留在本页；颜色/圆角/字号/遮罩全部走 design token（docs/ui-style-guide.md）。
   白叠加用 --surface-*（深主题=白叠加、浅主题=黑叠加），语义状态用 --success/--warning/--danger/--info。 */
.page-head,
.section-head,
.key-row,
.budget-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.page-head h1,
.section-head h2 {
  margin: 0;
}

.page-sub,
.section-head p,
.field-hint,
.stat-hint {
  margin: 4px 0 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.field-hint.warning {
  color: var(--warning);
}

.radio-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 6px;
}

.radio-item {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: var(--text-sm);
}

.radio-item input[type='radio'] {
  width: 15px;
  height: 15px;
  margin: 0;
  accent-color: var(--accent);
  cursor: pointer;
}

.radio-item span {
  line-height: 1.4;
}

.radio-sub {
  margin: 8px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--border-muted);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}

.radio-sub-label {
  font-size: var(--text-sm);
  color: var(--text-muted);
}

.state-pill,
.key-state {
  padding: 6px 10px;
  border-radius: var(--radius-pill);
  background: var(--surface-2);
  color: var(--text-muted);
  font-size: var(--text-sm);
  white-space: nowrap;
}

.state-pill.ready {
  color: var(--success);
  background: var(--success-muted);
}

.tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  border-bottom: 1px solid var(--surface-2);
  padding-bottom: 10px;
}

.tab {
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  padding: 8px 14px;
}

.tab.active {
  color: var(--text-primary);
  background: var(--surface-3);
}

.tab-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 12px;
}

.stat-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.stat-label {
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.stat-card strong {
  font-size: var(--text-title);
}

.notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-radius: var(--radius-sm);
  background: var(--info-muted);
  border: 1px solid var(--info-border);
  color: var(--info);
}

.notice-error {
  background: var(--danger-muted);
  border-color: var(--danger-border);
  color: var(--danger);
}

/* 克隆向导内的提示条：与弹窗内容同宽、不参与页面级提示的布局 */
.clone-inline-notice {
  margin: 12px 0 0;
  font-size: var(--text-sm);
  line-height: var(--leading-normal);
}

.text-area {
  width: 100%;
  min-height: 96px;
  resize: vertical;
  margin-top: 12px;
}

.route-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
  margin-top: 12px;
}

.route-grid > div {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 14px;
  border-radius: var(--radius-md);
  background: var(--surface-1);
}

.route-grid code {
  overflow-wrap: anywhere;
}

.route-grid small {
  color: var(--text-muted);
}

.key-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.key-row {
  justify-content: flex-start;
}

.key-row .form-input {
  flex: 1;
  min-width: 220px;
}

/* 接口与模型高级区：固定两列。三项自适应会把输入框压得太窄，长 URL 读不全。 */
.advanced-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 16px;
}

.advanced-form .form-input {
  width: 100%;
  min-width: 0;
}

.voice-form {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 16px;
  margin-top: 16px;
}

.external-form {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 16px;
  margin-top: 16px;
  padding: 16px;
  border: 1px solid var(--surface-2);
  border-radius: var(--radius-md);
  background: var(--surface-1);
}

.external-form-result {
  grid-column: 1 / -1;
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--success-border);
  background: var(--success-muted);
  color: var(--success);
  font-size: var(--text-sm);
}

.external-form-result.warn {
  border-color: var(--warning-border);
  background: var(--warning-muted);
  color: var(--warning);
}

.external-status {
  margin: 12px 0 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}
.external-status.ok {
  border: 1px solid var(--success-border);
  background: var(--success-muted);
  color: var(--success);
}
.external-status.warn {
  border: 1px solid var(--warning-border);
  background: var(--warning-muted);
  color: var(--warning);
}

.external-form-error {
  /* 跨整行：错误在表单顶部，保存失败时不会被滚出视野 */
  grid-column: 1 / -1;
  margin: 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--danger-border);
  background: var(--danger-muted);
  color: var(--danger);
  font-size: var(--text-sm);
}

.external-form-actions {
  /* form-group 默认是 column，这里要恢复成一行并占满整行，
     否则「取消 / 测试连接 / 保存实例」会被拉成竖排且左右不对齐 */
  grid-column: 1 / -1;
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.external-form-actions .btn {
  min-width: 96px;
}

.external-form-wide {
  /* 查询接口那一组要占满整行，给输入框+按钮+结果列表留足宽度 */
  grid-column: 1 / -1;
}

.profiles-query-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.profiles-query-row .form-input {
  flex: 1;
}

.profiles-query-row .btn {
  flex: none;
}

.profiles-result {
  margin-top: 10px;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
}

.profiles-result-head {
  margin: 0 0 8px;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.profiles-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 8px;
}

.profile-chip {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;
}

.profile-chip:hover:not(:disabled) {
  border-color: var(--accent);
}

.profile-chip.picked {
  border-color: var(--accent);
}

.profile-chip.disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.profile-name {
  font-size: var(--text-sm);
  font-weight: 600;
}

.profile-meta {
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.profile-unusable {
  font-size: var(--text-xs);
  color: var(--warning);
}

.external-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 14px;
}

.external-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px;
  border: 1px solid var(--surface-2);
  border-radius: var(--radius-md);
  background: var(--surface-1);
}

.range {
  width: 100%;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}

.budget-row {
  justify-content: flex-start;
  margin-top: 14px;
}

.budget-row .form-input {
  width: 180px;
}

.clone-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 14px;
}

.clone-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px;
  border: 1px solid var(--surface-2);
  border-radius: var(--radius-md);
  background: var(--surface-1);
}

.clone-main {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.clone-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.clone-status {
  padding: 3px 8px;
  border-radius: var(--radius-pill);
  background: var(--surface-2);
  font-size: var(--text-xs);
}

.clone-status.training {
  color: var(--warning);
}

.clone-status.success,
.clone-status.active {
  color: var(--success);
}

.clone-status.failed {
  color: var(--danger);
}

.clone-meta,
.empty-clone {
  color: var(--text-muted);
  font-size: var(--text-sm);
  overflow-wrap: anywhere;
}

.clone-error {
  color: var(--danger);
  font-size: var(--text-sm);
}

/* 对账结论：按判定结果着色，一眼看出哪条和远端不一致 */
.clone-reconcile {
  font-size: var(--text-sm);
  color: var(--text-muted);
}

.clone-reconcile.remote-ok {
  color: var(--success);
}

.clone-reconcile.remote-missing,
.clone-reconcile.remote-failed {
  color: var(--danger);
}

.clone-reconcile.remote-changed {
  color: var(--warning);
}

/* 卡片标题右侧的动作组 */
.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.clone-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.empty-clone {
  margin-top: 14px;
  padding: 24px;
  border: 1px dashed var(--border);
  border-radius: var(--radius-md);
  text-align: center;
}

.modal-mask {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--overlay-dim);
  backdrop-filter: blur(6px);
}

.clone-modal {
  width: min(720px, 100%);
  max-height: min(86vh, 900px);
  overflow: auto;
  padding: 20px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-lg);
}

.modal-head,
.sample-box,
.consent-row,
.wizard-status,
.modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.modal-head {
  align-items: flex-start;
}

.modal-head h2 {
  margin: 0;
}

.modal-head p {
  margin: 5px 0 0;
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.clone-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  margin-top: 18px;
}

.form-span {
  grid-column: 1 / -1;
}

.sample-box,
.consent-row,
.wizard-status {
  justify-content: flex-start;
  margin-top: 14px;
  padding: 12px;
  border-radius: var(--radius-md);
  background: var(--surface-1);
}

.sample-box {
  justify-content: space-between;
}

.sample-box > div {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.sample-box span {
  color: var(--text-muted);
  font-size: var(--text-sm);
}

.consent-row {
  align-items: flex-start;
  line-height: var(--leading-normal);
}

.wizard-status {
  flex-direction: column;
  align-items: flex-start;
}

.modal-foot {
  justify-content: flex-end;
  margin-top: 18px;
}

@media (max-width: 720px) {
  .page-head,
  .section-head,
  .key-row {
    align-items: flex-start;
    flex-direction: column;
  }

  .key-row .form-input {
    width: 100%;
    min-width: 0;
  }

  .clone-row {
    align-items: flex-start;
    flex-direction: column;
  }

  .clone-actions {
    justify-content: flex-start;
  }

  .clone-form {
    grid-template-columns: 1fr;
  }

  /* 窄屏回落单列，避免两列输入框被压到读不全 URL */
  .advanced-form {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
