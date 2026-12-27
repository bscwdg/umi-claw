<!--
  src/views/agents/AgentsPage.vue —— 多 Agent 管理页
  P1a 只读名册/详情；P1b 增加协作配置、渠道绑定、创建/编辑/删除、系统默认。
  写操作全部经宿主 IPC → 官方 CLI / config patch，本页不直接改 openclaw.json。
-->
<template>
  <div class="page-container agents-page">
    <header class="page-head">
      <div>
        <h1>Agent 管理</h1>
        <p class="page-sub">名册、协作关系、渠道路由与 Agent 生命周期</p>
      </div>
      <div class="agents-actions">
        <button type="button" class="btn" :disabled="loading || busy" @click="load">刷新</button>
        <button type="button" class="btn" :disabled="busy" @click="showTeamCreate = !showTeamCreate">
          创建团队
        </button>
        <button type="button" class="btn btn-primary" :disabled="busy" @click="showCreate = !showCreate">
          + 新建 Agent
        </button>
      </div>
    </header>

    <DismissibleAlert v-if="error" type="danger" @dismiss="error = ''">{{ error }}</DismissibleAlert>

    <section class="card agents-acp">
      <div class="agents-detail-head">
        <div>
          <div class="agents-acp-title-row">
            <h2>外部 ACP Agent（acpx）</h2>
            <div
              ref="acpHelpRoot"
              class="agents-acp-help"
              @mouseenter="onAcpHelpEnter"
              @mouseleave="onAcpHelpLeave"
            >
              <button
                type="button"
                class="btn btn-icon btn-sm agents-acp-help-trigger"
                :aria-expanded="acpHelpVisible"
                aria-controls="agents-acp-help-tooltip"
                aria-label="这些按钮分别做什么？"
                @click="toggleAcpHelpPin"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.4" />
                  <circle cx="8" cy="5.2" r="0.9" fill="currentColor" stroke="none" />
                  <path
                    d="M8 7.7v3.4"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                  />
                </svg>
              </button>
              <div
                v-if="acpHelpVisible"
                id="agents-acp-help-tooltip"
                class="agents-acp-help-popover"
                role="region"
                aria-label="ACP 按钮说明"
              >
                <p class="agents-acp-help-title">这些按钮分别做什么？</p>
                <ul>
                  <li>
                    <strong>安装与初始化</strong>（两个入口）：「安装」把外部命令（如 kimi）装到本机；「初始化」引导完成登录并确认 acpx 能拉起它，解决「引擎在不在、能不能用」。
                  </li>
                  <li>
                    <strong>加入名册</strong>：把该引擎任命给下方名册里的一个 Agent（写入它的 ACP 运行时）。之后在名册卡片点「直接对话」，消息会真正交给这个外部引擎回答，而不是内置模型；若名册中已有协调者，还会自动把它加入这些协调者的委派白名单。若还没有同名 Agent，会先引导新建。
                  </li>
                </ul>
                <p class="text-muted text-sm">
                  建议顺序：先安装并在终端完成登录 → 初始化确认就绪 → 再「加入名册」。本页直接对话会按新配置自动使用新会话；网关侧的协调者委派或在途会话若未生效，重启网关后加载新配置。名册卡片上的紫色「ACP · 名称」徽标表示它已接入外部引擎。
                </p>
              </div>
            </div>
          </div>
          <p class="text-muted text-sm">
            通过 OpenClaw 的 acpx 运行时接入本机 DeepSeek Harness、Kimi、智谱 GLM、Claude、Codex、Qoder CN、TRAE、Cline、CodeBuddy；未安装的官方 CLI 可应用内一键安装；应用配置时若网关正在运行会自动重启，未运行则需手动启动；已就绪时无需重复操作
          </p>
        </div>
        <div class="agents-actions">
          <button type="button" class="btn btn-sm" :disabled="acpLoading || acpBusy" @click="loadAcpStatus">
            {{ acpLoading ? '检测中…' : '刷新检测' }}
          </button>
          <button
            type="button"
            class="btn btn-sm"
            :class="{ 'btn-primary': !acpReady }"
            :disabled="acpBusy || anyHarnessInitBusy(harnessBusy) || anyInstallBusy"
            @click="setupAcp"
          >
            {{ acpBusy ? '处理中…' : acpButtonLabel }}
          </button>
        </div>
      </div>
      <DismissibleAlert v-if="acpError" type="danger" @dismiss="acpError = ''">{{ acpError }}</DismissibleAlert>
      <template v-if="acpStatus">
        <p class="text-muted text-sm agents-acp-status">
          ACP：{{ acpStatus.acpEnabled ? '已启用' : '未启用' }} · 后端：{{ acpStatus.backend || '未设置' }}
          · acpx 插件：
          {{ acpStatus.pluginEntryPresent ? (acpStatus.pluginEnabled ? '已启用' : '已配置未启用') : '未配置条目' }}
          · 状态：{{ acpStatus.ready ? '就绪' : '未就绪' }}
          <span v-if="acpStatus.pluginDenied"> · acpx 被 plugins.deny 拦截</span>
          <span v-if="acpStatus.pluginAllowed === false"> · acpx 不在 plugins.allow 白名单</span>
        </p>
        <p class="text-muted text-sm agents-acp-status">
          健康探针目标：{{ acpStatus.probeAgent || 'acpx 默认' }}（仅测 ACP 握手，不代表模型已认证可用）
        </p>
        <div class="agents-acp-list">
          <div v-for="agent in acpStatus.agents" :key="agent.id" class="agents-acp-item">
            <div class="agents-acp-head">
              <strong>{{ agent.label }}</strong>
              <span class="text-muted text-sm">{{ agent.id }}</span>
              <span class="badge" :class="agent.detected ? 'badge-green' : 'badge'">
                {{ agent.detected ? '已检测到命令' : '未检测到命令' }}
              </span>
              <span v-if="agent.mode === 'custom' && agent.configured" class="badge badge-blue">已配置</span>
              <span v-else-if="agent.mode === 'builtin'" class="badge">内置别名</span>
              <span v-if="!agent.allowed" class="badge badge-yellow">不在 acp.allowedAgents</span>
              <span v-if="agent.argsWarning" class="badge badge-yellow">启动参数待规范化</span>
              <span v-if="agent.commandWarning" class="badge badge-yellow">启动命令不安全</span>
              <button
                v-if="agent.installable && !agent.detected"
                type="button"
                class="btn btn-sm"
                :disabled="acpBusy || anyHarnessInitBusy(harnessBusy) || anyInstallBusy"
                @click="installAgent(agent.id)"
              >
                {{ acpInstallButtonText(Boolean(installBusy[agent.id])) }}
              </button>
              <span v-if="enrolledAcpHarness.has(agent.id)" class="badge badge-green">已入名册</span>
              <button
                v-else
                type="button"
                class="btn btn-sm btn-primary"
                :disabled="Boolean(enrollBusy[agent.id]) || acpBusy"
                :title="rosterAgentForHarness(agent.id) ? '把该 Agent 标记为 ACP runtime 并可纳入协作' : '名册中暂无同名 Agent，点击后可先新建'"
                @click="enrollHarness(agent.id)"
              >
                {{ enrollBusy[agent.id] ? '加入中…' : '加入名册' }}
              </button>
            </div>
            <div class="agents-acp-meta text-muted text-sm">
              适配器：
              <code v-if="agent.command">{{ agent.command }} {{ agent.args.join(' ') }}</code>
              <span v-else>acpx 内置别名</span>
            </div>
            <div v-if="agent.harness" class="agents-acp-harness">
              <div class="agents-acp-harness-head">
                <span class="badge" :class="agent.harness.ready ? 'badge-green' : 'badge-yellow'">
                  {{ agent.harness.ready ? 'Harness 就绪' : 'Harness 未就绪' }}
                </span>
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  :disabled="acpBusy || anyHarnessInitBusy(harnessBusy) || anyInstallBusy"
                  @click="openConnectWizard(agent.id)"
                >
                  {{ agent.harness?.ready ? '重新配置 / 登录' : '接入向导' }}
                </button>
                <button
                  type="button"
                  class="btn btn-sm"
                  :disabled="acpBusy || anyHarnessInitBusy(harnessBusy) || anyInstallBusy"
                  title="直接运行 Harness 初始化与真实对话验证（高级）"
                  @click="initHarness(agent.id)"
                >
                  {{ acpHarnessButtonText(agent, Boolean(harnessBusy[agent.id])) }}
                </button>
              </div>
              <div class="agents-acp-meta text-muted text-sm">
                模型：
                <code v-if="agent.harness.model">{{ formatHarnessModelText(agent.harness) }}</code>
                <span v-else>未配置</span>
              </div>
              <div class="agents-acp-meta text-muted text-sm">
                认证：{{ agent.harness.authDetail }}
              </div>
              <p v-if="agent.harness.error" class="text-muted text-sm agents-acp-note">
                {{ agent.harness.error }}
              </p>
              <p v-if="agent.harness.hint" class="text-muted text-sm agents-acp-note">
                {{ agent.harness.hint }}
              </p>
            </div>
            <p v-if="agent.note" class="text-muted text-sm agents-acp-note">{{ agent.note }}</p>
            <p v-if="agent.argsWarning" class="text-muted text-sm agents-acp-note">
              {{ agent.argsWarning }}
            </p>
            <p v-if="agent.commandWarning" class="text-muted text-sm agents-acp-note">
              {{ agent.commandWarning }}
            </p>
            <p v-if="agent.installHint && !agent.detected" class="text-muted text-sm agents-acp-note">
              安装 / 登录指引：{{ agent.installHint }}
            </p>
          </div>
        </div>
      </template>
      <p v-else-if="acpLoading" class="text-muted text-sm">正在检测本机外部 Agent…</p>
    </section>

    <section v-if="showCreate" class="card agents-create">
      <div class="agents-detail-head">
        <div>
          <h2>新建 Agent</h2>
          <p class="text-muted text-sm">走官方 agents add；创建后自动出现在名册</p>
        </div>
        <button type="button" class="btn" :disabled="busy" @click="showCreate = false">取消</button>
      </div>
      <div class="agents-form-grid">
        <label class="agents-field">
          <span>Agent ID</span>
          <input v-model="newId" class="form-input" placeholder="例如 researcher" />
        </label>
        <label class="agents-field">
          <span>显示名（可选）</span>
          <input v-model="newName" class="form-input" placeholder="留空使用 ID" />
        </label>
        <label class="agents-field">
          <span>Workspace（可选，绝对路径）</span>
          <input v-model="newWorkspace" class="form-input" placeholder="留空使用默认 workspace-<id>" />
        </label>
        <label class="agents-field">
          <span>模型（可选）</span>
          <input v-model="newModel" class="form-input" placeholder="provider/model" />
        </label>
        <label class="agents-field">
          <span>角色模板（可选）</span>
          <select v-model="newRole" class="form-select">
            <option value="">普通 Agent</option>
            <option value="coordinator">coordinator（首席协调）</option>
            <option value="researcher">researcher</option>
            <option value="writer">writer</option>
            <option value="reviewer">reviewer</option>
          </select>
        </label>
      </div>
      <div class="agents-actions">
        <button type="button" class="btn btn-primary" :disabled="busy" @click="createAgent">
          {{ busy ? '创建中…' : '创建 Agent' }}
        </button>
      </div>
      <p class="text-muted text-sm">
        ID 只支持小写字母、数字、连字符和下划线；保留 ID（openclaw / crestodian）和已存在的 ID 会被拒绝。
      </p>
      <p v-if="newRole" class="text-muted text-sm">
        角色模板需要临时停止网关，创建完成后会自动重新启动（若原本在运行）。
      </p>
    </section>

    <section v-if="showTeamCreate" class="card agents-create">
      <div class="agents-detail-head">
        <div>
          <h2>创建协作团队</h2>
          <p class="text-muted text-sm">官方 agents team create：coordinator + researcher + writer + reviewer</p>
        </div>
        <button type="button" class="btn" :disabled="busy" @click="showTeamCreate = false">取消</button>
      </div>
      <div class="agents-form-grid">
        <label class="agents-field">
          <span>团队 ID 前缀（可选）</span>
          <input v-model="teamPrefix" class="form-input" placeholder="例如 team" />
        </label>
        <label class="agents-field">
          <span>Workspace 根目录（可选，绝对路径）</span>
          <input v-model="teamWorkspaceRoot" class="form-input" placeholder="留空使用 OpenClaw 默认" />
        </label>
      </div>
      <div class="agents-actions">
        <button type="button" class="btn btn-primary" :disabled="busy" @click="askCreateTeam">
          {{ busy ? '处理中…' : '创建协作团队' }}
        </button>
      </div>
      <p class="text-muted text-sm">
        需要临时停止网关；现有 Agent 保留，系统默认 owner 保持不变。协调者会单独创建，Umi 默认聊天入口不会自动切换。
      </p>
    </section>

    <div v-if="loading && !roster" class="card empty-card">
      <p class="empty-desc">正在读取 Agent 名册…</p>
    </div>

    <template v-else-if="roster">
      <div v-if="roster.warnings.length" class="alert agents-warning">
        <div v-for="(warning, index) in roster.warnings" :key="index">{{ warning }}</div>
      </div>

      <div class="grid-3 agents-stats">
        <div class="card agents-stat">
          <span class="text-sm text-muted">Agent 总数</span>
          <strong class="agents-stat-value">{{ roster.agents.length }}</strong>
        </div>
        <div class="card agents-stat">
          <span class="text-sm text-muted">系统默认 Agent</span>
          <strong class="agents-stat-value">{{ roster.systemAgentId || '未设置' }}</strong>
        </div>
        <div class="card agents-stat">
          <span class="text-sm text-muted">可委派（协调者）</span>
          <strong class="agents-stat-value">{{ coordinatorCount }}</strong>
        </div>
      </div>

      <div v-if="!roster.agents.length" class="card empty-card">
        <p class="empty-title">还没有配置 Agent</p>
        <p class="empty-desc">请先在 OpenClaw 中完成初始化，或到 OpenClaw Web 界面创建 Agent。</p>
      </div>

      <template v-else>
        <p class="text-muted text-sm agents-roster-hint">
          下方是已登记的「Agent 名册」。紫色 <span class="badge badge-acp">ACP · 名称</span> 徽标表示该 Agent 已通过上方「加入名册」接入外部引擎，点「直接对话」会由该引擎（如 Kimi/Claude）回答，而非内置模型。
        </p>

        <div class="agents-layout">
        <section class="agents-roster" aria-label="Agent 名册">
          <div
            v-for="agent in roster.agents"
            :key="agent.id"
            class="agents-card"
            :class="{ 'agents-card-active': agent.id === selectedId }"
            role="button"
            tabindex="0"
            @click="selectedId = agent.id"
            @keydown.enter.prevent="selectedId = agent.id"
            @keydown.space.prevent="selectedId = agent.id"
          >
            <div class="agents-card-head">
              <span class="agents-avatar">{{ initialOf(agent) }}</span>
              <span class="agents-card-title">
                <strong>{{ agent.name }}</strong>
                <span class="text-muted text-sm">{{ agent.id }}</span>
              </span>
              <span v-if="agent.isDefault" class="badge badge-green">默认</span>
              <span v-if="agent.runtime?.kind === 'acp'" class="badge badge-acp">
                ACP · {{ agent.runtime.acpAgent || agent.id }}
              </span>
              <span v-if="agent.allowAgents.length" class="badge badge-blue">协调者</span>
              <span v-if="agent.managedBy === 'character'" class="badge">角色托管</span>
              <span v-if="agent.degraded" class="badge badge-yellow">降级</span>
            </div>
            <div class="agents-card-meta text-muted text-sm">
              <span>{{ agent.model || '继承默认模型' }}</span>
              <span>{{ agent.workspace || '默认 workspace' }}</span>
            </div>
            <div class="agents-card-meta text-muted text-sm">
              <span>渠道绑定 {{ agent.bindings.length }}</span>
              <span>可委派 {{ agent.allowAgents.length }}</span>
            </div>
          </div>
        </section>

        <section v-if="selectedAgent" class="card agents-detail">
          <div class="agents-detail-head">
            <div>
              <h2>{{ selectedAgent.name }}</h2>
              <p class="text-muted text-sm">
                {{ selectedAgent.id }} · {{ selectedAgent.isDefault ? '系统默认' : '非默认' }}
                <template v-if="selectedAgent.managedBy === 'character'"> · 由大肥鱼模块托管</template>
              </p>
            </div>
            <div class="agents-actions">
              <button
                v-if="selectedAgent.managedBy !== 'character'"
                type="button"
                class="btn btn-sm btn-primary"
                @click="toggleChat"
              >
                {{ chatOpen ? '收起对话' : '直接对话' }}
              </button>
              <button type="button" class="btn btn-sm" @click="openWeb">打开 Web 界面</button>
              <button
                type="button"
                class="btn btn-sm"
                :disabled="busy || !canEdit"
                @click="editing ? cancelEdit() : startEdit()"
              >
                {{ editing ? '取消编辑' : '编辑基础信息' }}
              </button>
              <button
                type="button"
                class="btn btn-sm"
                :disabled="busy || !selectedAgent || selectedAgent.isDefault"
                @click="saveDefault"
              >
                设为系统默认
              </button>
              <button
                type="button"
                class="btn btn-sm btn-danger"
                :disabled="busy || !canDelete"
                :title="deleteHint"
                @click="askDelete"
              >
                删除 Agent
              </button>
            </div>
          </div>

          <section v-if="chatOpen" class="agents-section agents-chat">
            <div class="agents-detail-head">
              <div>
                <h3 class="agents-section-title">直接对话 · {{ selectedAgent.name }}</h3>
                <p v-if="selectedAgent.runtime?.kind === 'acp'" class="text-muted text-sm">
                  该 Agent 为 ACP runtime：消息经 Gateway <code>agent</code> 方法交给
                  {{ selectedAgent.runtime.acpAgent || selectedAgent.id }} harness（Full access、非沙箱、不覆盖 model），
                  并校验会话确为 ACP runtime。
                </p>
                <p v-else class="text-muted text-sm">
                  向 {{ selectedAgent.id }} 发消息；团队/子代理从 Coordinator 对话启动，长任务会持续等待，可随时停止。
                </p>
              </div>
              <button type="button" class="btn btn-sm" :disabled="chatSending" @click="closeChat">
                关闭对话
              </button>
            </div>
            <div ref="chatLogRef" class="agents-chat-messages" role="log" aria-live="polite">
              <p v-if="!chatMessages.length" class="text-muted text-sm">还没有消息。发送第一条消息开始对话。</p>
              <div
                v-for="(message, index) in chatMessages"
                :key="index"
                class="agents-chat-msg"
                :class="'agents-chat-' + message.role"
              >
                <span class="agents-chat-role">{{ message.role === 'user' ? '我' : selectedAgent.name }}</span>
                <div class="agents-chat-text">
                  {{ message.text || (message.pending ? '思考中…' : '') }}
                </div>
              </div>
            </div>
            <DismissibleAlert v-if="chatError" type="danger" @dismiss="chatError = ''">{{ chatError }}</DismissibleAlert>
            <textarea
              v-model="chatDraft"
              class="form-textarea"
              rows="3"
              placeholder="给这个 Agent 发消息…"
              :disabled="chatSending"
            ></textarea>
            <div class="agents-actions">
              <button
                type="button"
                class="btn btn-primary"
                :disabled="chatSending || !chatDraft.trim()"
                @click="sendChat"
              >
                {{ chatSending ? '运行中…' : '发送' }}
              </button>
              <button v-if="chatSending" type="button" class="btn btn-danger" @click="stopChat">
                停止
              </button>
              <button
                type="button"
                class="btn"
                :disabled="chatSending || !chatMessages.length"
                @click="clearChat"
              >
                清空对话
              </button>
            </div>
            <p v-if="selectedAgent.runtime?.kind === 'acp'" class="text-muted text-sm">
              「清空对话」只清除本地面板显示；ACP 持久会话与 harness 上下文仍保留，修改 ACP 配置（harness/目录/模式）后会自动使用新会话。
            </p>
          </section>

          <section class="agents-section">
            <h3 class="agents-section-title">基本信息</h3>
            <template v-if="editing">
              <div class="agents-form-grid">
                <label class="agents-field">
                  <span>显示名</span>
                  <input v-model="editName" class="form-input" />
                </label>
                <label class="agents-field">
                  <span>模型（留空继承默认）</span>
                  <input v-model="editModel" class="form-input" placeholder="provider/model" />
                </label>
                <label class="agents-field">
                  <span>Workspace（绝对路径）</span>
                  <input v-model="editWorkspace" class="form-input" />
                </label>
              </div>
              <div class="agents-actions">
                <button type="button" class="btn btn-sm btn-primary" :disabled="busy" @click="saveEdit">
                  保存基础信息
                </button>
                <button type="button" class="btn btn-sm" :disabled="busy" @click="cancelEdit">取消</button>
              </div>
            </template>
            <dl v-else class="agents-fields">
              <div>
                <dt>运行时</dt>
                <dd>
                  <span v-if="selectedAgent.runtime?.kind === 'acp'" class="badge badge-acp">
                    ACP harness · {{ selectedAgent.runtime.acpAgent || selectedAgent.id }}
                    · {{ selectedAgent.runtime.backend || 'acpx' }}
                    · {{ selectedAgent.runtime.mode || 'persistent' }}
                  </span>
                  <span v-else>内置 OpenClaw runtime</span>
                  <span v-if="selectedAgent.runtime?.cwd" class="text-muted text-sm agents-break">
                    工作目录 {{ selectedAgent.runtime.cwd }}
                  </span>
                </dd>
              </div>
              <div>
                <dt>模型</dt>
                <dd>{{ selectedAgent.model || (selectedAgent.runtime?.kind === 'acp' ? '由 ACP harness 自身决定（不覆盖 model）' : '继承默认模型') }}</dd>
              </div>
              <div>
                <dt>Workspace</dt>
                <dd class="agents-break">{{ selectedAgent.workspace || '未配置' }}</dd>
              </div>
              <div>
                <dt>Agent Dir</dt>
                <dd class="agents-break">{{ selectedAgent.agentDir || '未配置' }}</dd>
              </div>
              <div>
                <dt>技能</dt>
                <dd>
                  {{
                    selectedAgent.skills === undefined
                      ? '继承默认'
                      : selectedAgent.skills.length
                        ? selectedAgent.skills.join('、')
                        : '空（不加载技能）'
                  }}
                </dd>
              </div>
            </dl>
          </section>

          <section class="agents-section">
            <h3 class="agents-section-title">协作关系</h3>
            <template v-if="canEdit">
              <div class="agents-check-list">
                <label v-for="agent in roster.agents" :key="agent.id" class="agents-check">
                  <input v-model="collabDraft" type="checkbox" :value="agent.id" />
                  <span>
                    {{ agent.name }}
                    <span class="text-muted text-sm">
                      ({{ agent.id }}{{ agent.id === selectedAgent.id ? ' · 自己' : '' }})
                    </span>
                  </span>
                </label>
              </div>
              <label class="agents-field">
                <span>委托模式</span>
                <select v-model="delegationDraft" class="form-select">
                  <option value="">默认（不设置）</option>
                  <option value="prefer">prefer（提示优先委派）</option>
                  <option value="suggest">suggest（仅建议）</option>
                </select>
              </label>
              <div class="agents-actions">
                <button type="button" class="btn btn-sm btn-primary" :disabled="busy" @click="saveCollaboration">
                  保存协作配置
                </button>
              </div>
              <p class="text-muted text-sm">
                保存后请重启网关生效。专家应保持可委派为空，避免递归派活。
              </p>
            </template>
            <p v-else class="text-muted text-sm">大肥鱼由角色模块托管，协作配置在此只读。</p>
          </section>

          <section class="agents-section">
            <h3 class="agents-section-title">渠道绑定</h3>
            <DismissibleAlert
              v-if="channelsError"
              type="danger"
              @dismiss="channelsError = ''"
            >{{ channelsError }}</DismissibleAlert>
            <p v-if="channelsLoading && !channels.length" class="text-muted text-sm">正在读取渠道…</p>
            <p v-else-if="channelsLoadFailed" class="text-muted text-sm">读取渠道绑定失败，请点击「刷新」重试。</p>
            <p v-else-if="!channels.length" class="text-muted text-sm">当前没有可用的外部渠道配置。</p>
            <template v-else>
              <div class="agents-check-list">
                <label v-for="channel in channels" :key="channel.id" class="agents-check">
                  <input
                    v-model="channelDraft"
                    type="checkbox"
                    :value="channel.id"
                    :disabled="!canEdit || (channel.blockedReason !== null && !channel.bound)"
                  />
                  <span>
                    {{ channel.label }}
                    <span class="text-muted text-sm">
                      ({{ channel.id }}{{ channel.accounts.length ? ` · ${channel.accounts.join(', ')}` : '' }})
                    </span>
                    <span v-if="channel.blockedReason" class="text-muted text-sm">
                      ·
                      {{
                        channel.blockedReason === 'multi-account'
                          ? '多账号渠道需在 OpenClaw 侧配置'
                          : `已被 ${channel.blockedBy || '其它 Agent'} 占用`
                      }}
                    </span>
                  </span>
                </label>
              </div>
              <div v-if="canEdit" class="agents-actions">
                <button type="button" class="btn btn-sm btn-primary" :disabled="busy || channelsLoading" @click="saveChannels">
                  保存渠道绑定
                </button>
              </div>
              <p v-else class="text-muted text-sm">大肥鱼的渠道请在大肥鱼页面管理。</p>
              <p class="text-muted text-sm">仅管理 channel 级绑定，不抢其它 Agent 已有路由。</p>
            </template>
          </section>
        </section>
        </div>
      </template>
    </template>

    <ConfirmDialog
      v-model:visible="confirmVisible"
      :title="confirmTitle"
      :message="confirmMessage"
      :danger="confirmDanger"
      :confirm-text="confirmText"
      cancel-text="取消"
      @confirm="runConfirmedAction"
      @cancel="cancelConfirmedAction"
    />

    <AgentConnectWizard
      v-model:visible="connectWizardVisible"
      :agent-id="connectAgentId"
      :acp-status="acpStatus"
      :run-init="initHarness"
      :run-install="installAgent"
      :refresh-status="fetchAcpStatus"
      @completed="loadAcpStatus"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import ConfirmDialog from '@/views/components/ConfirmDialog.vue'
