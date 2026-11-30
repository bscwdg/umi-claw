<template>
  <div class="page-container channels-page">
    <div class="page-header">
      <h2>渠道接入</h2>
      <p class="page-sub">配置聊天平台，让 AI 助手接入你的消息渠道</p>
    </div>

    <div class="configured-summary">
      <div class="cs-header">
        <span class="cs-title">已接入渠道</span>
        <span class="cs-count">{{ configuredChannels.length }}</span>
      </div>
      <div v-if="configuredChannels.length" class="cs-chips">
        <div v-for="s in configuredChannels" :key="s.key" class="cs-chip">
          <span class="cs-chip-icon">{{ STATUS_META[s.key]?.icon }}</span>
          <span class="cs-chip-label">{{ STATUS_META[s.key]?.label || s.key }}</span>
          <span v-if="s.detail" class="cs-chip-detail">{{ s.detail }}</span>
        </div>
      </div>
      <p v-else class="cs-empty">尚未配置任何渠道，选择下方渠道卡片开始接入</p>
    </div>

    <div class="plugin-panel">
      <div class="plugin-panel-header">
        <span class="plugin-panel-title">渠道插件</span>
        <span class="plugin-panel-desc"
          >插件缺失/损坏时可一键安装或重装（首次约 1–2 分钟），装完需重启 OpenClaw</span
        >
      </div>
      <div class="plugin-rows">
        <div v-for="p in pluginPresence" :key="p.key" class="plugin-row">
          <span class="plugin-name">{{ p.label }}</span>
          <span :class="['plugin-state', p.installed ? 'ok' : 'missing']">
            {{ p.installed ? (p.version ? `已安装 v${p.version}` : "已安装") : "未安装" }}
          </span>
          <button
            class="btn btn-sm"
            :disabled="pluginBusy === p.key"
            @click="ensurePlugin(p.key, p.installed)"
          >
            {{ pluginBusy === p.key ? "处理中…" : p.installed ? "重装" : "安装" }}
          </button>
        </div>
      </div>
      <p v-if="pluginMsg" class="form-hint">{{ pluginMsg }}</p>
    </div>

    <div class="channels-list">
      <div
        v-for="ch in CHANNELS"
        :key="ch.key"
        :class="[
          'channel-card',
          expanded[ch.key] && 'expanded',
          (isConfigured(ch.key) || statusConfigured(ch.key)) && 'configured',
        ]"
      >
        <div class="channel-header" @click="toggle(ch.key)">
          <span class="ch-icon">{{ ch.icon }}</span>
          <div class="ch-info">
            <span class="ch-label">{{ ch.label }}</span>
            <span class="ch-desc">{{ ch.desc }}</span>
          </div>
          <span v-if="isConfigured(ch.key) || statusConfigured(ch.key)" class="ch-badge">已配置</span>
          <span class="ch-arrow">{{ expanded[ch.key] ? "▲" : "▼" }}</span>
        </div>

        <div v-if="expanded[ch.key]" class="channel-form">
          <div v-for="f in ch.fields" :key="f.id" class="form-group">
            <label v-if="f.type !== 'checkbox'">{{ f.label }}</label>
            <select
              v-if="f.type === 'select'"
              v-model="formValues[ch.key][f.id]"
              class="form-input"
            >
              <option v-for="opt in f.options" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
            <label v-else-if="f.type === 'checkbox'" class="form-check">
              <input v-model="formValues[ch.key][f.id]" type="checkbox" />
              <span>{{ f.label }}</span>
            </label>
            <input
              v-else
              v-model="formValues[ch.key][f.id]"
              type="text"
              :placeholder="f.placeholder"
              class="form-input"
            />
            <p v-if="f.hint" class="form-hint">
              {{ f.hint }}
              <button
                v-if="f.hintUrl"
                class="hint-link"
                @click="openExternalUrl(f.hintUrl)"
              >
                {{ f.hintLabel || "查看帮助" }}
              </button>
            </p>
          </div>
          <div class="docs-row">
            <button class="btn btn-ghost btn-sm" @click="openExternalUrl(ch.docsUrl)">
              📖 查看接入文档
            </button>
            <button
              v-if="ch.key === 'feishu'"
              class="btn btn-ghost btn-sm"
              @click="goToFeishuPairing"
            >
              🔗 前往终端配对审批
            </button>
            <button
              v-if="ch.key === 'qqbot'"
              class="btn btn-ghost btn-sm"
              :disabled="qqbotBusy"
              @click="goToQQBotLogin"
            >
              {{ qqbotBusy ? "⏳ 正在准备…" : "📱 QQ 扫码登录" }}
            </button>
          </div>
          <p v-if="ch.key === 'feishu'" class="form-hint">
            飞书采用长连接（WebSocket），无需公网回调。保存并重启后，陌生人首次私聊会生成配对码，
            在终端执行 <code>openclaw pairing list feishu</code> /
            <code>openclaw pairing approve feishu &lt;配对码&gt;</code> 审批即可。
          </p>
          <p v-if="ch.key === 'qqbot'" class="form-hint">
            推荐直接「QQ 扫码登录」：首次会自动安装官方插件并打开终端二维码，用手机 QQ 扫码即可完成绑定；
            也可手动填写 AppID/AppSecret 后保存。修改后需重启 OpenClaw 生效。
          </p>
          <p v-if="ch.key === 'qqbot' && qqbotMsg" class="form-hint">{{ qqbotMsg }}</p>
        </div>
      </div>
    </div>

    <div class="save-row">
      <button class="btn btn-primary" :disabled="saving" @click="save">
        <span v-if="saving" class="spinner"></span>
        {{ saving ? "正在保存配置..." : "💾 保存渠道配置" }}
      </button>
      <span v-if="savedMsg" class="save-msg">{{ savedMsg }}</span>
    </div>

    <div class="alert alert-info channels-tip">
      <p>
        💻 Telegram 等其它渠道可在<strong>终端</strong>页面执行
        <code>openclaw channels setup</code> 添加；Slack 可先用上方「渠道插件」安装，
        再按官方向导配置凭证。
      </p>
    </div>

    <div class="weixin-card">
      <div class="weixin-header">
        <span class="ch-icon">💚</span>
        <div class="ch-info">
          <span class="ch-label">微信（官方插件）</span>
          <span class="ch-desc"
            >插件已默认安装，扫码登录即可接入微信，无需 AppID/Secret</span
          >
        </div>
        <span v-if="statusConfigured('weixin')" class="ch-badge">已配置</span>
        <button
          class="btn btn-ghost btn-sm"
          @click="
            openExternalUrl(
              'https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin'
            )
          "
        >
          📖 文档
        </button>
      </div>
      <div class="weixin-steps">
        <div class="weixin-step">
          <span class="step-num">1</span>
          <div class="step-body">
            <div class="step-title">扫码登录</div>
            <div class="step-desc">
              切换到「终端」页面，执行登录命令，用手机扫码授权
            </div>
            <button class="btn btn-outline btn-sm" @click="goToWeixinLogin">
              📱 微信扫码登录
            </button>
          </div>
        </div>
        <div class="weixin-step">
          <span class="step-num">2</span>
          <div class="step-body">
            <div class="step-title">重启 OpenClaw</div>
            <div class="step-desc">登录成功后重启服务，微信渠道即可上线</div>
          </div>
        </div>
      </div>
      <div v-if="weixinMsg" class="weixin-msg">{{ weixinMsg }}</div>
    </div>

    <div class="weixin-card wecom-card">
      <div class="weixin-header">
        <span class="ch-icon">💼</span>
        <div class="ch-info">
          <span class="ch-label">企业微信（官方插件）</span>
          <span class="ch-desc"
            >运行官方安装向导：安装插件、扫码接入、一键创建机器人，无需 CorpID/Secret</span
          >
        </div>
        <span v-if="statusConfigured('wecom')" class="ch-badge">已配置</span>
        <button
          class="btn btn-ghost btn-sm"
          @click="
            openExternalUrl('https://www.npmjs.com/package/@wecom/wecom-openclaw-cli')
          "
        >
          📖 文档
        </button>
      </div>
      <div class="weixin-steps">
        <div class="weixin-step">
          <span class="step-num">1</span>
          <div class="step-body">
            <div class="step-title">安装插件并扫码</div>
            <div class="step-desc">
              切换到「终端」页面运行官方安装向导，按提示用企业微信扫码接入、一键创建机器人
            </div>
            <button class="btn btn-sm btn-wecom" @click="goToWecomLogin">
              💼 企微扫码接入
            </button>
          </div>
        </div>
        <div class="weixin-step">
          <span class="step-num">2</span>
          <div class="step-body">
            <div class="step-title">重启 OpenClaw</div>
            <div class="step-desc">
              机器人创建成功后重启服务，企业微信渠道即可上线，前往企业微信开始对话
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { useRouter } from "vue-router"; // 👈 引入 Vue 路由，摆脱 props
import type {
  ChannelPluginKey,
  ChannelPluginPresence,
  ChannelStatus,
} from "../types/channels";

