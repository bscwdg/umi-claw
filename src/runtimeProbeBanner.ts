// src/runtimeProbeBanner.ts —— 环境探针失败横幅文案/动作判定（纯函数，便于验收）
//
// 为什么单独：low-integrity / integrity-check-failed 靠“重装运行环境”解决不了，
// 不能继续给用户重装按钮，也不能在重装成功后假装修好了。

export interface RuntimeProbeBannerView {
  message: string
  canReinstall: boolean
}

export function buildRuntimeProbeBanner(reason: string, detail?: string): RuntimeProbeBannerView {
  const text =
    reason === 'timeout'
      ? '运行环境探测超时（可能是安全软件或慢盘）'
      : reason === 'low-integrity'
        ? '便携 Node 处于低完整性，自动修复未成功；请重启应用并检查安装目录完整性（OpenClaw 外部工具可能无法写入）'
        : reason === 'integrity-check-failed'
          ? '无法确认便携 Node 完整性（检测超时或失败）；请重启应用并检查安全软件/安装目录（OpenClaw 外部工具可能无法写入）'
          : '运行环境可能被限制写入（低完整性/目录只读），数据将无法保存'
  return {
    message: `${text}。${detail ? `（${detail}）` : ''}`,
    canReinstall: reason !== 'low-integrity' && reason !== 'integrity-check-failed'
  }
}