import DismissibleAlert from '@/views/components/DismissibleAlert.vue'
import AgentConnectWizard from './AgentConnectWizard.vue'
import { showToast } from '@/composables/useToast'
import { executeAcpHarnessInit, executeAcpInstall } from './acpHarnessInit'
import {
  acpHarnessButtonText,
  acpInstallButtonText,
  formatHarnessModelText,
  anyHarnessInitBusy
} from './acpHarnessInit'
import type {
  AcpInstallResultView,
  AcpStatusView,
  AgentChannelView,
  AgentRosterItem,
  AgentRosterView,
  AgentsChatEvent
} from '../../../electron/main/agents/types'

interface ChatMessage {
  role: 'user' | 'assistant'
  text: string
  pending?: boolean
}

const roster = ref<AgentRosterView | null>(null)
const loading = ref(false)
const error = ref('')
const selectedId = ref('')
const busy = ref(false)

const acpStatus = ref<AcpStatusView | null>(null)
const acpReady = computed(() => Boolean(acpStatus.value?.ready))
const acpLoading = ref(false)
const acpBusy = ref(false)
const acpError = ref('')
const acpHelpRoot = ref<HTMLDivElement | null>(null)
const acpHelpHover = ref(false)
const acpHelpPinned = ref(false)
const acpHelpSuppressed = ref(false)
const acpHelpVisible = computed(
  () => acpHelpPinned.value || (acpHelpHover.value && !acpHelpSuppressed.value)
)
function onAcpHelpEnter() {
  acpHelpHover.value = true
  acpHelpSuppressed.value = false
}
function onAcpHelpLeave() {
  acpHelpHover.value = false
  acpHelpSuppressed.value = false
}
function closeAcpHelp() {
  acpHelpPinned.value = false
  acpHelpHover.value = false
  acpHelpSuppressed.value = true
}
function toggleAcpHelpPin() {
  if (acpHelpPinned.value) {
    closeAcpHelp()
    return
  }
  acpHelpPinned.value = true
  acpHelpSuppressed.value = false
}
function handleAcpHelpKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && acpHelpVisible.value) closeAcpHelp()
}
function handleAcpHelpOutside(event: PointerEvent) {
  if (!acpHelpVisible.value) return
  const target = event.target as Node | null
  if (target && acpHelpRoot.value?.contains(target)) return
  closeAcpHelp()
}
const harnessBusy = ref<Record<string, boolean>>({})
const installBusy = ref<Record<string, boolean>>({})
const enrollBusy = ref<Record<string, boolean>>({})
/** 无名册同名 Agent 时，先打开新建框并记下待入列的 harness id，创建成功后自动续跑 */
const pendingEnrollHarness = ref('')
const anyInstallBusy = computed(() => Object.values(installBusy.value).some(Boolean))
/** 已在名册中且已是 ACP runtime 的 harness id，用于把「加入名册」变为已入列态 */
const enrolledAcpHarness = computed<Set<string>>(() => {
  const set = new Set<string>()
  for (const agent of roster.value?.agents ?? []) {
    if (agent.runtime?.kind === 'acp' && agent.runtime.acpAgent) set.add(agent.runtime.acpAgent)
  }
  return set
})
/** 该 ACP harness 是否已有同名名册 Agent（可直接标记 runtime）；否则提示先新建 Agent */
function rosterAgentForHarness(harnessId: string): AgentRosterItem | undefined {
  return (
    roster.value?.agents.find((agent) => agent.id === harnessId) ??
    roster.value?.agents.find((agent) => agent.runtime?.acpAgent === harnessId)
  )
}
let acpStatusRequest = 0

