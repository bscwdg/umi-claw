<template>
  <div class="page-container skills-page">
    <div class="page-header">
      <div>
        <h1>技能管理</h1>
        <p class="text-muted text-sm" style="margin-top: 4px">
          管理 OpenClaw 便携式本地技能包 (基于子目录自动扫描)
        </p>
      </div>
      <div class="flex gap-2">
        <button
          class="btn"
          @click="handleSyncFromRemote"
          :disabled="actionLoading"
        >
          ☁️ 拉取云端技能
        </button>
        <button
          class="btn btn-primary"
          @click="handleImportZip"
          :disabled="actionLoading"
        >
          📥 导入技能压缩包
        </button>
        <button class="btn" @click="enableAll" :disabled="actionLoading">
          ⚡ 一键启用全部
        </button>
      </div>
    </div>

    <div class="flex gap-3" style="margin-bottom: 4px">
      <span class="badge badge-green">已启用 {{ enabledCount }}</span>
      <span class="badge badge-blue"
        >本地共扫描到 {{ skills.length }} 个技能</span
      >
    </div>

    <!-- 云端可更新技能勾选面板：拉取同步后若有更新则出现 -->
    <div v-if="pendingUpdates.length" class="card update-panel">
      <div class="skill-header">
        <div class="skill-name">🔄 云端有 {{ pendingUpdates.length }} 个技能可更新</div>
        <label class="flex gap-2 text-sm" style="align-items: center; cursor: pointer">
          <input
            type="checkbox"
            :checked="allSelected"
            @change="toggleSelectAll"
          />
          全选
        </label>
      </div>
      <div class="update-list">
        <label
          v-for="u in pendingUpdates"
          :key="u.id"
          class="update-item"
        >
          <input type="checkbox" v-model="selectedUpdates[u.id]" />
          <span class="update-id">{{ u.id }}</span>
          <span class="text-muted text-xs">
            {{ u.localVersion ?? "未记录" }} → {{ u.remoteVersion }}
            <span v-if="!u.localVersion" class="badge badge-yellow">未记录过版本</span>
          </span>
        </label>
      </div>
      <div class="update-actions">
        <button class="btn btn-sm" @click="dismissUpdates" title="仅本次忽略，下次拉取同步时会重新提示">
          忽略
        </button>
        <button
          class="btn btn-sm btn-primary"
          @click="handleApplyUpdates"
          :disabled="updating || selectedCount === 0"
        >
          {{ updating ? "更新中..." : `更新所选 (${selectedCount})` }}
        </button>
      </div>
    </div>

    <div class="skills-grid">
      <div v-for="skill in skills" :key="skill.id" class="skill-card card">
        <div class="skill-header">
          <div class="skill-name">{{ skill.name }}</div>
          <span class="text-muted text-xs">ID: {{ skill.id }}</span>
        </div>
        <p class="skill-desc text-muted text-sm">{{ skill.description }}</p>
        <div class="skill-footer">
          <span
            :class="skill.enabled ? 'badge badge-green' : 'badge badge-yellow'"
          >
            {{ skill.enabled ? "运行中" : "已禁用" }}
          </span>
          <div class="flex gap-2">
            <button
              v-if="!skill.enabled"
              class="btn btn-sm btn-success"
              @click="toggleSkill(skill.id, true)"
              :disabled="loadingMap[skill.id]"
            >
              {{ loadingMap[skill.id] ? "请稍候..." : "启用" }}
            </button>
            <button
              v-else
              class="btn btn-sm btn-danger"
              @click="toggleSkill(skill.id, false)"
              :disabled="loadingMap[skill.id]"
            >
              {{ loadingMap[skill.id] ? "请稍候..." : "禁用" }}
            </button>
            <button
              class="btn btn-sm btn-ghost"
              @click="rereadDescription(skill)"
              :disabled="loadingMap[skill.id]"
              title="重新从 SKILL.md 读取描述（只读不改文件），修复描述未显示的问题"
            >
              {{ loadingMap[skill.id] ? "请稍候..." : "🔄 重读描述" }}
            </button>
            <button
              class="btn btn-sm btn-danger"
              @click="askRemove(skill)"
              :disabled="loadingMap[skill.id]"
              title="从本地磁盘删除该技能（禁用只是不加载）"
            >
              {{ loadingMap[skill.id] ? "请稍候..." : "移除" }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="skills.length === 0"
      class="text-muted text-center"
      style="padding: 40px 0"
    >
      📂 暂未在 data/config/.openclaw/skills/ 目录下检测到子技能。
    </div>

    <!-- 移除技能确认 -->
    <ConfirmDialog
      v-model:visible="showRemoveConfirm"
      icon="🗑️"
      title="移除技能"
      :message="removeMessage"
      confirm-text="移除"
      danger
      @confirm="doRemove"
    />

    <!-- 云端新技能勾选弹窗（拉取后弹出，默认全选） -->
    <transition name="fade">
      <div
        v-if="availableSkills.length"
        class="modal-overlay"
        @click.self="cancelInstall"
      >
        <div class="modal-card modal-md">
          <div class="modal-header">
            <span class="modal-icon">☁️</span>
            <h4>选择要导入的云端技能</h4>
            <button class="btn btn-icon btn-sm" title="关闭" aria-label="关闭" @click="cancelInstall">✕</button>
          </div>
          <div class="modal-body">
            <div class="skill-header">
              <span class="text-muted text-sm"
                >发现 {{ availableSkills.length }} 个本地未安装的技能</span
              >
              <label
                class="flex gap-2 text-sm"
                style="align-items: center; cursor: pointer"
              >
                <input
                  type="checkbox"
                  :checked="allInstallSelected"
                  @change="toggleInstallSelectAll"
                />
                全选
              </label>
            </div>
            <div class="update-list">
              <template v-for="s in availableSkills" :key="s.id">
                <label class="update-item">
                  <input type="checkbox" v-model="selectedInstalls[s.id]" />
                  <span class="update-id">{{ s.id }}</span>
                  <span class="text-muted text-xs">
                    <span v-if="s.version" class="badge badge-blue"
                      >v{{ s.version }}</span
                    >
                    <span v-else class="badge badge-yellow">未登记版本</span>
                  </span>
                  <button
                    v-if="s.usage"
                    type="button"
                    class="btn btn-icon btn-sm"
                    :class="{ open: usageOpen[s.id] }"
                    title="查看用途说明"
                    @click.prevent.stop="toggleUsage(s.id)"
                  >
                    ?
                  </button>
                </label>
                <div v-if="s.usage && usageOpen[s.id]" class="usage-box">
                  {{ s.usage }}
                </div>
              </template>
            </div>
          </div>
          <div class="modal-footer">
            <button
              class="btn"
              @click="cancelInstall"
              :disabled="installing"
            >
              取消
            </button>
            <button
              class="btn btn-primary"
              @click="confirmInstall"
              :disabled="installing || installCount === 0"
            >
              {{ installing ? "导入中..." : `导入所选 (${installCount})` }}
            </button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="slide">
      <div v-if="toast" class="toast-container">
        <div class="toast" :class="toast.type">{{ toast.msg }}</div>
      </div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { useToast } from "@/composables/useToast";
import ConfirmDialog from "@/views/components/ConfirmDialog.vue";

interface SkillInfo {
  id: string; // 对应本地文件夹名 (slug)
  name: string; // SKILL.md 中的 name
  description: string; // SKILL.md 中的 description
  enabled: boolean; // openclaw.json 中的勾选状态
}

const skills = ref<SkillInfo[]>([]);
const loadingMap = ref<Record<string, boolean>>({});
const actionLoading = ref(false);
const { toast, showToast } = useToast();

// ── 云端技能更新面板状态 ──
interface UpdateCandidate {
  id: string;
  remoteVersion: string;
  localVersion: string | null;
}
const pendingUpdates = ref<UpdateCandidate[]>([]);
const selectedUpdates = ref<Record<string, boolean>>({});
const updating = ref(false);

const selectedCount = computed(
  () => Object.values(selectedUpdates.value).filter(Boolean).length
);
const allSelected = computed(
  () =>
    pendingUpdates.value.length > 0 &&
    pendingUpdates.value.every((u) => selectedUpdates.value[u.id])
);

function toggleSelectAll() {
  const target = !allSelected.value;
  for (const u of pendingUpdates.value) {
    selectedUpdates.value[u.id] = target;
  }
}

function dismissUpdates() {
  pendingUpdates.value = [];
  selectedUpdates.value = {};
}

// ── 云端新技能勾选弹窗状态 ──
interface AvailableCandidate {
  id: string;
  version: string | null;
  usage: string;
}
const availableSkills = ref<AvailableCandidate[]>([]);
const selectedInstalls = ref<Record<string, boolean>>({});
const installing = ref(false);
// 「?」用途展开状态：每个技能独立，可同时展开多个对照
const usageOpen = ref<Record<string, boolean>>({});

function toggleUsage(id: string) {
  usageOpen.value[id] = !usageOpen.value[id];
}

const installCount = computed(
  () =>
    availableSkills.value.filter((s) => selectedInstalls.value[s.id]).length
);
const allInstallSelected = computed(
  () =>
    availableSkills.value.length > 0 &&
    availableSkills.value.every((s) => selectedInstalls.value[s.id])
);

function toggleInstallSelectAll() {
  const target = !allInstallSelected.value;
  for (const s of availableSkills.value) {
    selectedInstalls.value[s.id] = target;
  }
}

function cancelInstall() {
  if (installing.value) return;
  availableSkills.value = [];
  selectedInstalls.value = {};
  usageOpen.value = {};
}

async function confirmInstall() {
  const ids = availableSkills.value
    .filter((s) => selectedInstalls.value[s.id])
    .map((s) => s.id);
  if (ids.length === 0) return;
  installing.value = true;
  try {
    const result = await window.api.skills.installSkills(ids);
    if (!result.success) {
      showToast("没有可导入的合法技能，请重新拉取", "error");
      return;
    }
    const failText = result.failed.length
      ? `，失败 ${result.failed.length} 个（${result.failed
          .filter((f: { id: string }) => f.id)
          .map((f: { id: string }) => f.id)
          .join("、")}）`
      : "";
    const skipText = result.skipped.length
      ? `，${result.skipped.length} 个已存在跳过`
      : "";
    showToast(
      `云端技能导入：${result.installed.length} 个已导入${skipText}${failText}`,
      result.failed.length ? "warning" : "success"
    );
    await load();
    if (result.failed.length === 0) {
      // 全部处理完才关闭弹窗
      availableSkills.value = [];
      selectedInstalls.value = {};
      usageOpen.value = {};
    } else {
      // 失败项保留勾选状态，直接再次点击即可重试；成功/跳过项移出
      const failedIds = new Set(
        result.failed.map((f: { id: string }) => f.id)
      );
      availableSkills.value = availableSkills.value.filter((s) =>
        failedIds.has(s.id)
      );
    }
  } catch (err) {
    showToast(`导入发生系统异常${toErrMsg(err)}`, "error");
  } finally {
    installing.value = false;
  }
}

// 动态计算当前已开启的技能数量
const enabledCount = computed(
  () => skills.value.filter((s) => s.enabled).length
);

// catch 到的 err 是 unknown：Error 取 message，普通对象直接拼接会得到 [object Object]
function toErrMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// 对应方向 A：全量扫描本地便携式子目录
async function load() {
  // 调用刚才在主进程实现好的 getInstalledSkills
  skills.value = await window.api.skills.getInstalledSkills();
}

// 对应方向 A 核心配套：动态控制启用/禁用
async function toggleSkill(id: string, targetStatus: boolean) {
  loadingMap.value[id] = true;
  try {
    // 调用主进程的 toggleSkillStatus 接口
    await window.api.skills.toggleSkillStatus(id, targetStatus);
    showToast(targetStatus ? "技能已成功启用" : "技能已成功禁用", "success");
    await load(); // 重新加载对齐最新状态
  } catch (err) {
    showToast("操作失败，请查看后台控制台", "error");
  } finally {
    loadingMap.value[id] = false;
  }
}

// ── 移除本地技能（删除磁盘目录，不只是禁用）──
const removeTarget = ref<SkillInfo | null>(null);
const showRemoveConfirm = ref(false);
const removeMessage = computed(() =>
  removeTarget.value
    ? `确定要移除「${removeTarget.value.name}」吗？技能目录将从本地磁盘删除（禁用只是暂时不加载，文件还在）。${
        removeTarget.value.enabled ? "该技能当前为启用状态，移除后立即失效。" : ""
      }`
    : ""
);

function askRemove(skill: SkillInfo) {
  removeTarget.value = skill;
  showRemoveConfirm.value = true;
}

async function doRemove() {
  const target = removeTarget.value;
  if (!target) return;
  loadingMap.value[target.id] = true;
  try {
    const result = await window.api.skills.removeSkill(target.id);
    if (result.success) {
      showToast(`技能「${target.name}」已移除`, "success");
      // 同步云端更新面板，避免已删技能还留在勾选列表
      pendingUpdates.value = pendingUpdates.value.filter((u) => u.id !== target.id);
      delete selectedUpdates.value[target.id];
      await load();
    } else {
      showToast(result.error || "移除失败", "error");
    }
  } catch (err) {
    showToast(`移除发生系统异常${toErrMsg(err)}`, "error");
  } finally {
    loadingMap.value[target.id] = false;
    removeTarget.value = null;
  }
}

// ── 重新读取描述：重新实时解析 SKILL.md 的 front matter（只读，不改动任何文件）──
async function rereadDescription(skill: SkillInfo) {
  loadingMap.value[skill.id] = true;
  try {
    await load(); // getInstalledSkills 每次都实时读盘解析
    const fresh = skills.value.find((s) => s.id === skill.id);
    if (fresh && fresh.description !== "暂无描述信息。") {
      showToast("已重新从 SKILL.md 读取描述", "success");
    } else {
      showToast(
        "仍未从该技能的 SKILL.md 解析到描述，请检查 front matter 中 description 的写法",
        "warning"
      );
    }
  } catch (err) {
    showToast(`重新读取发生系统异常${toErrMsg(err)}`, "error");
  } finally {
    loadingMap.value[skill.id] = false;
  }
}

// 一键打开所有扫描到的本地技能
async function enableAll() {
  actionLoading.value = true;
  const disabledSkills = skills.value.filter((s) => !s.enabled);
  // toggle 现在失败会 reject（不再内部吞错）：必须逐个 try/catch，否则中途任一失败会
  // 中断循环、后面的技能不切换；finally 保证 actionLoading 一定复位，不卡死转圈。
  let okCount = 0;
  let failCount = 0;
  try {
    for (const skill of disabledSkills) {
      try {
        await window.api.skills.toggleSkillStatus(skill.id, true);
        okCount++;
      } catch (e) {
        failCount++;
        console.error(`启用技能失败: ${skill.id}`, e);
      }
    }
    await load();
    if (failCount === 0) {
      showToast(`已一键启用 ${okCount} 个本地技能`, "success");
    } else {
      showToast(`已启用 ${okCount} 个，${failCount} 个失败`, "error");
    }
  } finally {
    actionLoading.value = false;
  }
}

// 🟢 拉取云端技能：先只读探测，新技能弹窗勾选（默认全选）后才下载导入
async function handleSyncFromRemote() {
  actionLoading.value = true;
  try {
    const result = await window.api.skills.probeRemote();
    if (result.success) {
      // 可更新列表进勾选面板（默认全选），与新装弹窗分开
      pendingUpdates.value = result.updates ?? [];
      selectedUpdates.value = {};
      for (const u of pendingUpdates.value) {
        selectedUpdates.value[u.id] = true;
      }

      if (result.available.length > 0) {
        // 弹出勾选框，默认全选；确认导入后才刷新列表
        availableSkills.value = result.available;
        selectedInstalls.value = {};
        for (const s of availableSkills.value) {
          selectedInstalls.value[s.id] = true;
        }
        const updateHint = pendingUpdates.value.length
          ? `；另有 ${pendingUpdates.value.length} 个可更新（见下方列表）`
          : "";
        showToast(
          `发现 ${availableSkills.value.length} 个可导入的新技能${updateHint}`,
          "success"
        );
      } else {
        const updateHint = pendingUpdates.value.length
          ? `；${pendingUpdates.value.length} 个可更新（见下方列表）`
          : "";
        showToast(
          `云端没有新技能可导入${updateHint}`,
          updateHint ? "success" : "warning"
        );
      }
    } else {
      showToast(result.error || "云端技能拉取失败", "error");
    }
  } catch (err) {
    showToast(`云端拉取发生系统异常${toErrMsg(err)}`, "error");
  } finally {
    actionLoading.value = false;
  }
}

// 🟢 应用勾选的云端技能更新（staging 覆盖替换，enabled 状态保留）
async function handleApplyUpdates() {
  const ids = pendingUpdates.value
    .filter((u) => selectedUpdates.value[u.id])
    .map((u) => u.id);
  if (ids.length === 0) return;
  updating.value = true;
  try {
    const result = await window.api.skills.applyUpdates(ids);
    if (!result.success) {
      showToast("没有可更新的合法技能，请重新拉取", "error");
      return;
    }
    const failText = result.failed.length
      ? `，失败 ${result.failed.length} 个（${result.failed
          .filter((f: { id: string }) => f.id)
          .map((f: { id: string }) => f.id)
          .join("、")}）`
      : "";
    showToast(
      `云端技能更新完成：${result.updated.length} 个已更新${failText}`,
      result.failed.length ? "warning" : "success"
    );
    // 已更新项从面板移除，失败的保留可重试；刷新列表
    pendingUpdates.value = pendingUpdates.value.filter(
      (u) => !result.updated.includes(u.id)
    );
    for (const id of result.updated) {
      delete selectedUpdates.value[id];
    }
    await load();
  } catch (err) {
    showToast(`更新发生系统异常${toErrMsg(err)}`, "error");
  } finally {
    updating.value = false;
  }
}

// 🟢 新增：处理压缩包导入并自动刷新列表
async function handleImportZip() {
  actionLoading.value = true;
  try {
    const result = await window.api.skills.importSkillZip();
    if (result.success) {
      showToast("技能包导入并解压成功！已自动上架。", "success");
      await load(); // 刷新列表，新导入的技能卡片会立刻呈现出来
    } else {
      // 如果是用户取消，不弹错误提示
      if (result.error !== "用户取消了选择") {
        showToast(result.error || "导入失败", "error");
      }
    }
  } catch (err) {
    showToast(`导入发生系统异常${toErrMsg(err)}`, "error");
  } finally {
    actionLoading.value = false;
  }
}

onMounted(async () => {
  await load();
  // 跳页回来时从主进程缓存恢复勾选面板，避免重新拉远端
  try {
    const cached = await window.api.skills.getPendingUpdates();
    if (Array.isArray(cached) && cached.length && !pendingUpdates.value.length) {
      pendingUpdates.value = cached;
      for (const u of pendingUpdates.value) {
        selectedUpdates.value[u.id] = true;
      }
    }
  } catch {
    /* 恢复失败不影响页面 */
  }
});
</script>

<style scoped>
.skills-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  width: 100%;
}
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
}

