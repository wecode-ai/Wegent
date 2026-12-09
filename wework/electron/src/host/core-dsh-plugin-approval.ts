import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron'
import { readNativeDialogCopy } from './native-dialog-copy.js'
import type { CoreDshPluginInstallRequest } from '../runtime/core-dsh-plugin-manager.js'

export function coreDshPluginInstallDialog(
  request: CoreDshPluginInstallRequest,
  copy: Record<string, string>
): MessageBoxOptions {
  const text = (key: string) => {
    const value = copy[`core_dsh_plugins_${key}`]
    if (!value) throw new Error(`Native plugin approval translation missing: ${key}`)
    return value
  }
  const mode = request.action
  const title = mode === 'install' ? 'native_title' : `native_${mode}_title`
  // Escape bidi controls as well as newlines so source text cannot impersonate the warning.
  const source = JSON.stringify(request.spec).replace(
    /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
  return {
    type: 'warning',
    title: text(title),
    message: text(`${mode}_confirm_title`),
    detail: `${text('source')}: ${source}\n\n${text(`${mode}_confirm_description`)}`,
    buttons: [text('cancel'), text(`allow_${mode}`)],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
}

export async function confirmCoreDshPluginInstall(
  request: CoreDshPluginInstallRequest,
  parent: BrowserWindow | null,
  language?: string
): Promise<boolean> {
  const options = coreDshPluginInstallDialog(request, await readNativeDialogCopy(language))
  console.info('[Wework] Core plugin native dialog requested', {
    action: request.action,
    title: options.title,
    processId: process.pid,
    parentWindowId: parent?.id ?? null,
    parentDestroyed: parent?.isDestroyed() ?? null,
  })
  const result =
    parent && !parent.isDestroyed()
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options)
  // Record only the native decision, never plugin sources or authentication material.
  console.info('[Wework] Core plugin native decision', {
    action: request.action,
    response: result.response,
  })
  return result.response === 1
}
