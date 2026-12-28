import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { until } from './plugin-regression-fixture.mjs'

const NATIVE_WINDOWS = `
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class NativeWindows {
  delegate bool Visit(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  public static string Chromium() {
    var windows = new List<string>();
    EnumWindows((window, data) => {
      var name = new StringBuilder(64);
      GetClassName(window, name, name.Capacity);
      if (name.ToString() == "Chrome_WidgetWin_1")
        windows.Add(window.ToInt64() + (IsWindowVisible(window) ? ":visible" : ":hidden"));
      return true;
    }, IntPtr.Zero);
    return String.Join(",", windows);
  }
  public static long Foreground() { return GetForegroundWindow().ToInt64(); }
  public static void Reveal(long window) { ShowWindow(new IntPtr(window), 8); }
}
'@
`

async function native(expression) {
  const { stdout } = await promisify(execFile)(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `${NATIVE_WINDOWS}\n${expression}`],
    { timeout: 30_000, windowsHide: true }
  )
  return stdout.trim()
}

async function windowsWithState(state) {
  const windows = (await native('[NativeWindows]::Chromium()')).split(',')
  return windows.filter(entry => entry.endsWith(`:${state}`)).map(entry => entry.split(':')[0])
}

/**
 * Another program can show a window that Wework hid without telling Chromium.
 * Its page then stays hidden and ignores mouse and wheel input.
 */
export async function verifyNativeWindowReveal({ main, observer }) {
  if (process.platform !== 'win32') return
  const mainVisible = async () =>
    JSON.parse(await observer.command('getWindowFocusSnapshot', 'body')).mainVisible
  const pageVisibility = () => main.command('getDocumentVisibility', 'body')

  try {
    for (let cycle = 1; cycle <= 2; cycle += 1) {
      const visibleBefore = new Set(await windowsWithState('visible'))
      await main.command('closeMainWindowToTray', 'body')
      await until(mainVisible, visible => !visible, 'The main window did not hide')
      await until(pageVisibility, value => value === 'hidden', 'The hidden page stayed visible')
      const hidden = (await windowsWithState('hidden')).filter(window => visibleBefore.has(window))
      assert.equal(hidden.length, 1, 'Exactly the main window must have been hidden')

      const foreground = await native(
        `[NativeWindows]::Foreground(); [NativeWindows]::Reveal(${hidden[0]})`
      )
      await until(mainVisible, Boolean, 'The native reveal did not show the main window')
      await until(
        pageVisibility,
        value => value === 'visible',
        `The page stayed hidden after native reveal ${cycle}`
      )
      assert.equal(
        await native('[NativeWindows]::Foreground()'),
        foreground,
        'Recovering the page must not take the foreground'
      )
    }
  } catch (error) {
    // Leave a usable main window so cleanup cannot replace this error.
    await main.command('restoreMainWindow', 'body').catch(() => {})
    throw error
  }
}