const router = useRouter();
const weixinMsg = ref("");
const qqbotMsg = ref("");
const qqbotBusy = ref(false);

// ── 渠道插件安装态（5 个渠道插件共用一套：缺了就装，装了没启用就启用）──
const pluginPresence = ref<ChannelPluginPresence[]>([]);
const pluginBusy = ref<ChannelPluginKey | null>(null);
const pluginMsg = ref("");
/**
 * app.json 里原本有没有飞书群白名单字段。
 * 旧版 app.json 没有这个字段时，表单初始为空；此时保存不能写 `[]`，
 * 否则会覆盖 openclaw.json 里由向导/旧版写入的白名单（升级场景实测会清空）。
 */
const feishuHadGroupAllowFrom = ref(false);

// ── 已接入渠道（依据网关真实配置，见 electron/main/channelManager.getChannelStatuses）──
const channelStatuses = ref<Record<string, ChannelStatus>>({});

/** 总览里展示的渠道展示元数据；weixin 不在 CHANNELS 里，单独补一条 */
const STATUS_META: Record<string, { icon: string; label: string }> = {
  feishu: { icon: "💙", label: "飞书自建应用" },
  wechat_mp: { icon: "💬", label: "微信公众号" },
  wecom: { icon: "💼", label: "企业微信" },
  dingtalk: { icon: "🔹", label: "钉钉机器人" },
  weixin: { icon: "💚", label: "微信（官方插件）" },
  qqbot: { icon: "💬", label: "QQ 机器人（官方插件）" },
};

