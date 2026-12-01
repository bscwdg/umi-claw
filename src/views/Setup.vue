<template>
  <div class="page-container setup-page">
    <div class="page-header">
      <div>
        <h1>环境初始化</h1>
        <p class="text-muted text-sm" style="margin-top: 4px">
          下载并配置 Node.js、OpenClaw 核心以及消息渠道运行环境
        </p>
      </div>
    </div>

    <div class="card env-status">
      <h3 style="margin-bottom: 16px">环境状态</h3>
      <div class="env-items">
        <div class="env-item">
          <div
            class="env-check"
            :class="{ ok: envInfo?.nodeInstalled, loading: envLoading }"
          >
            {{ envLoading ? "⏳" : envInfo?.nodeInstalled ? "✅" : "❌" }}
          </div>
          <div class="env-detail">
            <div class="env-name">Node.js 运行时</div>
            <div class="text-sm text-muted">
              {{
                envInfo?.nodeVersion ||
                (envInfo?.nodeInstalled === false ? "未安装" : "检测中...")
              }}
            </div>
            <div
              v-if="envInfo?.nodeVersion && !isNodeCompatible(envInfo.nodeVersion)"
              class="text-sm"
              style="margin-top: 2px; color: var(--danger)"
            >
              ⚠️ 版本过低，新版 OpenClaw 需要 Node v24.22.1+ / v26.12.1+，请更新
            </div>
          </div>
          <div
            v-if="envInfo?.nodeInstalled && !taskRunning"
            class="flex gap-2"
            style="margin-left: auto"
          >
            <button class="btn btn-sm" @click="toggleNodePanel">
              {{ showNodePanel ? "收起" : "🆙 更新 Node" }}
            </button>
          </div>
        </div>
        <div class="env-item">
          <div
            class="env-check"
            :class="{ ok: envInfo?.openClawInstalled, loading: envLoading }"
          >
            {{ envLoading ? "⏳" : envInfo?.openClawInstalled ? "✅" : "❌" }}
          </div>
          <div class="env-detail">
            <div class="env-name">OpenClaw 核心服务</div>
            <div class="text-sm" style="color: var(--text-primary); font-weight: 500">
              {{
                envInfo?.openClawVersion
                  ? `v${envInfo.openClawVersion}`
                  : envInfo?.openClawInstalled === false
                  ? "未安装"
                  : "检测中..."
              }}
            </div>
            <div
              v-if="updateInfo && !updateInfo.error"
              class="text-sm"
              :style="{ marginTop: '2px', color: updateInfo.hasUpdate ? 'var(--warning)' : 'var(--success)' }"
            >
              {{
                updateInfo.hasUpdate
                  ? `🆙 有新版本 v${updateInfo.latestVersion} 可用`
                  : `✓ 已更新至最新版本 v${updateInfo.latestVersion}`
              }}
            </div>
            <div
              v-else-if="updateInfo?.error"
              class="text-sm"
              style="margin-top: 2px; color: var(--danger)"
            >
              检查更新失败：{{ updateInfo.error }}
            </div>
          </div>
          <div
            v-if="envInfo?.openClawInstalled && !taskRunning"
            class="flex gap-2"
            style="margin-left: auto"
          >
            <button
              class="btn btn-sm"
              :disabled="checkingUpdate"
              @click="checkUpdate"
            >
              {{ checkingUpdate ? "检查中..." : "🔍 检查更新" }}
            </button>
          </div>
        </div>

        <div class="env-item">
          <div
            class="env-check"
            :class="{ ok: envInfo?.channelsInstalled, loading: envLoading }"
          >
            {{ envLoading ? "⏳" : envInfo?.channelsInstalled ? "✅" : "❌" }}
          </div>
          <div class="env-detail">
            <div class="env-name">消息渠道插件</div>
            <div class="text-sm text-muted">
              {{ channelPluginsText }}
            </div>
          </div>
        </div>

        <div class="env-item">
          <div class="env-check ok">📁</div>
          <div class="env-detail">
            <div class="env-name">数据目录</div>
            <div
              class="text-sm text-muted mono truncate"
              style="max-width: 400px"
            >
              {{ dataDirInfo?.current || envInfo?.dataDir || "--" }}
            </div>
            <div
              v-if="dataDirNotice"
              class="text-sm data-dir-notice"
            >
              {{ dataDirNotice }}
            </div>
            <div
              v-if="dataDirError"
              class="text-sm data-dir-error"
            >
              {{ dataDirError }}
            </div>
          </div>
          <div class="flex gap-2" style="margin-left: auto">
            <button
              class="btn btn-sm"
              :disabled="dataDirBusy || taskRunning"
              @click="chooseDataDir"
            >
              {{ dataDirBusy ? "选择中…" : "更改…" }}
            </button>
            <button
              v-if="dataDirPending"
              class="btn btn-sm btn-primary"
              :disabled="dataDirBusy || taskRunning"
              @click="restartApp"
            >
              立即重启
            </button>
          </div>
        </div>
      </div>
      <div class="btn-row mt-4">
        <button class="btn" @click="checkEnv">🔄 重新检测</button>
        <button class="btn" @click="openDataDir">📁 打开数据目录</button>
      </div>
    </div>

    <div v-if="showNodePanel && !taskRunning" class="card node-update-card">
      <h3 style="margin-bottom: 8px">更新 Node.js 运行时</h3>
      <p class="text-muted text-sm">
        更新前会自动停止 OpenClaw 服务，完成后自动重启。当前版本：{{
          envInfo?.nodeVersion || "未知"
        }}
      </p>
      <div
        class="flex gap-2"
        style="margin-top: 12px; align-items: center; flex-wrap: wrap"
      >
        <select
          v-model="selectedNodeVersion"
          class="form-input"
          style="width: 320px"
          :disabled="loadingNodeVersions"
        >
          <option v-for="item in nodeVersions" :key="item.version" :value="item.version">
            {{
              item.version +
              (item.lts ? "（LTS " + item.lts + "）" : "（当前版本线）") +
              (item.recommended ? " ✅ 推荐稳定版" : "") +
              (item.compatible ? "" : " · 不满足 OpenClaw 要求")
            }}
          </option>
          <option value="__custom__">自定义版本…</option>
        </select>
        <input
          v-if="selectedNodeVersion === '__custom__'"
          v-model="customNodeVersion"
          class="form-input"
          style="width: 160px"
          placeholder="如 v24.22.1"
        />
        <button
          class="btn btn-primary"
          :disabled="nodeUpdating"
          @click="startNodeUpdate"
        >
          {{ nodeUpdating ? "更新中..." : "确认更新" }}
        </button>
      </div>
      <div
        v-if="nodeVersionsError"
        class="text-sm"
        style="margin-top: 8px; color: var(--danger)"
      >
        {{ nodeVersionsError }}，可选择「自定义版本」直接填写，例如 v24.22.1。
      </div>
    </div>

    <div
      v-if="
        envInfo?.nodeInstalled &&
        envInfo?.openClawInstalled &&
        envInfo?.channelsInstalled &&
        !taskRunning
      "
      class="card success-card"
    >
      <div style="font-size: var(--text-hero)">🎉</div>
      <h3>环境已就绪！</h3>
      <p class="text-muted text-sm">
        运行时核心与微信基础插件已安装；其它渠道可在「渠道接入」页按需一键安装
      </p>
      <button class="btn btn-success btn-lg" @click="goToDashboard">
        前往控制台
      </button>
    </div>

    <div v-if="!taskRunning" class="card init-form">
      <h3 style="margin-bottom: 16px">
        {{
          envInfo?.nodeInstalled &&
          envInfo?.openClawInstalled &&
          envInfo?.channelsInstalled
            ? "重新安装环境"
            : "开始完整初始化"
        }}
      </h3>
      <div class="settings-list">
        <div class="setting-row">
          <div>
            <div class="setting-name">使用国内镜像（推荐）</div>
            <div class="text-sm text-muted">
              开启后使用腾讯云/淘宝 NPM 镜像，极大提升微信等渠道组件的下载速度
            </div>
          </div>
          <label class="toggle">
            <input type="checkbox" v-model="useMirror" />
            <span class="toggle-slider"></span>
          </label>
        </div>

        <div class="setting-row">
          <div>
            <div class="setting-name">自动同步内置渠道插件</div>
            <div class="text-sm text-muted">
              默认勾选。初始化会自动装配微信与 QQ 机器人渠道插件；飞书、企业微信、Slack
              在「渠道接入」页按需一键安装
            </div>
          </div>
          <div class="text-sm text-success" style="font-weight: 500">
            ✓ 自动捆绑
          </div>
        </div>
      </div>
      <button
        class="btn btn-primary btn-lg mt-4"
        @click="startInit"
      >
        🚀 开始一键全自动初始化
      </button>
    </div>

    <div v-if="initializing" class="card progress-card">
      <h3 style="margin-bottom: 20px">
        {{
          progress?.done && !progress?.error
            ? "✅ 初始化及渠道部署完成！"
            : "⚙️ 正在拼命装配中..."
        }}
      </h3>

      <div class="progress-bar-wrap">
        <div
          class="progress-bar"
          :style="{ width: progress?.percent + '%' }"
        ></div>
      </div>
      <div
        class="flex justify-between text-sm text-muted"
        style="margin-top: 6px"
      >
        <span>{{ progress?.stage }} — {{ progress?.step }}</span>
        <span>{{ progress?.percent?.toFixed(0) }}%</span>
      </div>

      <div class="step-log">
        <div
          v-for="(s, i) in stepLog"
          :key="i"
          class="step-entry"
          :class="{ active: i === stepLog.length - 1 }"
        >
          <span class="step-dot">{{
            i === stepLog.length - 1 && !progress?.done ? "⏳" : "✅"
          }}</span>
          <span>{{ s }}</span>
        </div>
      </div>

      <div v-if="progress?.error" class="error-msg">
        ❌ {{ progress.error }}
        <button
          class="btn btn-sm mt-3"
          @click="envSetup.dismissCard()"
        >
          重新尝试
        </button>
      </div>

      <div
        v-if="progress?.done && !progress?.error"
        class="btn-row mt-4"
      >
        <button class="btn btn-success" @click="goToDashboard">
          🎉 全套就绪，进入控制台
        </button>
        <button
          class="btn"
          @click="
            envSetup.dismissCard();
            checkEnv();
          "
        >
          再次全面检测
        </button>
      </div>
    </div>

    <!-- 发现新版本时的确认弹窗 -->
    <ConfirmDialog
      v-model:visible="showUpdateDialog"
      icon="🆙"
      title="发现新版本"
      confirm-text="立即更新"
      @confirm="confirmUpdate"
    >
      <p style="margin: 0 0 14px">检测到 OpenClaw 有新版本可用，是否立即更新？</p>
      <div class="version-compare">
        <span class="ver-old">当前 v{{ updateInfo?.currentVersion || "未知" }}</span>
        <span class="ver-arrow">→</span>
        <span class="ver-new">最新 v{{ updateInfo?.latestVersion }}</span>
      </div>
    </ConfirmDialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, watch } from "vue";
