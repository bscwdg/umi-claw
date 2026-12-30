# 大肥鱼设备协议（DEVICE-PROTOCOL v1）

> 状态：P0/P1/P3 配对契约｜版本：1（2026-12-30）
> 适用：ESP32-S3 设备 ↔ Umi Claw 宿主设备桥；Wi-Fi WebSocket、USB CDC、未来云中继共用同一套业务消息。
> 相关计划：`D:\esp\projects\feiyu_device_bridge_plan.md`。

## 1. 归属与边界

- 设备是大肥鱼的配套硬件；宿主设备桥独立实现，大肥鱼设置页只消费宿主窄接口。
- 音频：16kHz、16bit、单声道、little-endian PCM（`pcm_s16le`）。目标 20–40ms 一块（640–1280 字节），单块 ≤4KB。
- 一回合音频总长 ≤60 秒（≤1,920,000 字节）。
- 控制面：JSON 文本消息；音频面：二进制 PCM。音频不做 base64。
- 业务消息与传输解耦：
  - WebSocket：JSON 用文本帧，PCM 用二进制帧；
  - USB CDC：`4 字节大端载荷长度（不含头） + 1 字节类型（0=JSON，1=PCM） + 载荷`；
  - 云中继：转发同样的 WebSocket 帧。
- 单帧上限 64KB；JSON 控制消息正文 ≤16KB；任何非法/超限控制消息由主机回 `PROTOCOL_ERROR` 后关闭连接（超过 WebSocket maxPayload 的极端大帧由 WS 层直接关闭）。

## 2. 连接与握手

1. 设备建立连接后先发：

   ```json
   { "type": "hello", "protocol": 1, "deviceId": "feiyu-001", "name": "大肥鱼桌面机", "firmware": "0.1.0", "capabilities": ["mic", "speaker", "screen"] }
   ```

   - `deviceId`：1–64 字符，`[A-Za-z0-9._:-]`；设备生成并持久化。
   - 已配对设备（NVS 有 token）：`hello` 后立即发 `auth`。
   - 未配对设备：等待主机 `pair_required` / `pair_approved`；设备收到 `pair_approved` 后保存 token 到 NVS 并发 `auth`。

2. 主机按设备登记状态处理：

   - 未登记（没有 paired 记录）：回 `pair_required { deviceId }`；当 `hello` 带 `pairNonce`（能力 `pair_code_v1`）时，还回 `challenge`、供宿主 UI 显示的 `code`（6 位）与 `codeTtlSec`，设备进入待配对状态并自行派生/上屏同一 6 位码（不发送音频）；待配对信息出现在大肥鱼设置页「硬件设备 → 待配对设备」。即使宿主设置了开发 token，未登记设备也会先进入该流程；模拟器/设备用开发 token 发 `auth` 成功后会自动清掉 pending，不写 paired 记录。
   - 已登记：等待设备 `auth`；校验通过回 `ready`，否则回 `error { code: "AUTH_FAILED" }` 并关闭连接。
   - 用户在大肥鱼设置页核对设备屏与宿主卡片的 6 位码一致并确认后，主机**只向完成码协商的同一条（canonical）连接**下发 `pair_approved { deviceId, token, challenge }`（原样回带 challenge；明文 token 只在内存保留到 auth/过期/解除）。设备校验 challenge 与本会话一致后保存 NVS 并发 `auth`，**auth 成功才把 token 哈希写入 `<dataDir>/character/device-bridge.json`**；解除配对会吊销哈希并断开该设备现有连接。
   - **WP-B 起不再因「同 deviceId 的新 hello」向新连接重发旧 `pair_approved.token`**：批准只定向发给绑定的原 session；原 session 离线后新连接的 `hello` 会得到**新的 challenge/code** 重新协商，旧 token 立即失效。同一 deviceId 的并发后到连接可收到它自己的独立 challenge/code，但不替换 canonical 绑定、也收不到批准 token。