const configuredChannels = computed(() =>
  Object.values(channelStatuses.value).filter((s) => s.configured)
);

function statusConfigured(key: string): boolean {
  return !!channelStatuses.value[key]?.configured;
}

async function loadChannelStatuses() {
  try {
    if (!window.api?.channels?.getStatuses) return;
    const list = await window.api.channels.getStatuses();
    const map: Record<string, ChannelStatus> = {};
    // IPC 返回形状异常时降级为空，不让整页渲染因 for..of 崩掉
    for (const s of Array.isArray(list) ? list : []) map[s.key] = s;
    channelStatuses.value = map;
  } catch (err) {
    console.error("加载渠道运行状态失败:", err);
  }
}

async function loadPluginPresence() {
  try {
    if (!window.api?.channels?.getPluginPresence) return;
    const list = await window.api.channels.getPluginPresence();
    // 元素形状异常时过滤掉：模板直接读 p.key，null 元素会让整页渲染崩
    pluginPresence.value = Array.isArray(list)
      ? list.filter((p) => p && typeof p === "object")
      : [];
  } catch (err) {
    console.error("加载渠道插件安装态失败:", err);
  }
}

/**
 * 安装/重装渠道插件（所有渠道共用）。
 * force = 已安装时点「重装」：走 openclaw plugins install --force 覆盖受管目录。
 */
async function ensurePlugin(key: ChannelPluginKey, force = false) {
  if (pluginBusy.value || !window.api?.channels?.ensurePlugin) return;
  pluginBusy.value = key;
  pluginMsg.value = `⏳ 正在${force ? "重装" : "安装"}插件（首次约 1–2 分钟）…`;
  try {
    const res = await window.api.channels.ensurePlugin(key, force);
    if (res?.success) {
      pluginMsg.value = `✅ 插件已${force ? "重装" : "安装"}并启用，请重启 OpenClaw 生效`;
    } else {
      pluginMsg.value = `⚠️ 插件${force ? "重装" : "安装"}失败：${res?.error || "未知错误"}`;
    }
  } catch (e) {
    pluginMsg.value = `⚠️ 插件安装失败：${e}`;
  } finally {
    pluginBusy.value = null;
    await loadPluginPresence();
    await loadChannelStatuses();
  }
}

// ── 1. 外部链接调用解耦 ──────────────────────────────────────────────────
function openExternalUrl(url: string) {
  if (window.api?.shell?.openExternal) {
    window.api.shell.openExternal(url);
  } else {
    window.open(url, "_blank");
  }
}

// ── 2. 路由无缝跳切微信登录 ───────────────────────────────────────────────
function goToWeixinLogin() {
  // 直接通过内置路由对象，带着暗号跳转到终端控制台页面
  router.push({
    path: "/terminal", // 👈 如果你的终端控制台路由叫 /console，请改成 /console
    // qr=1：微信扫码同样按二维码等比渲染
    query: { autoRun: "channels login --channel openclaw-weixin", qr: "1" },
  });
}