import { useRouter } from "vue-router";
import { storeToRefs } from "pinia";
import ConfirmDialog from "@/views/components/ConfirmDialog.vue";
import { openWizard } from "@/composables/useWizardGate";
import { isPluginEnabled } from "@/renderer/pluginUi";
import { useEnvSetupStore, type EnvTaskKind } from "@/stores/envSetup";

const router = useRouter();
const envSetup = useEnvSetupStore();
// 进度卡片状态来自 store：初始化/更新执行期间切走页面再切回，进度与步骤日志不丢失
const { initializing, progress, stepLog, taskRunning } = storeToRefs(envSetup);
const envInfo = ref<any>(null);
const envLoading = ref(false);
const useMirror = ref(true);
const checkingUpdate = ref(false);
const showUpdateDialog = ref(false);
const updateInfo = ref<{
  currentVersion?: string;
  latestVersion?: string;
  hasUpdate?: boolean;
  error?: string;
} | null>(null);

async function checkEnv() {
  envLoading.value = true;
  try {
    // 主进程返回全量渠道插件安装态（channelPlugins）；channelsInstalled 只表示微信基础插件
    envInfo.value = await window.api.env.check();
    console.log("envInfo updated:", envInfo.value);
  } finally {
    envLoading.value = false;
  }
}