const showCreate = ref(false)
const newId = ref('')
const newName = ref('')
const newWorkspace = ref('')
const newModel = ref('')
const newRole = ref('')
const showTeamCreate = ref(false)
const teamPrefix = ref('')
const teamWorkspaceRoot = ref('')

const editing = ref(false)
const editName = ref('')
const editModel = ref('')
const editWorkspace = ref('')

const collabDraft = ref<string[]>([])
const delegationDraft = ref<'' | 'prefer' | 'suggest'>('')

const channels = ref<AgentChannelView[]>([])
const channelDraft = ref<string[]>([])
const channelsLoading = ref(false)
const channelsError = ref('')
const channelsLoadFailed = ref(false)
let channelRequest = 0

const chatOpen = ref(false)
const chatAgentId = ref('')
const chatMessages = ref<ChatMessage[]>([])
const chatDraft = ref('')
const chatSending = ref(false)
const chatRunId = ref('')
const chatError = ref('')
const chatLogRef = ref<HTMLDivElement | null>(null)
let chatCleanup: (() => void) | null = null
let chatGeneration = 0
let chatDisposed = false
let pendingChatEvents: AgentsChatEvent[] = []

const confirmVisible = ref(false)
const confirmTitle = ref('请确认')
const confirmMessage = ref('')
const confirmDanger = ref(false)
const confirmText = ref('确定')
const confirmAction = ref<'delete' | 'create-role' | 'create-team' | null>(null)