// ── 2.1 路由跳切企微官方安装向导 ──────────────────────────────────────────
// 企微接入走 @wecom/wecom-openclaw-cli（npm 包 CLI，非 openclaw 子命令），
// 终端页识别 autoRun 的 npx 前缀后会以交互式 PTY 拉起向导：
// 安装插件 -> 扫码接入 -> 一键创建机器人 -> 自动接入本地 OpenClaw
function goToWecomLogin() {
  router.push({
    path: "/terminal",
    query: { autoRun: "npx -y @wecom/wecom-openclaw-cli install" },
  });
}

// ── 2.2 QQ 机器人扫码登录（先确保官方插件已安装且已启用，再跳终端扫码）─────────
async function goToQQBotLogin() {
  if (qqbotBusy.value) return;
  qqbotBusy.value = true;
  qqbotMsg.value = "";
  // 准备失败时留在本页显示原因（页面不跳转，qqbotMsg 才看得见）；
  // 只有插件确实就绪才进终端，否则会立刻触发一次必然失败的 channels login。
  let ready = true;
  try {
    if (window.api?.channels?.prepareQQBotLogin) {
      // 主进程统一处理「装缺失插件 + 在 openclaw.json 启用插件」：
      // OpenClaw 的 channels login 只认已加载的渠道插件；插件装了但 enabled=false 时
      // 它会把 qqbot 当成未安装、现场走 npm 重装，最后报 does not support login。
      qqbotMsg.value = "⏳ 正在准备 QQ 机器人插件（安装 / 启用，首次约 1-2 分钟）...";
      const res = await window.api.channels.prepareQQBotLogin();
      if (!res?.success) {
        ready = false;
        qqbotMsg.value = `插件准备失败：${res?.error || "未知错误"}。可稍后重试；若持续失败，请到终端手动处理。`;
      } else {
        qqbotMsg.value = "✅ QQ 机器人插件已就绪，正在打开扫码登录…";
      }
    } else {
      // 渲染端与 preload 同版本发布，正常不会缺接口；缺了说明装歪了，直接报错而不是
      // 回退到「只装不启用」的旧逻辑（那正是本次要修的 bug）。
      ready = false;
      qqbotMsg.value = "当前版本缺少 QQ 插件准备接口，请重启应用或重新安装。";
    }
  } catch (e) {
    ready = false;
    qqbotMsg.value = `插件准备失败：${e}。可稍后重试或到终端手动处理。`;
  } finally {
    qqbotBusy.value = false;
  }
  if (!ready) return;
  router.push({
    path: "/terminal",
    // qr=1：终端页切到二维码等比渲染（行高/字号），否则二维码会被拉长
    query: { autoRun: "channels login --channel qqbot", qr: "1" },
  });
}

// 飞书配对审批：跳转终端并预填 pairing 列表命令
function goToFeishuPairing() {
  router.push({
    path: "/terminal",
    query: { autoRun: "pairing list feishu" },
  });
}

// ── 3. 核心多渠道 Schema 配置（保持不变） ───────────────────────────────────
type ChannelKey = "feishu" | "wechat_mp" | "wecom" | "dingtalk" | "qqbot";

interface ChannelConfig {
  key: ChannelKey;
  icon: string;
  label: string;
  desc: string;
  docsUrl: string;
  fields: {
    id: string;
    label: string;
    type?: "text" | "select" | "checkbox";
    placeholder?: string;
    options?: { label: string; value: string }[];
    default?: string | boolean;
    optional?: boolean;
    hint?: string;
    hintUrl?: string;
    hintLabel?: string;
  }[];
}