3. `auth`：

   ```json
   { "type": "auth", "deviceId": "feiyu-001", "token": "<base64url token>" }
   ```

   - token 32 字节，base64url 编码；主机只存 SHA-256 哈希并用恒定时间比较；token 不进日志。
   - 主机校验通过回 `ready`：

   ```json
   { "type": "ready", "protocol": 1, "deviceId": "feiyu-001", "hostVersion": "5.2.3" }
   ```

4. 心跳：设备可发 JSON `ping { ts? }`，主机回 JSON `pong { ts? }`。主机侧连接保活使用 WebSocket 控制帧 ping/pong：每 15s 发一次 ping，无任何帧/pong 超过 45s 后在下一个检查点断开（约 45–60s；P1 的 `device-sim.mjs` 由 ws 自动回 pong；ESP32 固件需确保协议栈自动响应控制帧 ping）。

5. P1 开发联调（仅 `!app.isPackaged`）：

   - 监听 `127.0.0.1:17321`（`UMI_DEVICE_BRIDGE_PORT` 可改；P2 Wi-Fi 联调需显式设 `UMI_DEVICE_BRIDGE_HOST=0.0.0.0` 或局域网地址，明文 ws 风险已确认）；
   - `UMI_DEVICE_BRIDGE=1` 开启设备桥；
   - `UMI_DEVICE_BRIDGE_DEV_TOKEN` 可预置开发 token；未设置时真实设备走 `hello → pair_required → 用户批准 → pair_approved → auth`；已配对设备记录持久化在 `<dataDir>/character/device-bridge.json`（只存哈希）。
   - 模拟器可用开发 token；真实配对在设置页「硬件设备」批准/解除，待配对 5 分钟过期、最多 8 台。

## 3. 录音与对话回合

设备按键按下 → 发 `audio_start` → 连续二进制 PCM → 松开按键发 `audio_end`。主机返回 STT 文本、聊天回复和 TTS PCM。

```json
{ "type": "audio_start", "turnId": "t-1", "format": "pcm_s16le", "sampleRate": 16000, "channels": 1 }
```

- `turnId` 由设备生成，1–64 字符，同一连接内唯一；用于 `stt_result`/`reply_text`/`tts_*`/`error`/`aborted` 关联。
- `audio_start` 后按顺序发送二进制 PCM；`audio_end`：

```json
{ "type": "audio_end", "turnId": "t-1" }
```

- 主机校验：已鉴权、格式 16k/16bit/mono/小端、总量 ≤60s；不满足时回 `error` 并丢弃本回合。
- PCM 帧必须是 16bit 样本对齐（单块与回合累计字节数均为偶数）；否则回 `AUDIO_FORMAT_UNSUPPORTED`。
- 同一连接同一时间只允许一个回合；忙时回 `error { code: "BUSY" }`。
- 半双工：设备收到 `tts_start` 后应停止/暂停麦克风采集；`tts_end` 后恢复 `idle`。

主机结果消息：

```json
{ "type": "stt_result", "turnId": "t-1", "text": "今天帮我看看天气" }
{ "type": "reply_text", "turnId": "t-1", "text": "好呀，我先看看外面。", "emotion": "开心", "blocked": false }
{ "type": "tts_start", "turnId": "t-1", "format": "pcm_s16le", "sampleRate": 16000, "channels": 1 }
```

- `tts_start` 后是二进制 PCM 块（≤4KB/块，顺序发送），结束发：

```json
{ "type": "tts_end", "turnId": "t-1" }
```

- P1 TTS 显式走云端 PCM 16k；若 TTS 不可用或 WAV 格式不符，仍先发 `reply_text`，再发
  `error { turnId, code: "TTS_NOT_READY" | "TTS_FORMAT_UNSUPPORTED" }`，设备保持静音回到 `idle`。