.skills-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: var(--space-4);
}
.skill-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  transition: all var(--duration-fast);
}
.skill-card:hover {
  border-color: var(--accent);
}
.skill-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.skill-name {
  font-size: var(--text-base);
  font-weight: 600;
}
.skill-desc {
  line-height: 1.5;
  min-height: 42px;
} /* 保持卡片等高体验 */
.skill-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: var(--space-1);
}

/* 云端可更新技能勾选面板 */
.update-panel {
  padding: var(--space-4);
}
.update-list {
  margin-top: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.update-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  cursor: pointer;
}
.update-id {
  font-weight: 600;
  font-size: var(--text-sm);
}
/* 更新面板按钮行：右对齐、与勾选列表隔 12px（§3.1 按钮行与间距） */
.update-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
/* 弹窗头右侧 ✕ 对齐（全局 .modal-header 只做左对齐骨架） */
.modal-header {
  justify-content: space-between;
}
.modal-header h4 {
  flex: 1;
}

/* 用途「?」按钮收编全局 .btn-icon，仅补展开态的 accent 描边 */
.btn-icon.open {
  border-color: var(--accent);
  color: var(--accent);
}

/* 点 ? 后展开的用途说明块 */
.usage-box {
  margin: 2px 0 var(--space-2) var(--space-6);
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-xs);
  line-height: 1.55;
  color: var(--text-muted);
  background: var(--accent-muted);
  border-left: 2px solid var(--accent);
  border-radius: var(--radius-sm);
}

/* Toast 收编全局 .toast-container/.toast；云端技能弹窗收编全局 .modal-*（含 .modal-md 尺寸）；
   fade/slide 过渡吃全局过渡类，本页不再重定义 */
</style>