const CHANNELS: ChannelConfig[] = [
  {
    key: "feishu",
    icon: "💙",
    label: "飞书自建应用",
    desc: "通过飞书开放平台机器人，将 AI 接入企业飞书群聊或单聊",
    docsUrl: "https://open.feishu.cn/document/home/index",
    fields: [
      {
        id: "appId",
        label: "App ID",
        placeholder: "cli_xxxxxxxxxxxxxxxx",
        hint: "在飞书开放平台「凭证与基础信息」中获取",
      },
      {
        id: "appSecret",
        label: "App Secret",
        placeholder: "输入你的飞书 App Secret",
        hint: "切勿公开此凭证",
      },
      {
        id: "encryptKey",
        label: "Encrypt Key (选填)",
        optional: true,
        placeholder: "飞书事件订阅的加密密钥",
        hint: "长连接模式无需填写；仅 Webhook 模式需要",
      },
      {
        id: "verificationToken",
        label: "Verification Token (选填)",
        optional: true,
        placeholder: "飞书事件订阅的验证 Token",
        hint: "长连接模式无需填写；仅 Webhook 模式需要",
      },
      {
        id: "dmPolicy",
        label: "私聊策略",
        type: "select",
        default: "pairing",
        options: [
          { label: "配对审批（陌生人先配对）", value: "pairing" },
          { label: "允许所有人", value: "open" },
          { label: "仅白名单", value: "allowlist" },
        ],
        hint: "陌生人首次私聊的处理方式，默认需要配对审批",
      },
      {
        id: "groupPolicy",
        label: "群聊策略",
        type: "select",
        default: "allowlist",
        options: [
          { label: "仅白名单群", value: "allowlist" },
          { label: "允许所有群", value: "open" },
        ],
      },
      {
        id: "requireMention",
        label: "群聊中需要 @机器人 才响应",
        type: "checkbox",
        default: true,
      },
      {
        id: "groupAllowFrom",
        label: "群白名单（群 chat_id，逗号分隔）",
        optional: true,
        placeholder: "oc_xxx, oc_yyy",
        hint: "群聊策略选「仅白名单群」时必须填写，否则所有群都不会回复；留空表示不接收任何群消息",
      },
    ],
  },
  {
    key: "wechat_mp",
    icon: "💬",
    label: "微信公众号",
    desc: "接入微信粉丝个人或订阅号/服务号后台，实现私信自动回复",
    docsUrl:
      "https://developers.weixin.qq.com/doc/offiaccount/Getting_Started/Overview.html",
    fields: [
      {
        id: "appId",
        label: "开发者ID (AppID)",
        placeholder: "wxxxxxxxxxxxxxxxx",
      },
      {
        id: "appSecret",
        label: "开发者密码 (AppSecret)",
        placeholder: "输入你的公众号 AppSecret",
      },
      {
        id: "token",
        label: "令牌 (Token)",
        placeholder: "自定义或公众号后台设置的 Token",
        hint: "用于服务器配置的基本安全校验",
      },
    ],
  },
  {
    key: "wecom",
    icon: "🏢",
    label: "企业微信应用",
    desc: "通过企微自建应用或应用型机器人，接入企业内部通讯",
    docsUrl: "https://developer.work.weixin.qq.com/",
    fields: [
      {
        id: "corpId",
        label: "企业 ID (CorpID)",
        placeholder: "wwxxxxxxxxxxxxxx",
      },
      {
        id: "agentId",
        label: "应用 AgentID",
        placeholder: "100000x",
      },
      {
        id: "secret",
        label: "应用 Secret",
        placeholder: "输入企业微信应用 Secret",
      },
    ],
  },
  {
    key: "dingtalk",
    icon: "🔹",
    label: "钉钉机器人",
    desc: "接入钉钉群聊企业内部自建或单聊机器人",
    docsUrl: "https://open.dingtalk.com/",
    fields: [
      {
        id: "appKey",
        label: "AppKey",
        placeholder: "dingxxxxxxxxxxxxxx",
      },
      {
        id: "appSecret",
        label: "AppSecret",
        placeholder: "输入钉钉 AppSecret",
      },
    ],
  },
  {
    key: "qqbot",
    icon: "💬",
    label: "QQ 机器人（官方插件）",
    desc: "腾讯官方 QQ Bot 插件：支持手机 QQ 扫码绑定，也可手动填写 AppID/AppSecret；支持私聊与群聊",
    docsUrl: "https://github.com/tencent-connect/openclaw-qqbot",
    fields: [
      {
        id: "appId",
        label: "AppID",
        placeholder: "QQ 机器人 AppID",
        hint: "在 QQ 开放平台（q.qq.com）机器人页面获取；扫码绑定会自动写入，可留空",
      },
      {
        id: "clientSecret",
        label: "AppSecret",
        placeholder: "QQ 机器人 AppSecret",
        hint: "AppSecret 只显示一次，请妥善保存；扫码绑定会自动写入",
      },
      {
        id: "groupPolicy",
        label: "群聊策略",
        type: "select",
        default: "open",
        options: [
          { label: "允许所有群", value: "open" },
          { label: "仅白名单群", value: "allowlist" },
          { label: "禁用群聊", value: "disabled" },
        ],
        hint: "白名单群需在 openclaw.json 的 channels.qqbot.groupAllowFrom 中配置",
      },
      {
        id: "requireMention",
        label: "群聊中需要 @机器人 才响应",
        type: "checkbox",
        default: true,
      },
    ],
  },
];

