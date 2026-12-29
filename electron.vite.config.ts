import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

// A2：插件 SDK 统一用 `@umi/plugin-sdk/<subpath>` 引用（构建期静态打包进产物）。
// 官方插件随宿主一起 build；第三方包由 `umi-plugin pack` 打出自包含 main.js，
// 因此这里只做构建期 alias，不需要运行期模块注入（契约由 manifest.apiVersion 管）。
const sdkAlias = {
  '@umi/plugin-sdk': resolve(__dirname, 'plugin-sdk/src')
}

export default defineConfig({
  main: {
    resolve: {
      alias: sdkAlias
    },
    build: {
      outDir: 'dist-electron/main',
      rollupOptions: {
        // ws 的 bufferutil/utf-8-validate 是可选 peer 依赖，打进主进程包会被
        // Vite 变成「未安装就抛错」的桩；external 后由 Node 从 node_modules 加载，
        // electron-builder 会自动带上生产依赖（node_modules/ws）。
        external: ['ws']
      },
      lib: {
        entry: {
          index: resolve(__dirname, 'electron/main/index.ts'),
          // B1：第三方插件子进程入口单独产出一个 CJS 文件（utilityProcess.fork 用）
          pluginProcessChild: resolve(__dirname, 'electron/main/kernel/pluginProcessChild.ts')
        },
        formats: ['cjs'],
        fileName: (_format, entryName) => `${entryName}.js`
      }
    }
  },

  preload: {
    build: {
      outDir: 'dist-electron/preload',
      // 双入口：主窗全量 preload + 桌宠窗口最小 preload（§13.1-2）
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'electron/preload/index.ts'),
          pet: resolve(__dirname, 'electron/preload/pet.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].js'
        }
      }
    }
  },

  renderer: {
    base: './',

    // 🟢 核心修复：把渲染进程的前端产物也强行统一到 dist-electron 目录下
    build: {
      outDir: 'dist-electron/renderer'
    },
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src'),
        ...sdkAlias
      }
    },
    plugins: [vue()]
  }
})