/**
 * 环境卡片文案：按渠道逐个展示安装态，不再笼统宣称「所有渠道已就绪」。
 * 钉钉/公众号在 OpenClaw 2026.11.x 没有渠道插件，不在这份列表里（渠道页也不再承诺可安装）。
 */
const channelPluginsText = computed(() => {
  const list = envInfo.value?.channelPlugins as
    | Array<{ label?: string; installed?: boolean }>
    | undefined;
  if (envLoading.value) return "检测中...";
  if (!list?.length) {
    return envInfo.value?.channelsInstalled
      ? "微信插件已就绪；其它渠道按需安装"
      : "未安装或依赖缺失";
  }
  const parts = list.map((p) => `${p.label ?? "渠道"}${p.installed ? "✓" : "✗"}`);
  return list.some((p) => !p.installed)
    ? `${parts.join(" · ")}（未装的可在「渠道接入」页一键安装）`
    : parts.join(" · ");
});

/** 版本比较：installed ≥ target（只比较前三段数字，忽略 v 前缀/预发布后缀） */
function isVersionAtLeast(installed: string, target: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/i, "")
      .split(/[.\-+]/)
      .slice(0, 3)
      .map((n) => Number(n) || 0);
  const a = parse(installed);
  const b = parse(target);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/**
 * 初始化/更新成功后，把顶部「OpenClaw 核心服务」的更新提示收敛成绿色「已更新至最新版本」。
 *
 * 版本一律以磁盘实际安装为准（checkEnv 刚读过 package.json）：
 * 任务回执/进度广播都不可靠（可能在页面卸载期间完成），旧实现只在 startUpdate 里同步，
 * 走「一键初始化」更新完仍会显示旧版本 + 「有新版本可用」。
 */
