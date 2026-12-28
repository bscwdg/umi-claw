// 验收用 PetCanvas 桩：真生命周期、真 props/emits、最小标记节点。
// 只用于验证桌宠窗口的“保留挂载 + active 暂停 + 加载失败兜底”契约，不加载真实图集。
import { defineComponent, h, onBeforeUnmount, onMounted } from 'vue'

export default defineComponent({
  name: 'PetCanvasStub',
  props: {
    active: { type: Boolean, default: true }
  },
  emits: ['bubble', 'failed', 'ready'],
  setup(props, { emit, expose }) {
    expose({
      interact: (kind) => {
        const list = (globalThis.__petCanvasStubInteracts ??= [])
        list.push(kind)
        return true
      },
      play: () => true,
      setMode: () => true
    })
    onMounted(() => {
      globalThis.__petCanvasStubMounts = (globalThis.__petCanvasStubMounts || 0) + 1
      if (globalThis.__petCanvasStubMode === 'fail') emit('failed')
      else emit('ready')
    })
    onBeforeUnmount(() => {
      globalThis.__petCanvasStubUnmounts = (globalThis.__petCanvasStubUnmounts || 0) + 1
    })
    return () =>
      h('div', {
        class: 'pet-canvas-stub',
        'data-active': String(props.active)
      })
  }
})