- 大肥鱼语音总开关关闭（`voice.enabled=false`）属于用户主动关朗读：主机只发 `reply_text` + `state idle`，不发 TTS 错误；TTS 未配置/读取失败/合成失败/格式不符才发 `TTS_*` 错误。
- 设备 TTS 只朗读说出口的内容：主机在合成前剔除圆括号动作描写（`（…）` / `(…)`，未闭合括号按动作处理到末尾）；`reply_text` 仍保留未剔除括号的截断文本。若剔除后只剩标点/空白/emoji（没有可朗读字符），不合成语音，按“不朗读”分支只发 `reply_text` + `state idle`，不发 `tts_start`/`tts_end`/错误（此判断先于 TTS 就绪/配置检查）。
- 安全拦截的回复：`reply_text.blocked=true`；文本照常下发，TTS 就绪时正常朗读。
- 回复文本按 12KB JSON 字节预算逐码点截断（约 4000 中文字 / 12000 ASCII；控制字符按 JSON 转义后长度计），截断后用于 `reply_text`；TTS 使用同一截断文本，再剔除括号动作，避免控制帧超限出现“文本丢了但语音还在”。

状态：

```json
{ "type": "state", "state": "idle" }
```

`state` ∈ `idle | listening | thinking | speaking | error`。主机在关键阶段发送；设备也可以本地推断。

取消：

```json
{ "type": "cancel", "turnId": "t-1", "reason": "user" }
```

主机收到 `cancel` 时中止当前回合并发送：

```json
{ "type": "aborted", "turnId": "t-1" }
{ "type": "state", "state": "idle" }
```

- STT 没有取消信号：丢弃结果，不承诺中止上游。
- 聊天在 `send` 返回 runId 后再检查一次取消；TTS 生成传 `jobId` 并取消。
- 设备断线时只在内部中止（连接已断，无法发送 `aborted`）；`chat.clear()` 只能取消正在进行的聊天阶段（聊天流返回 aborted 后主机补 `aborted`/`idle`），不保证中止已经完成的 STT 或正在合成的 TTS。
- 重连后不恢复进行中的回合；设备重新 `hello`/`auth` 回到 `idle`。

## 4. 错误消息

```json
{ "type": "error", "turnId": "t-1", "code": "STT_NO_SPEECH", "message": "没有识别到语音内容", "retryable": true }
```

- `turnId` 可省略（连接级错误）。
- `code` 是稳定机器码，设备不得解析 `message` 文案；`message` 只用于展示/日志，不含供应商原文或密钥。
- `RATE_LIMITED` 可带正整数 `retryAfterSec`（1–3600），设备应按该秒数放慢重连/重试；缺省时按 30–60s 退避。
- 稳定错误码：
  - 连接/协议：`PROTOCOL_ERROR`、`AUTH_FAILED`、`PAIR_PENDING`、`PAIR_CODE_MISMATCH`、`BUSY`、`RATE_LIMITED`
  - 音频：`AUDIO_TOO_LONG`、`AUDIO_TOO_LARGE`、`AUDIO_FORMAT_UNSUPPORTED`
  - 语音：`STT_DISABLED`、`STT_NOT_READY`、`STT_FAILED`、`STT_NO_SPEECH`
  - 聊天：`CHAT_DISABLED`、`CHAT_NOT_READY`、`CHAT_FAILED`
  - 合成：`TTS_NOT_READY`、`TTS_FORMAT_UNSUPPORTED`、`TTS_FAILED`
  - 兜底：`INTERNAL_ERROR`

## 5. 设备视角状态机

```text
connecting → hello → (pair_required → 等待批准 → pair_approved → auth) 或 auth   （真实配对流程；开发 token 作为联调后备）
auth → ready/idle
idle → audio_start/listening → audio_end/thinking → stt_result/reply_text → tts_start/speaking → tts_end/idle
任意回合 → cancel/error/断线 → idle 或 error
```

设备不发送 `audio_chunk` 控制消息：`audio_start` 与 `audio_end` 之间所有二进制帧都是 PCM。

`reply_text` 之后若语音被关闭，或剔除括号动作后没有可朗读内容，则直接回到 `idle`，不发 `tts_start`/`tts_end`/错误。

## 6. 安全与威胁模型

