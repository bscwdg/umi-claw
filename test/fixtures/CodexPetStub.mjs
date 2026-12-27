// 验收用 Codex 宠物包播放器桩：真生命周期/props/emits，不加载图集。
import { defineComponent, h, onBeforeUnmount, onMounted } from 'vue'

export default defineComponent({
  name: 'CodexPetStub',
  props: {
    pack: { type: Object, required: true },
    active: { type: Boolean, default: true }
  },
  emits: ['bubble', 'failed', 'ready'],
  setup(props, { emit, expose }) {
    expose({ interact: () => true, play: () => true, setMode: () => true })
    onMounted(() => {
      globalThis.__codexPetStubMounts = (globalThis.__codexPetStubMounts || 0) + 1
      if (globalThis.__codexPetStubMode === 'fail') emit('failed')
      else emit('ready')
    })
    onBeforeUnmount(() => {
      globalThis.__codexPetStubUnmounts = (globalThis.__codexPetStubUnmounts || 0) + 1
    })
    return () =>
      h('div', {
        class: 'codex-pet-stub',
        'data-active': String(props.active),
        'data-pack-id': String(props.pack?.id || '')
      })
  }
})
