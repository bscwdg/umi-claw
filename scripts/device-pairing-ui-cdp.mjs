// scripts/device-pairing-ui-cdp.mjs —— 用 CDP 真实鼠标事件回归设备配对 UI（手工测试，不是 accept 套件）
//
// 前置：
//   1. 开发宿主带 `--remoteDebuggingPort 9222` 启动；
//   2. Umi Claw 主窗口已还原到前台（最小化时 Input 鼠标事件和 Vue transition 会失效）；
//   3. 大肥鱼已启用、设备桥运行中、目标设备已配对且在线。
//
// 用法：
//   node scripts/device-pairing-ui-cdp.mjs [--device feiyu-esp32] [--cdp http://127.0.0.1:9222]
//
// 该脚本会真实解除并重新批准设备；失败时会尽力恢复到已配对状态，过程中不要按 Ctrl+C 终止。

const argv = process.argv.slice(2)
const argValue = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const DEVICE_ID = argValue('--device', 'feiyu-esp32')
const CDP_URL = argValue('--cdp', 'http://127.0.0.1:9222')

if (typeof WebSocket === 'undefined') {
  console.error('需要 Node 22+（内置 WebSocket）；当前 Node 不支持，请用较新的 Node 执行本脚本。')
  process.exit(2)
}

const targets = await (await fetch(`${CDP_URL}/json/list`)).json()
const page = targets.find(
  (p) =>
    p.type === 'page' &&
    p.url.includes('localhost:5173') &&
    !p.url.includes('character-pet')
)
if (!page) throw new Error('没有找到 Umi Claw 主窗口 renderer 页面')

const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
ws.onmessage = (e) => {
  const m = JSON.parse(e.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
}
await new Promise((resolve, reject) => {
  ws.onopen = resolve
  ws.onerror = reject
})
const call = (method, params) =>
  new Promise((resolve) => {
    const i = ++id
    pending.set(i, resolve)
    ws.send(JSON.stringify({ id: i, method, params }))
  })
const evalValue = async (expression) => {
  const out = await call('Runtime.evaluate', {
    returnByValue: true,
    awaitPromise: true,
    expression
  })
  if (out.result?.exceptionDetails) throw new Error(JSON.stringify(out.result.exceptionDetails))
  return out.result?.result?.value
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (probe, timeoutMs = 15000, intervalMs = 400) => {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await probe()
    if (last) return last
    await sleep(intervalMs)
  }
  throw new Error(`等待超时（${timeoutMs}ms）`)
}
const rowScope = `(b.closest('.device-row')?.innerText ?? '').includes(${JSON.stringify(DEVICE_ID)})`

const findButton = async (label, scope = 'true') => {
  const value = await evalValue(`(() => {
    const match = [...document.querySelectorAll('button')].find(
      (b) => b.textContent.trim() === ${JSON.stringify(label)} &&
        !b.disabled &&
        b.getClientRects().length > 0 &&
        ${scope}
    );
    if (!match) return null;
    match.scrollIntoView({ block: 'center', inline: 'center' });
    const r = match.getBoundingClientRect();
    return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  })()`)
  return value ? JSON.parse(value) : null
}
// WP-C：批准按钮文案随是否有配对码变化（「码一致，批准配对」/「仍要批准配对（旧固件…）」），
// 统一按包含「批准配对」在行内找可用按钮；优先带「码一致」的主按钮，避免误点旧固件回退钮。
const findApproveButton = async (scope = rowScope) => {
  const value = await evalValue(`(() => {
    const buttons = [...document.querySelectorAll('button')].filter(
      (b) => b.textContent.includes('批准配对') &&
        !b.disabled &&
        b.getClientRects().length > 0 &&
        ${scope}
    );
    const match = buttons.find((b) => b.textContent.includes('码一致')) ?? buttons[0] ?? null;
    if (!match) return null;
    match.scrollIntoView({ block: 'center', inline: 'center' });
    const r = match.getBoundingClientRect();
    return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2, text: match.textContent.trim() });
  })()`)
  return value ? JSON.parse(value) : null
}
const clickApprove = async (scope = rowScope) => {
  const target = await findApproveButton(scope)
  if (!target) throw new Error('找不到可点击的批准配对按钮（码可能已过期或设备离线）')
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y })
  await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 })
  await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 })
  console.log(`clicked approve: ${target.text}`)
}
const waitForButton = async (label, scope, timeoutMs = 10000) => {
  const button = await waitFor(() => findButton(label, scope), timeoutMs)
  return button
}
const mouseClick = async (label, scope = 'true') => {
  const target = await findButton(label, scope)
  if (!target) throw new Error(`找不到可点击按钮：${label}`)
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y })
  await call('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: target.x,
    y: target.y,
    button: 'left',
    clickCount: 1
  })
  await call('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: target.x,
    y: target.y,
    button: 'left',
    clickCount: 1
  })
  console.log(`clicked ${label}`)
}
const deviceList = async () => {
  const value = await evalValue(`(async () => JSON.stringify(await window.api.character.device.list()))()`)
  return JSON.parse(value)
}
const findDevice = async () => (await deviceList()).find((d) => d.deviceId === DEVICE_ID)
const waitForDevice = (predicate, timeoutMs = 15000) =>
  waitFor(async () => {
    const device = await findDevice()
    return device && predicate(device) ? device : null
  }, timeoutMs)