/** 统一接入向导：当前 Agent 与显隐；向导内部完成登录/Key/验证，完成后刷新本页状态 */
const connectWizardVisible = ref(false)
const connectAgentId = ref('')
function openConnectWizard(agentId: string) {
  connectAgentId.value = agentId
  connectWizardVisible.value = true
}

const selectedAgent = computed<AgentRosterItem | null>(
  () => roster.value?.agents.find((agent) => agent.id === selectedId.value) ?? null
)

const coordinatorCount = computed(
  () => roster.value?.agents.filter((agent) => agent.allowAgents.length > 0).length ?? 0
)

const acpButtonLabel = computed(() => {
  const status = acpStatus.value
  if (!status || !status.pluginEntryPresent) return '安装/启用 acpx 并配置'
  if (!acpReady.value) return '应用 ACP 配置'
  return '修复 ACP 配置'
})

const canEdit = computed(() => Boolean(selectedAgent.value) && !selectedAgent.value?.managedBy)

const deleteHint = computed(() => {
  const agent = selectedAgent.value
  if (!agent) return ''
  if (agent.managedBy) return '大肥鱼由角色模块托管，不能在此删除'
  if (agent.id === 'main') return 'main 是 Umi 默认入口，不能删除'
  if (agent.isDefault) return '系统默认 Agent 不能删除，请先切换默认'
  if ((roster.value?.agents.length ?? 0) <= 1) return '至少保留一个 Agent'
  return ''
})

