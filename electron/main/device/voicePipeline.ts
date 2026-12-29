// electron/main/device/voicePipeline.ts —— 大肥鱼语音回合 → 设备桥流水线适配（纯 Node）
//
// 不 import ws/electron，验收可零依赖 bundle；方向：
//   STT：voiceTurn.transcribe（base64 16k PCM）→ 稳定错误码
//   聊天：voiceTurn.chat({ source:'device', session:'main' }) → done Promise/cancel
//   TTS：VoiceManager.speak(cloud/16k/WAV) → extractWavPcm(复用 qqVoice) → 裸 PCM
// 设备 TTS 固定云端 16k：外部/本地路由可能 24k 或只支持 mp3，P1 不承诺。

import { randomUUID } from 'node:crypto'
import type { CharacterVoiceTurn } from '../character/wiring'
import { extractWavPcm } from '../character/qqVoice'
import type { VoiceManager } from '../fish/voice'
import { DEVICE_SAMPLE_RATE } from './protocol'
import { DeviceBridgeError, deviceErrorMessage, toDeviceBridgeError } from './errors'
import type { DeviceVoicePipeline } from './session'

export interface DeviceVoicePipelineOptions {
  voiceTurn: CharacterVoiceTurn
  voiceManager: Pick<VoiceManager, 'speak' | 'readAudio' | 'cancel'> | null
  logger?: (message: string) => void
}

export function createDeviceVoicePipeline(
  options: DeviceVoicePipelineOptions
): DeviceVoicePipeline {
  return {
    transcribe: async (pcm) => {
      if (pcm.byteLength === 0) {
        throw new DeviceBridgeError('STT_NO_SPEECH', deviceErrorMessage('STT_NO_SPEECH'), true)
      }
      try {
        const result = await options.voiceTurn.transcribe({
          pcmBase64: Buffer.from(pcm).toString('base64')
        })
        const text = String(result?.text ?? '').trim()
        if (!text) {
          throw new DeviceBridgeError('STT_NO_SPEECH', deviceErrorMessage('STT_NO_SPEECH'), true)
        }
        return { text }
      } catch (error) {
        if (error instanceof DeviceBridgeError) throw error
        throw toDeviceBridgeError(error, 'stt')
      }
    },
    chat: (text) => {
      try {
        const handle = options.voiceTurn.chat({ text, session: 'main', source: 'device' })
        return {
          done: handle.done.then(
            (reply) => ({
              text: reply.text,
              ...(reply.emotion !== undefined ? { emotion: reply.emotion } : {}),
              ...(reply.blocked !== undefined ? { blocked: reply.blocked } : {}),
              aborted: reply.aborted
            }),
            (error) => {
              throw toDeviceBridgeError(error, 'chat')
            }
          ),
          cancel: handle.cancel
        }
      } catch (error) {
        return {
          done: Promise.reject(toDeviceBridgeError(error, 'chat')),
          cancel: () => undefined
        }
      }
    },
    synthesize: async (text, synthOptions) => {
      const signal = synthOptions?.signal
      if (!options.voiceManager) {
        throw new DeviceBridgeError('TTS_NOT_READY', deviceErrorMessage('TTS_NOT_READY'))
      }
      let enabled = false
      try {
        enabled = await options.voiceTurn.ttsEnabled()
      } catch {
        throw new DeviceBridgeError(
          'TTS_NOT_READY',
          deviceErrorMessage('TTS_NOT_READY')
        )
      }
      if (!enabled) return null
      if (signal?.aborted) return null
      const voiceManager = options.voiceManager
      const jobId = `device-${randomUUID()}`
      const onAbort = (): void => {
        void voiceManager.cancel(jobId)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        // 设备契约固定 16k 单声道 16bit：不走外部/本地路由（可能 24k 或只支持 mp3）
        const result = await voiceManager.speak({
          text,
          jobId,
          options: { format: 'pcm', sampleRate: DEVICE_SAMPLE_RATE, engine: 'cloud' }
        })
        if (signal?.aborted) return null
        const audio = await voiceManager.readAudio(result.audioId)
        if (signal?.aborted) return null
        let parsed: { pcm: Uint8Array; sampleRate: number }
        try {
          parsed = extractWavPcm(audio.bytes)
        } catch {
          throw new DeviceBridgeError(
            'TTS_FORMAT_UNSUPPORTED',
            deviceErrorMessage('TTS_FORMAT_UNSUPPORTED')
          )
        }
        if (parsed.sampleRate !== DEVICE_SAMPLE_RATE) {
          throw new DeviceBridgeError(
            'TTS_FORMAT_UNSUPPORTED',
            deviceErrorMessage('TTS_FORMAT_UNSUPPORTED')
          )
        }
        if (parsed.pcm.byteLength % 2 !== 0) {
          throw new DeviceBridgeError(
            'TTS_FORMAT_UNSUPPORTED',
            deviceErrorMessage('TTS_FORMAT_UNSUPPORTED')
          )
        }
        return { pcm: parsed.pcm, sampleRate: parsed.sampleRate }
      } catch (error) {
        if (error instanceof DeviceBridgeError) throw error
        if (signal?.aborted) return null
        throw toDeviceBridgeError(error, 'tts')
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    }
  }
}