function syncUpdateInfoAfterSuccess(kind: EnvTaskKind | null): void {
  if (kind !== "init" && kind !== "update") return;
  const installed = envInfo.value?.openClawVersion as string | undefined;
  if (!installed) return;
  const latest = updateInfo.value?.latestVersion;
  // 已知最新版本且本地仍落后（例如镜像还没同步到最新）→ 保留黄色提醒，不谎报「已最新」
  if (latest && !isVersionAtLeast(installed, latest)) return;
  updateInfo.value = {
    currentVersion: installed,
    latestVersion: latest ?? installed,
    hasUpdate: false,
  };
}

async function startInit() {
  // 任务状态/进度订阅都在 store 单例里：切走页面时 Setup.vue 卸载不影响任务，
  // 切回来进度卡片与步骤日志仍在，也无法重复触发第二次初始化（store + 主进程双保险）
  const res = await envSetup.runTask(
    "init",
    { stage: "环境准备", step: "开始拉取初始化底座...", percent: 0, done: false },
    () => window.api.env.init({ useMirror: useMirror.value })
  );
  if (res?.inFlight) return;
  if (res?.success) {
    // 初始化成功后仍可能有非致命警告（如网关重启失败），不能静默吞掉
    envSetup.markDone(
      "恭喜，全套环境初始化部署成功！" + (res.warning ? `（${res.warning}）` : "")
    );
  } else if (res?.error) {
    envSetup.markError(res.error);
  }
  let envRefreshed = false;
  try {
    await checkEnv();
    envRefreshed = true;
  } catch (e) {
    console.error("刷新环境状态失败：", e);
  }
  // 初始化内部会顺带把核心更新到最新：以磁盘实际版本为准刷新顶部状态
  // （checkEnv 没成功就不能拿旧版本号去报「已最新」）
  if (res?.success && envRefreshed) syncUpdateInfoAfterSuccess("init");
}

async function startUpdate() {
  const res = (await envSetup.runTask(
    "update",
    { stage: "检查更新", step: "正在准备更新 OpenClaw...", percent: 0, done: false },
    () => window.api.env.update({ useMirror: useMirror.value })
  )) as any;
  if (res?.inFlight) return;
  if (res?.success) {
    const upToDate =
      res.previousVersion && res.currentVersion === res.previousVersion;
    envSetup.markDone(
      (upToDate
        ? `已是最新版本 v${res.currentVersion}`
        : `更新成功：v${res.previousVersion ?? "未知"} → v${res.currentVersion ?? "未知"}`) +
        (res.warning ? `（${res.warning}）` : "")
    );
  } else if (res?.error) {
    envSetup.markError(res.error);
  }
  try {
    await checkEnv();
  } catch (e) {
    console.error("刷新环境状态失败：", e);
  }
  if (res?.success) {
    // 以磁盘实际安装版本为准同步（界面「版本号」的唯一来源是 checkEnv 的结果，
    // 回执里的 currentVersion 只用来即时兜底，避免两者出现偏差）
    if (envInfo.value && res.currentVersion) {
      envInfo.value = {
        ...envInfo.value,
        openClawInstalled: true,
        openClawVersion: res.currentVersion,
      };
    }
    syncUpdateInfoAfterSuccess("update");
  }
  // 更新失败时保留原有 updateInfo（“有新版本”提示不消失），便于用户重新触发更新
}