const formValues = ref<Record<string, Record<string, string | boolean>>>({});
const expanded = ref<Record<string, boolean>>({});
const saving = ref(false);
const savedMsg = ref("");

// ── 4. 生命周期与配置初始化 ──────────────────────────────────────────────────
onMounted(async () => {
  // 1. 初始化表单内存空间
  for (const ch of CHANNELS) {
    formValues.value[ch.key] = {};
    for (const f of ch.fields) {
      formValues.value[ch.key][f.id] =
        f.default !== undefined ? f.default : f.type === "checkbox" ? false : "";
    }
    expanded.value[ch.key] = false;
  }

  // 2. 直接从 window.api 异步加载后端配置，解决原有 props.onGetChannels 报错
  try {
    if (window.api?.config?.get) {
      const config = await window.api.config.get();
      const existing = config?.channels || {};

      for (const ch of CHANNELS) {
        const cfg = existing[ch.key] as Record<string, unknown> | undefined;
        if (cfg) {
          expanded.value[ch.key] = true; // 有旧配置的默认展开
          if (ch.key === "feishu" && cfg.groupAllowFrom !== undefined) {
            feishuHadGroupAllowFrom.value = true;
          }
          for (const f of ch.fields) {
            if (cfg[f.id] !== undefined) {
              formValues.value[ch.key][f.id] =
                f.type === "checkbox"
                  ? Boolean(cfg[f.id])
                  : Array.isArray(cfg[f.id])
                  ? (cfg[f.id] as unknown[]).join(", ")
                  : (cfg[f.id] as string);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error("加载渠道已有配置失败:", err);
  }

  // 3. 拉取网关侧的真实接入状态（含插件型渠道）与渠道插件安装态
  await loadChannelStatuses();
  await loadPluginPresence();
});

// ── 5. 交互行为逻辑 ───────────────────────────────────────────────────
function toggle(key: ChannelKey) {
  expanded.value[key] = !expanded.value[key];
}

function isRequiredText(f: ChannelConfig["fields"][number]): boolean {
  return (!f.type || f.type === "text") && !f.optional;
}

function isConfigured(key: ChannelKey): boolean {
  const ch = CHANNELS.find((c) => c.key === key);
  if (!ch) return false;
  return ch.fields
    .filter(isRequiredText)
    .every((f) => !!String(formValues.value[key]?.[f.id] ?? "").trim());
}

async function save() {
  saving.value = true;
  savedMsg.value = "";
  try {
    const channelConfigs: Record<string, unknown> = {};

    for (const ch of CHANNELS) {
      // 只有被展开或者正在填写的渠道才同步到配置文件中
      if (!expanded.value[ch.key]) continue;

      const vals = formValues.value[ch.key];
      const allFilled = ch.fields
        .filter(isRequiredText)
        .every((f) => !!String(vals[f.id] ?? "").trim());
      // QQ 扫码绑定用户表单里没有 AppID/AppSecret，但仍需提交群策略类开关；
      // 主进程会在「已有凭证」时保留凭证、只更新策略。
      const policyOnly = ch.key === "qqbot" && statusConfigured("qqbot");

      if (allFilled || policyOnly) {
        const entry: Record<string, unknown> = { enabled: true };
        for (const f of ch.fields) {
          const v = vals[f.id];
          // 群白名单：UI 用逗号/空白分隔，openclaw.json 要数组。
          // 旧 app.json 没有该字段时不能写空数组（会覆盖 openclaw.json 里已有白名单），
          // 只有「原来就有这个字段（用户显式清空）」或「这次填了值」才写。
          if (f.id === "groupAllowFrom") {
            const list = String(v ?? "")
              .split(/[,，\s]+/)
              .map((item) => item.trim())
              .filter(Boolean);
            if (list.length || feishuHadGroupAllowFrom.value) {
              entry.groupAllowFrom = list;
              feishuHadGroupAllowFrom.value = true;
            }
            continue;
          }
          if (f.type === "checkbox") {
            entry[f.id] = Boolean(v);
          } else {
            const s = String(v ?? "").trim();
            if (s === "" && f.optional) continue;
            entry[f.id] = s;
          }
        }
        channelConfigs[ch.key] = entry;
      }
    }

    // 闭环处理保存：先获取完整配置，避免抹除 models/gateway 等其他配置项
    if (window.api?.config?.get && window.api?.config?.save) {
      // 插件渠道先确保插件就绪，再写配置：
      // 1) 缺失就安装、卸载标记 enabled:false 就启用（所有渠道共用 ensurePlugin）；
      // 2) 主进程只在「插件已安装」时写 channels.feishu / channels.qqbot，否则会被
      //    OpenClaw 以 unknown channel id 拒绝整份配置（网关起不来）。
      const pluginErrors: string[] = [];
      for (const key of ["feishu", "qqbot"] as ChannelPluginKey[]) {
        if (!channelConfigs[key]) continue;
        const label = key === "feishu" ? "飞书" : "QQ 机器人";
        if (!window.api?.channels?.ensurePlugin) {
          pluginErrors.push(`${label}：当前版本缺少插件安装接口，请重启应用`);
          continue;
        }
        savedMsg.value = `⏳ 正在准备${label}插件（缺失时会自动安装，首次约 1–2 分钟）...`;
        try {
          const ensured = await window.api.channels.ensurePlugin(key);
          if (!ensured?.success) {
            pluginErrors.push(`${label}：${ensured?.error || "插件未就绪"}`);
          }
        } catch (e) {
          pluginErrors.push(`${label}：${e}`);
        }
      }
      await loadPluginPresence();

      const fullConfig = (await window.api.config.get()) || {};
      fullConfig.channels = channelConfigs;

      const saveRes = await window.api.config.save(fullConfig);
      // app.json 本地落盘失败（硬失败，设置没写进去、重启即丢）优先于同步警告提示
      if (saveRes && saveRes.appConfigSavedOk === false) {
        const pluginHint = pluginErrors.length
          ? `；插件：${pluginErrors.join("；")}`
          : "";
        savedMsg.value = `❌ 渠道配置保存失败（app.json 未能写入）：${saveRes.appConfigSaveError || "未知错误"}。请检查数据目录权限后重试${pluginHint}`;
        return;
      }
      // 网关配置可能因 schema 被官方拒绝（本地 app.json 已存，不丢设置）
      const warnings: string[] = [];
      if (saveRes && saveRes.openClawSyncOk === false) {
        warnings.push(
          `⚠️ 本地配置已保存，但同步到 OpenClaw 未通过校验：${saveRes.openClawSyncError || "未知错误"}。下次启动会自动尝试修复。`
        );
      }
      if (pluginErrors.length) {
        warnings.push(
          `⚠️ 插件未就绪：${pluginErrors.join("；")}。可在上方「渠道插件」里重试安装。`
        );
      }

      // config.save 内部已同步 openclaw.json，这里刷新渠道总览与插件状态
      await loadChannelStatuses();
      await loadPluginPresence();

      savedMsg.value = warnings.length
        ? warnings.join(" ")
        : "✅ 已保存，重启 OpenClaw 后生效";
    } else {
      throw new Error("主进程安全沙箱配置保存 API 不可用");
    }
  } catch (e) {
    savedMsg.value = `❌ 保存失败: ${e}`;
  } finally {
    saving.value = false;
    setTimeout(() => {
      savedMsg.value = "";
    }, 4000);
  }
}
</script>

<style lang="less" scoped>
.channels-page {
  display: flex;
  flex-direction: column;
  gap: 0;
}
.page-header {
  margin-bottom: var(--space-5);
}
.page-header h2 {
  font-size: var(--text-xl);
  font-weight: 700;
  color: var(--text-primary);
  margin-bottom: 2px;
}
.page-sub {
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
.channels-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-bottom: var(--space-5);
}
/* 顶部「已接入渠道」总览：判定依据是网关真实配置，不是表单内存值 */
.configured-summary {
  border: 1px solid color-mix(in srgb, var(--success) 30%, transparent);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--success) 6%, var(--bg-surface));
  padding: var(--space-3) var(--space-4);
  margin-bottom: var(--space-4);
}
.cs-header {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}
.cs-title {
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--text-primary);
}
.cs-count {
  font-size: var(--text-xs);
  padding: 1px var(--space-2);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--success) 15%, transparent);
  color: var(--success);
}
.cs-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.cs-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-pill);
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  font-size: var(--text-xs);
  color: var(--text-primary);
}
.cs-chip-icon {
  font-size: var(--text-base);
}
.cs-chip-label {
  font-weight: 500;
}
.cs-chip-detail {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.cs-empty {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
/* 渠道插件面板：安装/重装入口，五个渠道插件共用一套行（不按渠道分支） */
.plugin-panel {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  padding: var(--space-3) var(--space-4);
  margin-bottom: var(--space-4);
}
.plugin-panel-header {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  flex-wrap: wrap;
  margin-bottom: var(--space-2);
}
.plugin-panel-title {
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--text-primary);
}
.plugin-panel-desc {
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
.plugin-rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.plugin-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.plugin-name {
  min-width: 80px;
  font-size: var(--text-sm);
  color: var(--text-primary);
}
.plugin-state {
  flex: 1;
  font-size: var(--text-xs);
}
.plugin-state.ok {
  color: var(--success);
}
.plugin-state.missing {
  color: var(--warning);
}
.channel-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  overflow: hidden;
  transition: border-color var(--duration-fast);
}
.channel-card.configured {
  border-color: var(--success);
}
.channel-card.expanded {
  border-color: var(--accent);
}
.channel-header {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-4);
  cursor: pointer;
  user-select: none;
}
.channel-header:hover {
  background: var(--bg-elevated);
}
.ch-icon {
  font-size: var(--text-title);
  flex-shrink: 0;
}
.ch-info {
  flex: 1;
  min-width: 0;
}
.ch-label {
  display: block;
  font-weight: 600;
  font-size: var(--text-base);
  color: var(--text-primary);
}
.ch-desc {
  display: block;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  margin-top: 1px;
}
.ch-badge {
  font-size: var(--text-xs);
  padding: 2px var(--space-2);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--success) 15%, transparent);
  color: var(--success);
  flex-shrink: 0;
}
.ch-arrow {
  font-size: var(--text-xs);
  color: var(--text-muted);
  flex-shrink: 0;
}
.channel-form {
  padding: 0 var(--space-4) var(--space-4);
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-top: var(--space-4);
}
/* .form-group/.form-input/.form-hint 吃全局类，这里只补裸 label 的字号 */
.form-group label {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  font-weight: 500;
}
.form-check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-base);
  color: var(--text-primary);
  cursor: pointer;
}
.form-check input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
}
.hint-link {
  background: none;
  border: none;
  color: var(--accent);
  cursor: pointer;
  font-size: inherit;
  padding: 0;
  text-decoration: underline;
}
.hint-link:hover {
  color: var(--accent-hover);
}
.docs-row {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.save-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-5);
  padding: 0 var(--space-1);
}
.save-msg {
  font-size: var(--text-sm);
  color: var(--text-primary);
  font-weight: 500;
}
/* 保存按钮内的加载圈：currentColor 跟随按钮文字色（accent 底上即 --text-on-accent），零硬编码色 */
.spinner {
  width: var(--space-3);
  height: var(--space-3);
  border: 2px solid color-mix(in srgb, currentColor 30%, transparent);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
  display: inline-block;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
/* 提示条/步骤描述里的行内代码：只挂本页修饰类，不重定义全局 .alert */
.channels-tip code,
.step-desc code {
  background: var(--bg-elevated);
  padding: 1px var(--space-1);
  border-radius: var(--radius-xs);
  font-size: 0.85em;
  color: var(--accent);
  font-family: "Cascadia Code", "Fira Code", Consolas, monospace;
}
.weixin-card {
  border: 1px solid color-mix(in srgb, var(--brand-weixin) 40%, transparent);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--brand-weixin) 5%, var(--bg-surface));
  padding: var(--space-4);
  margin-top: var(--space-1);
}
/* 企微品牌蓝卡片 */
.wecom-card {
  border-color: color-mix(in srgb, var(--brand-wecom) 40%, transparent);
  background: color-mix(in srgb, var(--brand-wecom) 5%, var(--bg-surface));
}
.weixin-header {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
}
.weixin-steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.weixin-step {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
}
.step-num {
  width: var(--space-6);
  height: var(--space-6);
  border-radius: 50%;
  background: var(--accent);
  color: var(--text-on-accent);
  font-size: var(--text-xs);
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 2px;
}
.step-body {
  flex: 1;
}
.step-title {
  font-size: var(--text-base);
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 2px;
}
.step-desc {
  font-size: var(--text-xs);
  color: var(--text-secondary);
  margin-bottom: var(--space-3);
}
.weixin-msg {
  margin-top: var(--space-3);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  padding: var(--space-2) var(--space-3);
  background: var(--bg-elevated);
  border-radius: var(--radius-sm);
}
</style>