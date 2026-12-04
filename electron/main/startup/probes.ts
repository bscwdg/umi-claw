// electron/main/startup/probes.ts —— 启动期 E2E 探针（startup / install / isolation）
//
// 为什么从 index.ts 拆出：三个探针都是「设 env 才执行、执行完 app.quit」的独立副作用，
// 却把安装器/隔离管理器/权限 broker 的组装全塞在启动编排里。拆出后 index 只留一次
// runStartupProbes(deps) 调用，命中任一探针即返回；正常启动零行为变化。
// deps 显式注入（app/env/utilityProcess/路径），模块不 import electron，便于纯 Node 验证分支。

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  installPlugin as installPluginPackage,
  rollbackPlugin as rollbackInstalledPlugin,
  readInstalledUiFile,
  setPluginUiTrust
} from '../services/pluginInstaller'
import { registerPluginUiProtocol } from './pluginUiProtocol'
import { createPluginIsolationManager } from '../services/pluginIsolationManager'
import { createUtilityProcessFork, type UtilityProcessForkApi } from '../kernel'
import { buildPluginPermissionEnv } from '../services/pluginPermissions'
import { createPermissionStore } from '../services/pluginPermissions'
import { createPermissionBroker } from '../services/pluginPermissions'
import { createPermissionAudit } from '../services/pluginPermissions'
import { createPluginServiceBridge } from '../services/pluginServiceBridge'

export interface StartupProbeApp {
  isPackaged: boolean
  getVersion(): string
  getPath(name: 'userData'): string
  getAppPath(): string
  quit(): void
}

export interface ProbeWindowLike {
  loadURL(url: string): Promise<void>
  webContents: {
    executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>
    once(event: string, listener: (...args: unknown[]) => void): void
  }
  destroy(): void
}

export interface StartupProbeDeps {
  app: StartupProbeApp
  env: Record<string, string | undefined>
  /** Electron utilityProcess（install/isolation 探针用） */
  utilityProcess: UtilityProcessForkApi
  resourcesPath: string
  dirname: string
  cwd: string
  /** A UI 加载探针用；正常启动不调用 */
  createWindow?: (options: { show: boolean; webPreferences: Record<string, unknown> }) => ProbeWindowLike
  protocolHandle?: (scheme: string, handler: (request: { url: string }) => Promise<Response>) => void
}

/**
 * 依次检查三个 env 探针；命中则执行并返回 true（调用方应立即 return）。
 * 都不命中返回 false，正常启动继续。
 */