const modalText = () => evalValue(`document.querySelector('.modal-card')?.innerText ?? ''`)
const waitForModal = (needle, timeoutMs = 5000) =>
  waitFor(async () => {
    const text = await modalText()
    return text.includes(needle) ? text : null
  }, timeoutMs)
const waitForModalGone = (timeoutMs = 5000) =>
  waitFor(async () => ((await modalText()) === '' ? true : null), timeoutMs)
const approveUntilPaired = async (timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs
  let last = null
  let lastClickError = null
  while (Date.now() < deadline) {
    last = await findDevice()
    if (last?.paired && last.authenticated) return last
    if (last?.pending && last.online) {
      // WP-C：优先核对宿主卡片码与设备屏一致（真机人工/前置已确认），点「码一致，批准配对」。
      // 暂时找不到按钮（码过期/重渲染）允许下一轮重试，但保留末次错误便于超时排障（审查 P3-3）。
      try {
        await clickApprove(rowScope)
        lastClickError = null
      } catch (error) {
        lastClickError = error?.message ?? String(error)
      }
    }
    await sleep(1000)
  }
  throw new Error(
    `批准后设备未恢复 paired/authenticated：${JSON.stringify(last ?? null)}` +
      (lastClickError ? `；最后一次点击错误：${lastClickError}` : '')
  )
}

let unpairStarted = false
async function restorePairing() {
  const modal = await modalText()
  if (modal.includes('解除设备配对')) {
    try {
      await mouseClick('取消', `(b.closest('.modal-card')?.innerText ?? '').includes('解除设备配对')`)
      await waitForModalGone(3000)
    } catch (error) {
      console.warn(`[warn] 关闭残留确认弹窗失败：${error?.message ?? error}`)
    }
  }
  const device = await findDevice()
  if (!device || device.paired) return
  if (!device.pending) return
  await approveUntilPaired(30000)
}

process.on('SIGINT', async () => {
  console.warn('\n收到中断，尝试恢复设备配对...')
  if (unpairStarted) {
    try {
      await restorePairing()
    } catch (error) {
      console.error(`恢复配对失败，请手动在 UI 批准 ${DEVICE_ID}：${error?.message ?? error}`)
    }
  }
  process.exit(1)
})

await call('Page.bringToFront', {})
try {
  await call('Page.setWebLifecycleState', { state: 'active' })
} catch {
  /* 某些 Electron 版本不支持；继续 */
}
try {
  await call('Emulation.setFocusEmulationEnabled', { enabled: true })
} catch {
  /* 某些 Electron 版本不支持；继续 */
}
const visibility = await evalValue('document.visibilityState')
if (visibility !== 'visible') {
  throw new Error(
    `document.visibilityState=${visibility}；请先把 Umi Claw 主窗口还原到前台（最小化时点击会失效）`
  )
}
if (!(await evalValue('Boolean(window.api?.character?.device?.list)'))) {
  throw new Error('选中的页面不是 Umi Claw 主窗口（缺少 window.api.character.device）')
}

await evalValue(`(async () => {
  location.hash = '#/character';
  await new Promise((r) => setTimeout(r, 1500));
})()`)
await waitFor(
  async () => ((await evalValue('document.body.innerText.includes("硬件设备")')) ? true : null),
  6000
)

const expand = await findButton('展开', `(b.parentElement?.innerText ?? '').includes('硬件设备')`)
if (expand) {
  await mouseClick('展开', `(b.parentElement?.innerText ?? '').includes('硬件设备')`)
}
await waitForButton('解除配对', rowScope, 8000)

const before = await findDevice()
if (!before || !before.paired || !before.online) {
  throw new Error(`目标设备 ${DEVICE_ID} 必须已配对且在线：${JSON.stringify(before ?? null)}`)
}

// 1) 打开确认弹窗后取消：设备应保持配对
await mouseClick('解除配对', rowScope)
await waitForModal('解除设备配对')
await mouseClick('取消', `(b.closest('.modal-card')?.innerText ?? '').includes('解除设备配对')`)
await waitForModalGone()
const afterCancel = await waitForDevice((d) => d.paired, 4000)
if (!afterCancel.paired) throw new Error('取消后设备仍应保持配对')
console.log('cancel keeps paired')

// 2) 再次解除并确认：设备断开后回到 pending
await mouseClick('解除配对', rowScope)
await waitForModal('解除设备配对')
await mouseClick('解除配对', `(b.closest('.modal-card')?.innerText ?? '').includes('解除设备配对')`)
unpairStarted = true
try {
  await waitForModalGone()
  const pending = await waitForDevice((d) => d.pending && d.online, 15000)
  console.log(`afterUnpair=${JSON.stringify([pending])}`)
  if (pending.paired) throw new Error('解除后设备仍标记 paired')

  // 3) 点击 UI「批准配对」：恢复 paired/authenticated
  const paired = await approveUntilPaired(30000)
  unpairStarted = false
  console.log(`afterApprove=${JSON.stringify([paired])}`)
} catch (error) {
  if (unpairStarted) {
    try {
      await restorePairing()
    } catch (restoreError) {
      console.error(
        `恢复配对失败，请手动在 UI 批准 ${DEVICE_ID}：${restoreError?.message ?? restoreError}`
      )
    }
  }
  throw error
}

ws.close()
console.log('UI pairing click flow OK')