const canDelete = computed(() => Boolean(selectedAgent.value) && deleteHint.value === '')

function errorMessage(value: unknown, fallback: string): string {
  return value instanceof Error && value.message ? value.message : fallback
}

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const next = await window.api.agents.roster()
    roster.value = next
    if (!next.agents.some((agent) => agent.id === selectedId.value)) {
      selectedId.value =
        next.agents.find((agent) => agent.isDefault)?.id ?? next.agents[0]?.id ?? ''
    }
  } catch (value) {
    error.value = errorMessage(value, '读取 Agent 名册失败')
  } finally {
    loading.value = false
  }
}

async function loadChannels(agentId: string): Promise<void> {
  const request = ++channelRequest
  channelsLoading.value = true
  channelsError.value = ''
  channelsLoadFailed.value = false
  try {
    const list = await window.api.agents.channels.get(agentId)
    if (request !== channelRequest) return
    channels.value = list
    channelDraft.value = list.filter((channel) => channel.bound).map((channel) => channel.id)
    channelsLoadFailed.value = false
  } catch (value) {
    if (request !== channelRequest) return
    channels.value = []
    channelDraft.value = []
    channelsError.value = errorMessage(value, '读取渠道绑定失败')
    channelsLoadFailed.value = true
  } finally {
    if (request === channelRequest) channelsLoading.value = false
  }
}

