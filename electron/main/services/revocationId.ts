// electron/main/services/revocationId.ts —— 吊销 id 的唯一校验规则
//
// 为什么单独一个纯模块：签名索引（pluginIndex）在验签阶段就要拒绝坏的吊销条目，
// 安装器（pluginInstaller）落盘时还要再校验一次；两处必须同口径，不能各写一套。

export function isSafeRevocationId(id: string): boolean {
  return (
    id.length > 0 &&
    id.length <= 200 &&
    !/^__proto__$|^constructor$|^prototype$/.test(id) &&
    !/[\u0000-\u001f\u007f]/.test(id)
  )
}