async function checkUpdate() {
  // 上一任务刚结束时进度卡片可能停在完成态，先关闭，避免遮挡状态区操作
  envSetup.dismissCard();
  checkingUpdate.value = true;
  updateInfo.value = null;
  try {
    const res = await window.api.env.checkLatest({ useMirror: useMirror.value });
    updateInfo.value = res.success
      ? {
          currentVersion: res.currentVersion,
          latestVersion: res.latestVersion,
          hasUpdate: res.hasUpdate,
        }
      : { error: res.error };
    if (res.success && res.hasUpdate) {
      showUpdateDialog.value = true;
    }
  } catch (e: any) {
    updateInfo.value = { error: e?.message || "检查更新失败" };
  } finally {
    checkingUpdate.value = false;
  }
}

function confirmUpdate() {
  showUpdateDialog.value = false;
  startUpdate();
}

function openDataDir() {
  window.api.config.openDataDir();
}

// ---- 数据目录更改（5.0）----
//
// 为什么必须重启：数据目录在 ConfigManager 构造期解析（配置、插件库、网关安装目录都基于它），
// 运行期改路径会让已打开的库/worker 与新路径打架。所以这里只做「选择 → 校验落盘 → 提示重启」，
// 不自动迁移/删除任何数据：新目录为空，旧数据留在原目录，由用户自行复制。
const dataDirBusy = ref(false);
const dataDirNotice = ref("");
const dataDirError = ref("");
/** 已保存覆盖目录但尚未重启（重启前 current 仍是旧目录） */
const dataDirPending = ref(false);
const dataDirInfo = ref<{ current: string; override: string | null; overrideUnusable: string | null } | null>(null);

async function loadDataDirInfo() {
  try {
    const info = await window.api.config.getDataDirInfo();
    dataDirInfo.value = info;
    // 覆盖目录存在但本次启动不可用（移动盘/U 盘未就绪）：已临时回退默认目录，
    // 不能再提示「重启生效」——重启只会再次回退；磁盘恢复后重启才会切回去。
    if (info.overrideUnusable) {
      dataDirPending.value = false;
      dataDirNotice.value = `已保存的数据目录当前不可用（磁盘未连接或路径无效）：${info.overrideUnusable}。本次已临时使用默认目录，磁盘恢复后重启即可切回。`;
      return;
    }
    // 用户此前已更改过但还没重启：重新进入环境页时要把「待重启」状态还原出来
    if (info.override && info.override !== info.current) {
      dataDirPending.value = true;
      dataDirNotice.value = `已保存新数据目录：${info.override}。需重启生效；新目录为空，旧数据仍在原目录（可先点「打开数据目录」复制）。`;
    }
  } catch (e: any) {
    // 读取覆盖状态失败不影响其它环境卡片
    dataDirError.value = `读取数据目录状态失败：${e?.message || "未知错误"}`;
  }
}

async function chooseDataDir() {
  if (dataDirBusy.value) return;
  dataDirBusy.value = true;
  dataDirNotice.value = "";
  dataDirError.value = "";
  try {
    const res = await window.api.config.chooseDataDir();
    // 取消是正常路径（主进程回 { ok:true, data:null }），不提示错误
    if (!res) return;
    dataDirPending.value = res.requiresRestart;
    dataDirNotice.value = res.requiresRestart
      ? `已选择新数据目录：${res.dataDir}。需重启生效；新目录为空，旧数据仍在原目录（可先点「打开数据目录」复制）。`
      : "数据目录未变化。";
    await loadDataDirInfo();
  } catch (e: any) {
    dataDirError.value = `更改数据目录失败：${e?.message || "未知错误"}`;
  } finally {
    dataDirBusy.value = false;
  }
}