watch(
  selectedAgent,
  (agent) => {
    editing.value = false
    if (!agent) {
      collabDraft.value = []
      delegationDraft.value = ''
      channels.value = []
      channelDraft.value = []
      channelsError.value = ''
      channelsLoadFailed.value = false
      return
    }
    editName.value = agent.name
    editModel.value = agent.model ?? ''
    editWorkspace.value = agent.workspace ?? ''
    collabDraft.value = [...agent.allowAgents]
    delegationDraft.value =
      agent.delegationMode === 'prefer' || agent.delegationMode === 'suggest'
        ? agent.delegationMode
        : ''
    channels.value = []
    channelDraft.value = []
    channelsError.value = ''
    if (chatAgentId.value && chatAgentId.value !== agent.id) resetChatState()
    void loadChannels(agent.id)
  },
  { immediate: true }
)

function initialOf(agent: AgentRosterItem): string {
  return (agent.name || agent.id).slice(0, 1).toUpperCase()
}

async function openWeb(): Promise<void> {
  try {
    await window.api.claw.openWeb()
  } catch {
    /* 外部浏览器打开失败不阻断页面 */
  }
}

async function fetchAcpStatus(): Promise<AcpStatusView | null> {
  const request = ++acpStatusRequest
  acpLoading.value = true
  acpError.value = ''
  try {
    const next = await window.api.agents.acp.status()
    if (request !== acpStatusRequest) return acpStatus.value
    acpStatus.value = next
    return next
  } catch (value) {
    if (request !== acpStatusRequest) return acpStatus.value
    acpError.value = errorMessage(value, '检测外部 ACP Agent 失败')
    return null
  } finally {
    if (request === acpStatusRequest) acpLoading.value = false
  }
}

/** 既有初始化/安装流程使用 void 刷新；向导需要拿到最新状态时用 fetchAcpStatus */
async function loadAcpStatus(): Promise<void> {
  await fetchAcpStatus()
}

async function setupAcp(): Promise<void> {
  if (acpBusy.value) return
  acpBusy.value = true
  acpError.value = ''
  try {
    const result = await runWithGatewayStopped(() => window.api.agents.acp.setup())
    acpStatus.value = result.status
    await loadAcpStatus()
    if (result.warning) {
      showToast(result.warning, 'warning')
    } else {
      showToast(
        result.installedPlugin
          ? '已安装 acpx 插件并写入 ACP 配置；网关运行中会自动重启生效'
          : 'ACP 配置已写入；网关运行中会自动重启生效',
        'success'
      )
    }
  } catch (value) {
    acpError.value = errorMessage(value, '配置 ACP Agent 失败')
    showToast(acpError.value, 'error')
  } finally {
    acpBusy.value = false
  }
}

async function initHarness(agentId: string): Promise<{ ok: boolean; message: string }> {
  if (harnessBusy.value[agentId]) return { ok: false, message: '该 Agent 正在初始化，请稍候' }
  const label = acpStatus.value?.agents.find((agent) => agent.id === agentId)?.label ?? agentId
  const needsGatewayRestart =
    acpStatus.value?.agents.find((agent) => agent.id === agentId)?.harness?.requiresGatewayRestart === true
  return executeAcpHarnessInit({
    runInit: () => window.api.agents.acp.initHarness(agentId),
    ...(needsGatewayRestart
      ? {
          prepareRun: (action: () => ReturnType<typeof window.api.agents.acp.initHarness>) =>
            runWithGatewayStopped(action)
        }
      : {}),
    findTarget: () => acpStatus.value?.agents.find((agent) => agent.id === agentId),
    reloadStatus: loadAcpStatus,
    setBannerError: (message) => {
      acpError.value = message
    },
    toast: (message, kind) => showToast(message, kind),
    formatError: (value) => errorMessage(value, '初始化 ACP harness 失败'),
    onBusyChange: (busy) => {
      harnessBusy.value = { ...harnessBusy.value, [agentId]: busy }
    },
    pendingHint: `正在初始化 ${label}：冷启动与写后校验最长可能需要约 2–3 分钟，请稍候`
  })
}

async function installAgent(agentId: string): Promise<{ ok: boolean; message: string }> {
  if (anyInstallBusy.value) return { ok: false, message: '已有 Agent 正在安装，请稍候' }
  const label = acpStatus.value?.agents.find((agent) => agent.id === agentId)?.label ?? agentId
  return executeAcpInstall<AcpStatusView, AcpInstallResultView>({
    runInstall: () => window.api.agents.acp.install(agentId),
    applyStatus: (status) => {
      if (status) acpStatus.value = status
    },
    reloadStatus: loadAcpStatus,
    setBannerError: (message) => {
      acpError.value = message
    },
    toast: (message, kind) => showToast(message, kind),
    formatError: (value) => errorMessage(value, '安装 ACP Agent 失败'),
    onBusyChange: (busy) => {
      installBusy.value = { ...installBusy.value, [agentId]: busy }
    },
    pendingHint: `正在安装 ${label}，可能需要 1–3 分钟，请稍候`
  })
}

async function enrollHarness(harnessId: string): Promise<void> {
  const target = rosterAgentForHarness(harnessId)
  if (!target) {
    // 没有同名名册 Agent：打开新建框并预填 id，创建成功后由 createAgent 自动续跑入列。
    pendingEnrollHarness.value = harnessId
    showToast('名册中还没有同名 Agent，请先创建；创建后将自动加入 ACP 名册', 'info')
    showCreate.value = true
    newId.value = harnessId
    return
  }
  if (enrollBusy.value[harnessId]) return
  enrollBusy.value = { ...enrollBusy.value, [harnessId]: true }
  try {
    // 把该 ACP Agent 追加进现有协调者（allowAgents 非空）的委派白名单，形成编排闭环；
    // 后端只增不删，没有协调者时传空数组。
    const coordinators = (roster.value?.agents ?? [])
      .filter((agent) => agent.allowAgents.length > 0 && agent.id !== target.id)
      .map((agent) => agent.id)
    const result = await window.api.agents.acp.enroll({
      agentId: target.id,
      harnessAgent: harnessId,
      mode: 'persistent',
      ...(target.workspace ? { cwd: target.workspace } : {}),
      allowDelegationFrom: coordinators
    })
    await load()
    selectedId.value = result.agentId
    showToast(
      `已把 ${result.agentId} 标记为 ACP 名册 Agent（${result.runtime.acp.agent} / ${result.runtime.acp.backend}）` +
        (result.collaborationUpdated.length
          ? `；已纳入 ${result.collaborationUpdated.join('、')} 的协作授权`
          : ''),
      'success'
    )
  } catch (value) {
    showToast(errorMessage(value, '加入 ACP 名册失败'), 'error')
  } finally {
    enrollBusy.value = { ...enrollBusy.value, [harnessId]: false }
  }
}

function scrollChatToBottom(): void {
  void nextTick(() => {
    if (chatLogRef.value) chatLogRef.value.scrollTop = chatLogRef.value.scrollHeight
  })
}