export async function runStartupProbes(deps: StartupProbeDeps): Promise<boolean> {
  const app = deps.app
  const env = deps.env
  // Phase 0 启动级 E2E：只验证真实 Electron app 能走到 whenReady 并正常退出。
  // 放在窗口/DB/网关初始化之前，避免测试把用户真实 dataDir 或网关拉起来。
  // 打包版不设这个 env 就完全无行为；它只服务 `test/startup.e2e.mjs`。
  if (env.UMI_STARTUP_PROBE === '1') {
    const probeDir = env.CLAW_DATA_DIR || app.getPath('userData')
    mkdirSync(probeDir, { recursive: true })
    writeFileSync(
      join(probeDir, 'startup-probe.json'),
      JSON.stringify({ ok: true, version: app.getVersion(), at: Date.now() })
    )
    app.quit()
    return true
  }

  // C5 真机探针：真实 .umi-plugin 安装 → staging child → deps.utilityProcess 启动 → invoke。
  if (!app.isPackaged && env.UMI_INSTALL_PROBE === '1') {
    const probeDir = env.UMI_INSTALL_PROBE_DIR || env.CLAW_DATA_DIR || app.getPath('userData')
    mkdirSync(probeDir, { recursive: true })
    const packageFile = env.UMI_INSTALL_PACKAGE
    let serviceBridge: any = null
    const manager = createPluginIsolationManager({
      fork: createUtilityProcessFork(deps.utilityProcess),
      hostVersion: app.getVersion(),
      buildEnv: (spec) =>
        buildPluginPermissionEnv({
          pluginDir: spec.packageDir,
          dataDir: spec.dataDir,
          cwd: dirname(spec.entry),
          permissions: spec.permissions ?? {},
          extraReadDirs: [dirname(spec.entry), deps.resourcesPath, app.getAppPath()]
        }),
      logger: (line) => console.error('[install-probe]', line),
      serviceCall: (id, service, method, args) => serviceBridge!.call(id, service, method, args)
    })
    try {
      if (!packageFile) throw new Error('缺少 UMI_INSTALL_PACKAGE')
      const installed = installPluginPackage({
        dataDir: probeDir,
        packageFile,
        allowSelfSigned: true,
        stagingChildSource: join(deps.dirname, 'pluginProcessChild.js'),
        hostChildEntry: join(deps.dirname, 'pluginProcessChild.js'),
        hostVersion: app.getVersion()
      })
      if (!installed.ok) throw new Error(`${installed.code}: ${installed.message}`)
      const permStore = createPermissionStore(join(probeDir, 'permissions.json'))
      permStore.grant(installed.record.id, installed.record.permissions ?? {})
      const broker = createPermissionBroker({
        store: permStore,
        audit: createPermissionAudit(join(probeDir, 'permission-audit.log')),
        rootsFor: () => ({ pluginDir: installed.record.packageDir, dataDir: installed.record.dataDir })
      })
      serviceBridge = createPluginServiceBridge({
        broker,
        resolveService: (_id, name) => (name === 'kv' ? { get: async () => 'host-value', set: async () => true } : undefined)
      })
      const startRecord = async (record) => {
        await manager.start({
          pluginId: record.id,
          name: record.name,
          version: record.version,
          entry: record.entry,
          mainPath: join(record.packageDir, 'main.js'),
          packageDir: record.packageDir,
          dataDir: record.dataDir,
          services: record.permissions?.services ?? [],
          permissions: record.permissions,
          config: {}
        })
      }
      await startRecord(installed.record)
      const envResult = await manager.invoke(installed.record.id, 'env')
      const serviceResult = await manager.invoke(installed.record.id, 'read')
      const versions = [installed.record.version]
      let uninstalled = false
      const updateFile = env.UMI_INSTALL_UPDATE_PACKAGE
      if (updateFile) {
        await manager.stopAll()
        const updated = installPluginPackage({
          dataDir: probeDir,
          packageFile: updateFile,
          allowSelfSigned: true,
          stagingChildSource: join(deps.dirname, 'pluginProcessChild.js'),
          hostChildEntry: join(deps.dirname, 'pluginProcessChild.js'),
          hostVersion: app.getVersion()
        })
        if (!updated.ok) throw new Error(`update ${updated.code}: ${updated.message}`)
        versions.push(updated.record.version)
        await startRecord(updated.record)
        await manager.invoke(updated.record.id, 'env')
        await manager.stopAll()
        const rolled = rollbackInstalledPlugin(probeDir, updated.record.id)
        if (!rolled.ok) throw new Error(`rollback ${rolled.code}: ${rolled.message}`)
        versions.push(rolled.record.version)
        await startRecord(rolled.record)
        await manager.invoke(rolled.record.id, 'env')
        await manager.stopAll()
        uninstalled = false
      }
      writeFileSync(
        join(probeDir, 'install-probe.json'),
        JSON.stringify({
          ok: true,
          id: installed.record.id,
          version: installed.record.version,
          versions,
          uninstalled,
          entry: installed.record.entry,
          state: 'running',
          env: envResult,
          serviceResult,
          at: Date.now()
        })
      )
    } catch (e) {
      writeFileSync(
        join(probeDir, 'install-probe.json'),
        JSON.stringify({ ok: false, error: (e as Error)?.message ?? String(e), at: Date.now() })
      )
    } finally {
      await manager.stopAll()
      app.quit()
    }
    return true
  }

  // Phase 1 B3 真机探针：真实 deps.utilityProcess + permission NODE_OPTIONS + 服务桥。
  // 只给 e2e 用；正常启动不设 env 就完全无行为。
  if (!app.isPackaged && env.UMI_ISOLATION_PROBE === '1') {
    const probeDir = env.CLAW_DATA_DIR || app.getPath('userData')
    mkdirSync(probeDir, { recursive: true })
    const pluginDir = env.UMI_ISOLATION_PLUGIN_DIR || deps.cwd
    const mainPath = env.UMI_ISOLATION_MAIN
    const dataDir = join(probeDir, 'plugin-data')
    const hostSecretPath = join(probeDir, 'host-secret.txt')
    writeFileSync(hostSecretPath, 'host-only', 'utf8')
    // 走真实权限 broker + service bridge（不是 stub）：E2E 要证明 B2/B3 串联
    const permStore = createPermissionStore(join(probeDir, 'permissions.json'))
    permStore.grant('probe', { services: ['kv'] })
    const broker = createPermissionBroker({
      store: permStore,
      audit: createPermissionAudit(join(probeDir, 'plugin-audit.log')),
      rootsFor: () => ({ pluginDir, dataDir })
    })
    const serviceBridge = createPluginServiceBridge({
      broker,
      resolveService: (_id, name) =>
        name === 'kv' ? { get: async () => 'host-value', set: async () => true } : undefined
    })
    const manager = createPluginIsolationManager({
      fork: createUtilityProcessFork(deps.utilityProcess),
      hostVersion: app.getVersion(),
      buildEnv: (spec) =>
        buildPluginPermissionEnv({
          pluginDir: spec.packageDir,
          dataDir: spec.dataDir,
          cwd: dirname(spec.entry),
          permissions: {},
          extraReadDirs: [
            dirname(spec.entry),
            deps.resourcesPath,
            dirname(deps.resourcesPath),
            app.getAppPath()
          ]
        }),
      logger: (line) => console.error('[isolation-probe]', line),
      serviceCall: (id, service, method, args) => serviceBridge.call(id, service, method, args)
    })
    try {
      if (!mainPath) throw new Error('缺少 UMI_ISOLATION_MAIN')
      const entry = join(deps.dirname, 'pluginProcessChild.js')
      await manager.start({
        pluginId: 'probe',
        entry,
        mainPath,
        packageDir: dirname(mainPath),
        dataDir,
        // A3a：ctx.config 仅在 services 含 config 时注入；探针 fixture 要用 secretPath 验越界读
        services: ['kv', 'config'],
        config: {
          secretPath: hostSecretPath,
          nativePath: join(
            app.getAppPath(),
            'node_modules',
            '@rollup',
            'rollup-win32-x64-msvc',
            'rollup.win32-x64-msvc.node'
          )
        }
      })
      const result = await manager.invoke('probe', 'read')
      const security: Record<string, unknown> = {}
      for (const method of ['escape', 'spawn', 'worker', 'native', 'env']) {
        try {
          security[method] = { ok: true, value: await manager.invoke('probe', method) }
        } catch (e) {
          security[method] = {
            ok: false,
            code: (e as { code?: string })?.code,
            message: (e as Error)?.message
          }
        }
      }
      writeFileSync(
        join(probeDir, 'isolation-probe.json'),
        JSON.stringify({
          ok: true,
          result,
          security,
          state: 'running',
          at: Date.now()
        })
      )
    } catch (e) {
      writeFileSync(
        join(probeDir, 'isolation-probe.json'),
        JSON.stringify({ ok: false, error: (e as Error)?.message ?? String(e), at: Date.now() })
      )
    } finally {
      await manager.stopAll()
      app.quit()
    }
    return true
  }
  // A：真实 Electron 加载探针。只测协议/CSP/动态 import/Shadow DOM，不启动完整 renderer。
  if (!app.isPackaged && env.UMI_UI_LOAD_PROBE === '1') {
    const probeDir = env.UMI_UI_LOAD_PROBE_DIR || env.CLAW_DATA_DIR || app.getPath('userData')
    mkdirSync(probeDir, { recursive: true })
    const marker = join(probeDir, 'ui-load-probe.json')
    const write = (value: unknown): void => {
      writeFileSync(marker, JSON.stringify(value, null, 2), 'utf8')
    }
    try {
      const packageFile = env.UMI_UI_LOAD_PACKAGE
      if (!packageFile) throw new Error('缺少 UMI_UI_LOAD_PACKAGE')
      if (!deps.createWindow || !deps.protocolHandle) throw new Error('UI 探针缺少 createWindow/protocolHandle')
      const installed = installPluginPackage({
        dataDir: probeDir,
        packageFile,
        allowSelfSigned: true,
        stagingChildSource: join(deps.dirname, 'pluginProcessChild.js'),
        hostChildEntry: join(deps.dirname, 'pluginProcessChild.js'),
        hostVersion: app.getVersion()
      })
      if (!installed.ok) throw new Error(`${installed.code}: ${installed.message}`)
      const trusted = setPluginUiTrust(probeDir, installed.record.id, true)
      if (!trusted.ok) throw new Error(`${trusted.code}: ${trusted.message}`)
      registerPluginUiProtocol({
        dataDir: () => probeDir,
        register: deps.protocolHandle,
        readFile: readInstalledUiFile,
        logger: (line) => console.error('[ui-load-probe]', line)
      })
      const win = deps.createWindow({
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false
        }
      })
      const html =
        '<!doctype html><meta charset="utf-8">' +
        // 与生产 index.html 同口径：不放 unsafe-inline，只放自定义 scheme；executeJavaScript
        // 由 Electron 直接执行，不依赖页面内联脚本。
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\' umi-plugin:; style-src \'self\' umi-plugin:">' +
        '<body></body>'
      await win.loadURL(`data:text/html,${encodeURIComponent(html)}`)
      const entry = installed.record.ui?.entry ?? 'ui/index.js'
      const script = `(async () => {
        const mod = await import('umi-plugin://${installed.record.id}/v/probe/${entry}');
        const host = document.createElement('div');
        document.body.appendChild(host);
        const shadow = host.attachShadow({ mode: 'open' });
        const cleanup = mod.mount(shadow, { pluginId: ${JSON.stringify(installed.record.id)} });
        const text = shadow.textContent || '';
        const hasCleanup = typeof cleanup === 'function';
        if (hasCleanup) cleanup();
        return { ok: true, text, hasCleanup, cleaned: window.__uiCleaned === true };
      })()`
      const result = (await win.webContents.executeJavaScript(script, true)) as {
        ok?: boolean
        text?: string
        hasCleanup?: boolean
        cleaned?: boolean
      }
      win.destroy()
      write({
        ok: result?.ok === true,
        text: result?.text ?? '',
        hasCleanup: result?.hasCleanup === true,
        cleaned: result?.cleaned === true,
        at: Date.now()
      })
    } catch (e) {
      write({ ok: false, error: (e as Error)?.message ?? String(e), at: Date.now() })
    } finally {
      app.quit()
    }
    return true
  }

  return false
}