async function restartApp() {
  dataDirBusy.value = true;
  dataDirError.value = "";
  try {
    await window.api.config.restartApp();
    // 主进程会延迟 200ms 再重启：保持按钮禁用，避免用户在退出前重复点击
    dataDirNotice.value = "正在重启应用…";
  } catch (e: any) {
    dataDirError.value = `重启失败：${e?.message || "未知错误"}`;
    dataDirBusy.value = false;
  }
}

async function goToDashboard() {
  // §八：首启向导「Setup 后接续」——向导未完成先开向导弹窗，否则进控制台。
  // work 是插件：停用时 `work:wizard:status` 没有 handler，盲调会抛
  // No handler registered（真实缺陷，非潜在风险），所以先判启用态。
  if (isPluginEnabled("work")) {
    try {
      const s = await window.api.work.wizard.status()
      if (!s.completed) {
        // 向导会写 work 数据（画像/资料库/待办），必须先过「工作须知」；应用协议也必须已同意
        // （删除向导协议页后向导不再自保，入口要一次判全，避免撤销应用协议后向导先写数据再报错）。
        const notice = await window.api.work.notice.status().catch(() => null)
        const consent = await window.api.consent.status().catch(() => null)
        if (notice?.agreed && consent?.consent) {
          // 向导已改为弹窗（北 2026-09-24）：不跳路由，开弹窗即可
          openWizard()
          return
        }
      }
    } catch {
      // 读取失败不阻断：按原流程进控制台（绝不阻塞启动）
    }
  }
  router.push("/dashboard")
}

// ---- Node 运行时更新 ----
const showNodePanel = ref(false);
const nodeUpdating = ref(false);
const loadingNodeVersions = ref(false);
const nodeVersions = ref<
  Array<{
    version: string;
    lts: string | false;
    compatible: boolean;
    recommended: boolean;
  }>
>([]);
const selectedNodeVersion = ref("");
const customNodeVersion = ref("");
const nodeVersionsError = ref("");