function resetChatState(): void {
  chatGeneration += 1
  pendingChatEvents = []
  const runId = chatRunId.value
  if (runId) {
    void window.api.agents.chat.cancel(runId).catch(() => {
      /* 切换/关闭时取消失败不阻断页面 */
    })
  }
  chatOpen.value = false
  chatAgentId.value = ''
  chatMessages.value = []
  chatDraft.value = ''
  chatSending.value = false
  chatRunId.value = ''
  chatError.value = ''
}

function toggleChat(): void {
  if (chatOpen.value) {
    void closeChat()
    return
  }
  if (!selectedAgent.value) return
  chatOpen.value = true
  chatAgentId.value = selectedAgent.value.id
  chatError.value = ''
}

async function closeChat(): Promise<void> {
  if (chatSending.value) await stopChat()
  resetChatState()
}

async function stopChat(): Promise<void> {
  chatGeneration += 1
  pendingChatEvents = []
  const runId = chatRunId.value
  if (runId) {
    try {
      await window.api.agents.chat.cancel(runId)
    } catch (value) {
      showToast(errorMessage(value, '停止对话失败'), 'error')
    }
  }
  chatRunId.value = ''
  chatSending.value = false
  const last = chatMessages.value[chatMessages.value.length - 1]
  if (last?.role === 'assistant' && last.pending) {
    last.pending = false
    if (!last.text) last.text = '（已停止）'
  }
}

function clearChat(): void {
  if (chatSending.value) return
  chatMessages.value = []
  chatError.value = ''
}

function processChatEvent(event: AgentsChatEvent): void {
  if (!chatOpen.value || !chatSending.value) return
  const last = chatMessages.value[chatMessages.value.length - 1]
  if (event.kind === 'chunk') {
    const text = event.text ?? ''
    if (!text) return
    if (!last || last.role !== 'assistant') {
      chatMessages.value.push({ role: 'assistant', text, pending: true })
    } else {
      last.pending = false
      last.text += text
    }
    scrollChatToBottom()
    return
  }
  if (event.kind === 'done') {
    if (last?.role === 'assistant') {
      last.pending = false
      if (event.text) last.text = event.text
    } else if (event.text) {
      chatMessages.value.push({ role: 'assistant', text: event.text })
    }
    chatSending.value = false
    chatRunId.value = ''
    if (event.aborted) chatError.value = '已停止生成'
    scrollChatToBottom()
    return
  }
  if (last?.role === 'assistant' && last.pending) {
    if (last.text) last.pending = false
    else chatMessages.value.pop()
  }
  chatSending.value = false
  chatRunId.value = ''
  chatError.value = event.error || '对话失败'
}

function handleChatEvent(event: AgentsChatEvent): void {
  if (!chatOpen.value || !chatSending.value) return
  if (event.agentId !== chatAgentId.value) return
  if (!chatRunId.value) {
    if (pendingChatEvents.length < 200) pendingChatEvents.push(event)
    return
  }
  if (event.runId !== chatRunId.value) return
  processChatEvent(event)
}

async function sendChat(): Promise<void> {
  const agent = selectedAgent.value
  const text = chatDraft.value.trim()
  if (!agent || !text || chatSending.value) return
  const generation = ++chatGeneration
  chatError.value = ''
  chatAgentId.value = agent.id
  chatOpen.value = true
  chatMessages.value.push({ role: 'user', text })
  chatMessages.value.push({ role: 'assistant', text: '', pending: true })
  chatDraft.value = ''
  chatRunId.value = ''
  pendingChatEvents = []
  chatSending.value = true
  scrollChatToBottom()
  try {
    const result = await window.api.agents.chat.send({ agentId: agent.id, text })
    if (
      chatDisposed ||
      generation !== chatGeneration ||
      !chatSending.value ||
      !chatOpen.value
    ) {
      void window.api.agents.chat.cancel(result.runId).catch(() => {
        /* 已切换/关闭/卸载：取消失败不展示给用户 */
      })
      return
    }
    chatRunId.value = result.runId
    const buffered = pendingChatEvents
    pendingChatEvents = []
    for (const event of buffered) {
      if (!chatSending.value || chatRunId.value !== result.runId) break
      if (event.runId === result.runId) processChatEvent(event)
    }
  } catch (value) {
    if (chatDisposed || generation !== chatGeneration) return
    const last = chatMessages.value[chatMessages.value.length - 1]
    if (last?.role === 'assistant' && last.pending) {
      if (last.text) last.pending = false
      else chatMessages.value.pop()
    }
    chatSending.value = false
    chatRunId.value = ''
    if (!chatDraft.value) chatDraft.value = text
    chatError.value = errorMessage(value, '发送失败')
    showToast(chatError.value, 'error')
  }
}

async function createAgent(): Promise<void> {
  if (!newId.value.trim()) {
    showToast('请填写 Agent ID', 'warning')
    return
  }
  if (newRole.value) {
    askCreateWithRole()
    return
  }
  // performCreateAgent 内部会 resetCreateForm() 清空 pendingEnrollHarness，
  // 必须在调用前把待入列 harness 保存到局部变量，否则创建后续跑是死代码（对抗复审 F1）。
  const pendingHarness = pendingEnrollHarness.value
  busy.value = true
  try {
    const created = await performCreateAgent('')
    showToast('Agent 已创建；如名册未更新请重启网关', 'success')
    selectedId.value = created.agentId
    await load()
    // 来自「加入名册」的新建流程：创建成功后自动续跑 ACP runtime 入列。
    if (pendingHarness) await enrollHarness(pendingHarness)
  } catch (value) {
    showToast(errorMessage(value, '创建 Agent 失败'), 'error')
  } finally {
    pendingEnrollHarness.value = ''
    busy.value = false
  }
}

function resetCreateForm(): void {
  newId.value = ''
  newName.value = ''
  newWorkspace.value = ''
  newModel.value = ''
  newRole.value = ''
  pendingEnrollHarness.value = ''
  showCreate.value = false
}

async function performCreateAgent(role: string) {
  const created = await window.api.agents.create({
    id: newId.value.trim(),
    ...(newName.value.trim() ? { name: newName.value.trim() } : {}),
    ...(newWorkspace.value.trim() ? { workspace: newWorkspace.value.trim() } : {}),
    ...(newModel.value.trim() ? { model: newModel.value.trim() } : {}),
    ...(role ? { role } : {})
  })
  resetCreateForm()
  return created
}

async function runWithGatewayStopped<T>(action: () => Promise<T>): Promise<T> {
  const status = (await window.api.claw.status()) as { running?: boolean } | null
  const wasRunning = Boolean(status?.running)
  if (wasRunning) await window.api.claw.stop()
  try {
    return await action()
  } finally {
    if (wasRunning) {
      try {
        await window.api.claw.start()
        showToast('网关已恢复启动，请稍候就绪', 'info')
      } catch (value) {
        showToast(`网关重新启动失败：${errorMessage(value, '请手动启动网关')}`, 'error')
      }
    }
  }
}