- 默认只监听 `127.0.0.1`；P2 Wi-Fi 联调可显式 `UMI_DEVICE_BRIDGE_HOST=0.0.0.0` 开放局域网（仅开发态 `!app.isPackaged`，明文 ws 风险已确认）；大肥鱼设置页已支持真实设备配对批准/解除。
- P2/P3 局域网使用**明文 `ws://`（已确认）**：依赖家庭 WPA2；威胁模型为同网段可监听/伪装、token 可能暴露；主机仅由用户显式开启局域网监听；WSS/TLS 留到云中继或后续 hardening。
- 配对：主机端用户核对 6 位短码一致并确认后，才把 token **定向**下发给完成码协商的 canonical 连接；批准后设备 `auth` 成功才转为 paired；待批准/批准态 5 分钟过期、最多 8 个；解除配对会吊销哈希并断开现有连接；token 只存哈希，配对记录在「删除全部数据」时清理，角色备份不含 token 哈希。
- 短码协商（WP-B）：`code = truncateDecimal(HMAC_SHA256(key = ASCII(pairNonce_b64) || ASCII(challenge_b64), "feiyu-pair-code-v1"), 6)`；码绑定一次性 `pairNonce`/`challenge` 与唯一 `sessionId`，宿主卡片显示 canonical 会话的码，设备屏显示本连接自算的码，同 `deviceId` 的第二条网络连接因 nonce/challenge 不同而显示不同码，无法在用户肉眼比对下冒领批准 token。`pair_approved.challenge` 绑定协商会话；批准后未 auth 窗口内的并发 `hello` 不得删除/接管原 approval（P10 回归）。**残余风险**：不防「用户在恶意设备/错误码上误确认」的社会工程，也不替代 ECDH 长期身份；原 canonical 连接离线后，新连接可重新协商，需用户对新码再次确认。
- 限流（WP-B 已接线）：连接级同 IP 新连接默认 ≥30/60s 在传输层拒绝；hello 同 `IP|deviceId` ≥10/60s 回 `RATE_LIMITED`；auth 同 key 连续 5 次失败进入 60s 冷却并按跨周期指数退避（封顶 5min），冷却期直接 `RATE_LIMITED { retryAfterSec }`、成功清零。连接关闭会清理该连接创建的未批准 pending，避免单连接用多个 deviceId 占满 8 槽（LAN 可用性加固）。
- 输入：`deviceId`/`turnId` 长度与字符集校验；JSON 大小/帧大小/音频总长校验；未鉴权不处理音频；日志不含 token/音频内容/供应商原文。默认仅本机回环；P2 显式 host 开放局域网属开发联调例外（明文 ws，依赖家庭 WPA2）。
- 云中继（P5）：设备与 PC 分别出站 WSS 到中继，TLS；中继不替代 Umi Claw 本体，PC 关机方案另立项目。

## 7. 示例时序（P1 正常流程）

```text
device → hello
device → auth { deviceId:"feiyu-001", token:"<token>" }
host   → ready
device → audio_start { turnId:"t-1", format:"pcm_s16le", sampleRate:16000, channels:1 }
device → [binary pcm ...]
device → audio_end { turnId:"t-1" }
host   → state { state:"thinking" }
host   → stt_result { turnId:"t-1", text:"今天天气怎么样" }
host   → reply_text { turnId:"t-1", text:"我看看窗外……", emotion:"开心", blocked:false }
host   → tts_start { turnId:"t-1", format:"pcm_s16le", sampleRate:16000, channels:1 }
host   → [binary pcm ...]
host   → tts_end { turnId:"t-1" }
host   → state { state:"idle" }
```

## 8. 版本与演进

- `protocol` 在 `hello`/`ready` 中必填；不兼容变更升主版本。
- P1 只支持整段 STT + 整段 TTS 分包下发；增量转写/流式合成、设备端 VAD、云中继协议留后续版本。
- USB CDC（P4）复用本文消息层，新增串口映射与端口枚举；云中继（P5）复用本文 WS 帧。