// 必须与 electron/main/downloadManager.ts 的 OPENCLAW_NODE_RANGE 保持一致：
// 新版 OpenClaw 的 engines.node 为 >=24.22.1 <25 || >=26.12.1。
function isNodeCompatible(v: string): boolean {
  const m = v.replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return true;
  const [maj, min, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (maj === 24) return min > 22 || (min === 22 && patch >= 1);
  if (maj === 25) return false;
  if (maj === 26) return min > 12 || (min === 12 && patch >= 1);
  return maj > 26;
}

async function toggleNodePanel() {
  showNodePanel.value = !showNodePanel.value;
  if (showNodePanel.value && nodeVersions.value.length === 0) {
    loadingNodeVersions.value = true;
    nodeVersionsError.value = "";
    try {
      const res = await window.api.env.getNodeVersions({
        useMirror: useMirror.value,
      });
      if (res?.success) {
        nodeVersions.value = res.versions;
        const recommended =
          res.versions.find((x: any) => x.recommended) ||
          res.versions.find((x: any) => x.compatible) ||
          res.versions[0];
        selectedNodeVersion.value = recommended
          ? recommended.version
          : "__custom__";
        if (!recommended) customNodeVersion.value = "v24.22.1";
      } else {
        nodeVersionsError.value = res?.error || "获取推荐版本失败";
        selectedNodeVersion.value = "__custom__";
        customNodeVersion.value = "v24.22.1";
      }
    } catch (e: any) {
      nodeVersionsError.value = e?.message || "获取推荐版本失败";
      selectedNodeVersion.value = "__custom__";
      customNodeVersion.value = "v24.22.1";
    } finally {
      loadingNodeVersions.value = false;
    }
  }
}

async function startNodeUpdate() {
  const version =
    selectedNodeVersion.value === "__custom__"
      ? customNodeVersion.value.trim()
      : selectedNodeVersion.value;
  if (!version) return;

  nodeUpdating.value = true;
  const res = (await envSetup.runTask(
    "node",
    { stage: "Node.js", step: `准备更新 Node 到 ${version}...`, percent: 0, done: false },
    () => window.api.env.updateNode({ version, useMirror: useMirror.value })
  )) as any;
  if (!res?.inFlight) {
    if (res?.success) {
      envSetup.markDone(
        `Node.js 更新成功：${res.previousVersion ?? "旧版"} → ${res.currentVersion}${
          res.warning ? `（${res.warning}）` : ""
        }`
      );
    } else if (res?.error) {
      envSetup.markError(res.error);
    }
  }

  nodeUpdating.value = false;
  showNodePanel.value = false;
  try {
    await checkEnv();
  } catch (e) {
    console.error("刷新环境状态失败：", e);
  }
}

// 任务可能在页面卸载期间完成（进度状态在 store 里，切走再切回不会重新拿到任务回执）：
// 监听 in-flight 下降沿兜底刷新顶部状态，避免「一键初始化已更新完，但顶部仍显示旧版本 + 有新版本可用」。
watch(taskRunning, async (running, wasRunning) => {
  if (!wasRunning || running) return;
  const kind = envSetup.currentKind;
  const finishedOk = Boolean(progress.value?.done && !progress.value?.error);
  try {
    await checkEnv();
  } catch (e) {
    console.error("刷新环境状态失败：", e);
    return;
  }
  if (finishedOk) syncUpdateInfoAfterSuccess(kind);
});

onMounted(async () => {
  // 数据目录状态与环境的检测互不阻塞：即使环境探测失败，也要能显示/更改数据目录
  void loadDataDirInfo();
  try {
    await checkEnv();
  } catch (e) {
    console.error("刷新环境状态失败：", e);
    return;
  }
  // 任务已经在别处完成（页面卸载期间跑完再挂载回来）：挂载时也把顶部状态收敛一次
  const p = progress.value;
  if (p?.done && !p?.error) syncUpdateInfoAfterSuccess(envSetup.currentKind);
});
</script>

<style scoped>
.setup-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  width: 100%;
}
.node-update-card {
  margin-top: calc(var(--space-2) * -1);
}
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
}
.env-items {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.env-item {
  display: flex;
  align-items: center;
  gap: var(--space-4);
}
.env-check {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--text-xl);
  flex-shrink: 0;
}
.env-name {
  font-size: var(--text-base);
  font-weight: 500;
}
/* 数据目录更改提示：成功/待重启用正文色，失败用危险色（不加背景，避免抢环境卡片视觉） */
.data-dir-notice {
  margin-top: 2px;
  color: var(--text-primary);
}
.data-dir-error {
  margin-top: 2px;
  color: var(--danger);
}
.success-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-3);
  text-align: center;
  padding: var(--space-8);
  border-color: var(--success-border);
  background: var(--success-muted);
}
.settings-list {
  display: flex;
  flex-direction: column;
}
.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border-muted);
}
.setting-row:last-child {
  border-bottom: none;
}
.setting-name {
  font-weight: 500;
}
.progress-bar-wrap {
  width: 100%;
  height: 6px;
  background: var(--bg-elevated);
  border-radius: var(--radius-xs);
  overflow: hidden;
}
.progress-bar {
  height: 100%;
  background: linear-gradient(90deg, var(--accent), var(--accent-hover));
  border-radius: var(--radius-xs);
  /* 进度条需要肉眼可感知的推进感，0.4s 慢于通用 --duration-* 档位，属刻意保留 */
  transition: width 0.4s ease;
}
.step-log {
  margin-top: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  max-height: 200px;
  overflow-y: auto;
  padding: var(--space-3);
  background: var(--bg-base);
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-muted);
}
.step-entry {
  display: flex;
  gap: var(--space-2);
  font-size: var(--text-xs);
  font-family: var(--font-mono);
  color: var(--text-muted);
}
.step-entry.active {
  color: var(--text-primary);
}
.step-dot {
  flex-shrink: 0;
}
.error-msg {
  margin-top: var(--space-4);
  padding: var(--space-3);
  background: var(--danger-muted);
  border: 1px solid var(--danger-border);
  border-radius: var(--radius-sm);
  color: var(--danger);
  font-size: var(--text-sm);
  display: flex;
  flex-direction: column;
}
.version-compare {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-top: var(--space-4);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}
.ver-old {
  color: var(--text-muted);
}
.ver-arrow {
  color: var(--text-muted);
}
.ver-new {
  color: var(--success);
  font-weight: 600;
}
</style>