function askCreateWithRole(): void {
  if (!newId.value.trim() || !newRole.value) return
  confirmTitle.value = '按角色模板创建 Agent'
  confirmMessage.value = `将先停止本地网关，按 ${newRole.value} 模板创建 Agent，完成后自动重新启动网关。请确认没有正在运行的重要会话或任务。`
  confirmDanger.value = false
  confirmText.value = '停止网关并创建'
  confirmAction.value = 'create-role'
  confirmVisible.value = true
}

async function runRoleCreate(): Promise<void> {
  const role = newRole.value
  if (!role) return
  busy.value = true
  try {
    const created = await runWithGatewayStopped(() => performCreateAgent(role))
    selectedId.value = created.agentId
    showToast(`Agent 已按 ${role} 模板创建；网关已恢复启动`, 'success')
    await load()
  } catch (value) {
    showToast(errorMessage(value, '按角色模板创建 Agent 失败'), 'error')
  } finally {
    busy.value = false
  }
}

function askCreateTeam(): void {
  confirmTitle.value = '创建协作团队'
  confirmMessage.value =
    '将先停止本地网关，调用 agents team create 创建 coordinator + researcher + writer + reviewer，完成后自动重新启动网关。现有 Agent 保留，系统默认 owner 保持不变。'
  confirmDanger.value = false
  confirmText.value = '停止网关并创建'
  confirmAction.value = 'create-team'
  confirmVisible.value = true
}

async function performCreateTeam() {
  const result = await window.api.agents.createTeam({
    ...(teamPrefix.value.trim() ? { prefix: teamPrefix.value.trim() } : {}),
    ...(teamWorkspaceRoot.value.trim() ? { workspaceRoot: teamWorkspaceRoot.value.trim() } : {})
  })
  teamPrefix.value = ''
  teamWorkspaceRoot.value = ''
  showTeamCreate.value = false
  return result
}

async function runTeamCreate(): Promise<void> {
  busy.value = true
  try {
    const result = await runWithGatewayStopped(() => performCreateTeam())
    selectedId.value = result.coordinatorId ?? result.agentIds[0] ?? selectedId.value
    showToast(
      `协作团队已创建${result.note ? `；${result.note}` : ''}；网关已恢复启动`,
      'success',
      4000
    )
    await load()
  } catch (value) {
    showToast(errorMessage(value, '创建协作团队失败'), 'error')
  } finally {
    busy.value = false
  }
}

function startEdit(): void {
  if (!selectedAgent.value) return
  editing.value = true
  editName.value = selectedAgent.value.name
  editModel.value = selectedAgent.value.model ?? ''
  editWorkspace.value = selectedAgent.value.workspace ?? ''
}

function cancelEdit(): void {
  editing.value = false
}

async function saveEdit(): Promise<void> {
  if (!selectedAgent.value) return
  busy.value = true
  try {
    await window.api.agents.update({
      agentId: selectedAgent.value.id,
      name: editName.value,
      model: editModel.value.trim() ? editModel.value : null,
      ...(editWorkspace.value.trim() ? { workspace: editWorkspace.value } : {})
    })
    showToast('基础信息已保存；请重启网关生效', 'success')
    editing.value = false
    await load()
  } catch (value) {
    showToast(errorMessage(value, '保存基础信息失败'), 'error')
  } finally {
    busy.value = false
  }
}

async function saveCollaboration(): Promise<void> {
  if (!selectedAgent.value) return
  busy.value = true
  try {
    await window.api.agents.updateCollaboration({
      agentId: selectedAgent.value.id,
      allowAgents: [...collabDraft.value],
      delegationMode: delegationDraft.value
    })
    showToast('协作配置已保存；请重启网关生效', 'success')
    await load()
  } catch (value) {
    showToast(errorMessage(value, '保存协作配置失败'), 'error')
  } finally {
    busy.value = false
  }
}

async function saveDefault(): Promise<void> {
  if (!selectedAgent.value) return
  busy.value = true
  try {
    await window.api.agents.setDefault(selectedAgent.value.id)
    showToast('系统默认 Agent 已更新', 'success')
    await load()
  } catch (value) {
    showToast(errorMessage(value, '设置系统默认失败'), 'error')
  } finally {
    busy.value = false
  }
}

async function saveChannels(): Promise<void> {
  if (!selectedAgent.value) return
  busy.value = true
  try {
    await window.api.agents.channels.set(selectedAgent.value.id, [...channelDraft.value])
    showToast('渠道绑定已保存', 'success')
    await load()
  } catch (value) {
    showToast(errorMessage(value, '保存渠道绑定失败'), 'error')
  } finally {
    busy.value = false
  }
}

function askDelete(): void {
  const agent = selectedAgent.value
  if (!agent || !canDelete.value) return
  confirmTitle.value = '删除 Agent'
  confirmMessage.value = `确定删除 ${agent.name}（${agent.id}）吗？工作区和会话会由 OpenClaw 移到回收站；如果仍在运行任务/定时任务，请先到 OpenClaw 侧确认。`
  confirmDanger.value = true
  confirmText.value = '删除'
  confirmAction.value = 'delete'
  confirmVisible.value = true
}

async function runConfirmedAction(): Promise<void> {
  const action = confirmAction.value
  confirmAction.value = null
  if (action === 'create-role') {
    await runRoleCreate()
    return
  }
  if (action === 'create-team') {
    await runTeamCreate()
    return
  }
  if (action !== 'delete' || !selectedAgent.value) return
  busy.value = true
  try {
    const result = await window.api.agents.delete(selectedAgent.value.id)
    if (result.failedCount > 0 || result.cronCleanupSkipped || result.purgeFailed) {
      showToast(
        `Agent 已删除，但有 ${result.failedCount} 项文件清理未完成${result.cronCleanupSkipped ? '、定时任务清理被跳过' : ''}，请检查 OpenClaw 日志`,
        'warning',
        5000
      )
    } else {
      showToast('Agent 已删除', 'success')
    }
    await load()
  } catch (value) {
    showToast(errorMessage(value, '删除 Agent 失败'), 'error')
  } finally {
    busy.value = false
  }
}

function cancelConfirmedAction(): void {
  confirmAction.value = null
}

onMounted(() => {
  chatCleanup = window.api.agents.chat.onStream(handleChatEvent)
  window.addEventListener('keydown', handleAcpHelpKeydown)
  document.addEventListener('pointerdown', handleAcpHelpOutside)
  void load()
  void loadAcpStatus()
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleAcpHelpKeydown)
  document.removeEventListener('pointerdown', handleAcpHelpOutside)
  chatDisposed = true
  chatGeneration += 1
  pendingChatEvents = []
  chatCleanup?.()
  chatCleanup = null
  const runId = chatRunId.value
  if (runId) {
    void window.api.agents.chat.cancel(runId).catch(() => {
      /* 卸载时取消失败忽略 */
    })
  }
})
</script>

<style src="./agents.css"></style>
