// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { app, BaseWindow, dialog, Menu } from 'electron'
import { candidate } from './embedded.mjs'
import { loadProfile, settings } from './policy.mjs'
import { connectWorker, personalSession } from './service.mjs'

// One dedicated OS account and display per owner. The isolated login window
// has no preload, IPC endpoint or API that remotely accepts keystrokes.
function signInWindow(profile) {
  const config = settings(process.env, profile)
  const window = new BaseWindow({ width: 1200, height: 820, title: 'Wegent' })
  let link
  let pending
  let verifying
  let asking = false
  const title = text => window.setTitle('Wegent · ' + text)
  const session = personalSession(() => {
    if (!pending && !verifying) title('登录已失效 · 请在「连接 → 登录或更换会话」重新登录')
  })
  function revoke() {
    void link?.close()
    link = undefined
  }
  async function register(signal) {
    const connection = await connectWorker({ socketPath: config.socketPath, profile, session })
    if (signal.aborted) {
      await connection.close()
      signal.throwIfAborted()
    }
    link = connection
    connection.closed.then(() => {
      if (link !== connection) return
      link = undefined
      title('服务连接已断开 · 请选择「连接 → 更新个人密钥」或重新登录')
    })
  }
  async function displayKey() {
    if (asking || verifying || pending || !link?.key) return
    asking = true
    try {
      await dialog.showMessageBox(window, {
        type: 'info',
        title: 'Wegent',
        message: '仅填入自己的助理连接器凭据窗口。请勿发送到聊天或提供给他人。',
        detail: link.key,
        buttons: ['关闭'],
      })
    } catch {
      if (!window.isDestroyed()) title('无法显示密钥，请检查本机显示环境')
    } finally {
      asking = false
    }
  }
  async function rotate() {
    if (asking || pending || verifying) return
    if (!session.selected()) return title('请先登录并确认账号')
    asking = true
    try {
      const answer = await dialog.showMessageBox(window, {
        type: 'question',
        title: 'Wegent',
        message: '更新个人只读密钥？',
        detail: '旧密钥将失效。请在使用此密钥的助理中更换凭据。',
        buttons: ['取消', '更新密钥'],
        defaultId: 0,
        cancelId: 0,
      })
      if (answer.response !== 1 || !session.selected()) return
      verifying = new AbortController()
      revoke()
      await register(verifying.signal)
      title('已更新 · 请在「连接 → 查看个人密钥」查看新密钥')
    } catch {
      if (!window.isDestroyed()) title('更新失败，请检查本机浏览器服务')
    } finally {
      asking = false
      verifying = undefined
    }
  }
  const resize = () => {
    const [width, height] = window.getContentSize()
    pending?.view.setBounds({ x: 0, y: 0, width, height })
  }
  function discard() {
    if (!pending) return
    window.contentView.removeChildView(pending.view)
    pending.close()
    pending = undefined
  }
  function begin() {
    if (verifying || asking) return
    discard()
    const next = candidate(config, profile)
    pending = next
    window.contentView.addChildView(next.view)
    resize()
    title('请本人登录，进入' + profile.name + '后点「连接 → 确认账号」')
    next.view.webContents.on('did-navigate', (_, url) => {
      if (pending === next) title(new URL(url).origin + ' · 登录后点「连接 → 确认账号」')
    })
    next.start().catch(() => {
      if (pending === next) title('页面未打开，请核实网络和允许的登录域名')
    })
  }
  async function confirm() {
    if (!pending || verifying || asking) return
    const next = pending
    asking = true
    try {
      const answer = await dialog.showMessageBox(window, {
        type: 'question',
        title: 'Wegent',
        message: '允许用这个账号查询「' + profile.name + '」？',
        detail: config.owner + ' · ' + config.entry.origin,
        buttons: ['取消', '确认只读访问'],
        defaultId: 0,
        cancelId: 0,
      })
      if (answer.response !== 1 || pending !== next) return
    } catch {
      return
    } finally {
      asking = false
    }
    window.contentView.removeChildView(next.view)
    pending = undefined
    const controller = new AbortController()
    verifying = controller
    try {
      await next.confirm()
      title('正在核对登录账号和' + profile.name)
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      await next.query(profile.verification, signal)
      signal.throwIfAborted()
      if (!link?.key) await register(signal)
      signal.throwIfAborted()
      session.replace(next)
      title('已连接 · 请在「连接 → 查看个人密钥」查看密钥，保留此窗口')
    } catch {
      next.close()
      if (!controller.signal.aborted) title('无法确认账号或列表，请重新登录')
    } finally {
      verifying = undefined
    }
  }
  function disconnect() {
    verifying?.abort()
    discard()
    revoke()
    session.replace()
    title('已断开')
  }
  const menu = Menu.buildFromTemplate([
    {
      label: '连接',
      submenu: [
        { label: '登录或更换会话', click: begin },
        { label: '确认账号', click: confirm },
        { label: '查看个人密钥', click: displayKey },
        { label: '更新个人密钥', click: rotate },
        {
          label: '取消本次登录',
          click() {
            verifying?.abort()
            discard()
            title('已取消本次登录')
          },
        },
        { label: '断开连接', click: disconnect },
        { role: 'quit' },
      ],
    },
  ])
  if (process.platform === 'darwin') Menu.setApplicationMenu(menu)
  else window.setMenu(menu)
  window.on('resize', resize)
  window.on('close', disconnect)
  begin()
}

async function start() {
  app.enableSandbox()
  if (!app.requestSingleInstanceLock()) return app.quit()
  await app.whenReady()
  app.once('window-all-closed', () => app.quit())
  signInWindow(await loadProfile(process.env))
}

start().catch(() => {
  console.error('Private browser failed to start. Check the private display and session settings.')
  app.exit(1)
})
