// plugins/shared/DismissibleAlert.ts —— 插件 UI 可关闭的行内错误/提示条
//
// 为什么是 .ts 渲染组件而不是 .vue：插件不得直接 import 宿主渲染端组件（plugin-api
// ratchet 只准降），而验收的 esbuild 单页管线只对宿主 @/views/components/*.vue 做桩
// 替换，不加载任意相对 .vue；.ts 组件可在构建、验收和其它插件页面复用。

import { defineComponent, h, type PropType } from 'vue'

type DismissibleAlertType = 'danger' | 'warning' | 'info' | 'success'

export default defineComponent({
  name: 'DismissibleAlert',
  props: {
    type: { type: String as PropType<DismissibleAlertType>, default: 'danger' },
    dismissible: { type: Boolean, default: true }
  },
  emits: ['dismiss'],
  setup(props, { slots, emit }) {
    return () => {
      const role = props.type === 'danger' || props.type === 'warning' ? 'alert' : 'status'
      return h(
        'div',
        { class: ['alert', 'alert-dismissible', `alert-${props.type}`], role },
        [
          slots.default?.(),
          props.dismissible
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn-icon btn-sm btn-ghost alert-close',
                  title: '关闭',
                  'aria-label': '关闭',
                  onClick: () => emit('dismiss')
                },
                '✕'
              )
            : null
        ]
      )
    }
  }
})
