param(
    [int]$AppProcessId,
    [Parameter(Mandatory)][string]$AssemblyPath,
    [ValidateSet('compile', 'list', 'save', 'cancel', 'context-menu', 'move-pointer', 'click-pointer')][string]$Action,
    [int]$TimeoutMs = 10000,
    [int]$X,
    [int]$Y
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$clock = [System.Diagnostics.Stopwatch]::StartNew()
function Write-DialogStage([string]$Stage) {
    if ($Action -eq 'list') { [Console]::Error.WriteLine("dialog-stage:${Stage}@$($clock.ElapsedMilliseconds)ms") }
}

if ($Action -eq 'compile') {
    Add-Type -OutputAssembly $AssemblyPath -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class DownloadDialogInput {
  delegate bool Visit(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr data);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr child);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr dialog, int id);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [StructLayout(LayoutKind.Sequential)] struct GuiThreadInfo {
    public int Size, Flags;
    public IntPtr Active, Focus, Capture, MenuOwner, MoveSize, Caret;
    public Rect CaretRect;
  }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(
    IntPtr window, uint message, UIntPtr size, StringBuilder text, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public static List<IntPtr> VisibleDialogs(int pid) {
    var dialogs = new List<IntPtr>();
    var name = new StringBuilder(256);
    if (!EnumWindows((window, data) => {
      int owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner != pid || !IsWindowVisible(window)) return true;
      if (GetClassName(window, name, name.Capacity) == 0) return !IsWindowVisible(window);
      if (name.ToString() == "#32770") dialogs.Add(window);
      return true;
    }, IntPtr.Zero)) throw new InvalidOperationException("Could not enumerate native windows");
    return dialogs;
  }
  public static void MovePointer(int pid, int x, int y) {
    var window = GetForegroundWindow();
    int owner;
    GetWindowThreadProcessId(window, out owner);
    if (owner != pid) throw new InvalidOperationException("The isolated app is not in the foreground");
    var scale = GetDpiForWindow(window) / 96.0;
    var point = new Point { X = (int)Math.Round(x * scale), Y = (int)Math.Round(y * scale) };
    if (!ClientToScreen(window, ref point) || !SetCursorPos(point.X, point.Y))
      throw new InvalidOperationException("Could not move the pointer into the isolated app");
  }
  public static void RightClick(int pid, int x, int y) {
    MovePointer(pid, x, y);
    mouse_event(0x0008, 0, 0, 0, UIntPtr.Zero);
    mouse_event(0x0010, 0, 0, 0, UIntPtr.Zero);
  }
  public static void LeftClick(int pid, int x, int y) {
    MovePointer(pid, x, y);
    ClickLeftButton();
  }
  public static string DescribeButtons(IntPtr dialog) {
    var buttons = new List<string>();
    var name = new StringBuilder(256);
    EnumChildWindows(dialog, (child, data) => {
      if (GetClassName(child, name, name.Capacity) > 0 && name.ToString() == "Button")
        buttons.Add(GetDlgCtrlID(child) + ":visible=" + IsWindowVisible(child) + ",enabled=" + IsWindowEnabled(child));
      return buttons.Count < 12;
    }, IntPtr.Zero);
    return String.Join("; ", buttons);
  }
  // The shell focuses its filename edit when Save As opens. UI Automation IDs
  // are provider-specific. Check the real keyboard target and its expected text.
  public static string CheckFileName(IntPtr dialog, int pid, string expected, bool suggested) {
    if (String.IsNullOrEmpty(expected)) throw new ArgumentException("Missing expected filename");
    if (GetForegroundWindow() != dialog) return "not foreground";
    int owner;
    var thread = GetWindowThreadProcessId(dialog, out owner);
    if (thread == 0 || owner != pid) return "different dialog owner";
    var info = new GuiThreadInfo { Size = Marshal.SizeOf(typeof(GuiThreadInfo)) };
    if (!GetGUIThreadInfo(thread, ref info) || info.Active != dialog || info.Focus == IntPtr.Zero)
      return "no focused control";
    var edit = info.Focus;
    GetWindowThreadProcessId(edit, out owner);
    if (owner != pid || GetAncestor(edit, 2) != dialog) return "different focus owner";
    var name = new StringBuilder(256);
    GetClassName(edit, name, name.Capacity);
    if (name.ToString() != "Edit") return "focused class " + name;
    if (!IsWindowVisible(edit) || !IsWindowEnabled(edit)) return "inactive edit";
    var value = new StringBuilder(Math.Max(1024, expected.Length + 2));
    UIntPtr count;
    const uint WM_GETTEXT = 0x000D, SMTO_ABORTIFHUNG = 2;
    if (SendMessageTimeout(edit, WM_GETTEXT, (UIntPtr)(uint)value.Capacity, value,
        SMTO_ABORTIFHUNG, 250, out count) == IntPtr.Zero) return "edit not responding";
    var text = value.ToString();
    if (!String.Equals(text, expected, StringComparison.OrdinalIgnoreCase) &&
        !(suggested && String.Equals(text, System.IO.Path.GetFileNameWithoutExtension(expected),
          StringComparison.OrdinalIgnoreCase))) return "unexpected edit value (length=" + text.Length + ")";
    if (GetForegroundWindow() != dialog || !GetGUIThreadInfo(thread, ref info) || info.Focus != edit)
      return "focus changed";
    return null;
  }
  // IDOK and IDCANCEL are dialog control IDs. UI Automation need not expose
  // them as AutomationIds, and unrelated file-list items can reuse those IDs.
  public static string CheckDialogButton(IntPtr dialog, int pid, int id, bool click) {
    if (GetForegroundWindow() != dialog) return "not foreground";
    var button = GetDlgItem(dialog, id);
    if (button == IntPtr.Zero) return "missing control";
    int owner;
    GetWindowThreadProcessId(button, out owner);
    if (owner != pid || GetAncestor(button, 2) != dialog) return "different owner";
    var name = new StringBuilder(256);
    GetClassName(button, name, name.Capacity);
    if (name.ToString() != "Button") return "unexpected class " + name;
    if (!IsWindowVisible(button)) return "hidden";
    if (!IsWindowEnabled(button)) return "disabled";
    Rect rect;
    if (!GetWindowRect(button, out rect) || rect.Right <= rect.Left || rect.Bottom <= rect.Top)
      return "missing bounds";
    var center = new Point {
      X = rect.Left + (rect.Right - rect.Left) / 2,
      Y = rect.Top + (rect.Bottom - rect.Top) / 2
    };
    if (WindowFromPoint(center) != button) return "obscured";
    if (!click) return null;
    if (!SetCursorPos(center.X, center.Y)) throw new InvalidOperationException("Could not move the pointer onto the download dialog button");
    if (GetForegroundWindow() != dialog || WindowFromPoint(center) != button || GetDlgItem(dialog, id) != button)
      throw new InvalidOperationException("The download dialog lost its click target");
    ClickLeftButton();
    return null;
  }
  static void ClickLeftButton() {
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }
}
'@
    exit 0
}

Write-DialogStage 'load'
Add-Type -LiteralPath $AssemblyPath
[void][DownloadDialogInput]::SetThreadDpiAwarenessContext([IntPtr](-4))

if ($Action -eq 'move-pointer') {
    [DownloadDialogInput]::MovePointer($AppProcessId, $X, $Y)
    exit 0
}

if ($Action -eq 'click-pointer') {
    [DownloadDialogInput]::LeftClick($AppProcessId, $X, $Y)
    exit 0
}

function Find-OwnedWindows {
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $AppProcessId)
    $scope = [System.Windows.Automation.TreeScope]::Children
    foreach ($root in [System.Windows.Automation.AutomationElement]::RootElement.FindAll($scope, $condition)) {
        $root
        $root.FindAll($scope, $condition)
    }
}

function Find-SaveDialogs {
    # Save As is an owned top-level dialog. Avoid walking Electron's accessibility
    # tree, especially when verifying that a direct download opened no dialog.
    Write-DialogStage 'enumerate'
    $handles = [DownloadDialogInput]::VisibleDialogs($AppProcessId)
    Write-DialogStage 'enumerated'
    if ($handles.Count -eq 0) { return }
    Write-DialogStage 'automation'
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    foreach ($handle in $handles) {
        $dialog = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
        $window = $dialog.Current
        $url = $null
        # Electron's download delegate uses the final download URL as the
        # dialog title when setSaveDialogOptions supplies only defaultPath.
        if ($window.ProcessId -eq $AppProcessId -and $window.ClassName -eq '#32770' -and
            [DownloadDialogInput]::IsWindowVisible($handle) -and
            [Uri]::TryCreate($window.Name, [UriKind]::Absolute, [ref]$url) -and
            $url.GetLeftPart([UriPartial]::Authority) -eq $env:WEWORK_E2E_DOWNLOAD_FIXTURE_ORIGIN) {
            $dialog
        }
    }
}

function Wait-FileName([IntPtr]$Window, [string]$Expected, [bool]$Suggested, [DateTime]$Deadline) {
    while ([DateTime]::UtcNow -lt $Deadline) {
        $reason = [DownloadDialogInput]::CheckFileName($Window, $AppProcessId, $Expected, $Suggested)
        if (-not $reason) { return }
        Start-Sleep -Milliseconds 80
    }
    $stage = if ($Suggested) { 'suggested name' } else { 'chosen path' }
    throw "Native Save As did not focus the expected filename edit ($stage, $reason)"
}

function Set-SaveFilePath([IntPtr]$Window, [string]$Path, [DateTime]$Deadline) {
    # Send real keystrokes only after the shell has populated its focused edit.
    $keys = [regex]::Replace($Path, '[+^%~(){}\[\]]', '{$0}')
    Wait-FileName $Window $env:WEWORK_E2E_DOWNLOAD_SUGGESTED_NAME $true $Deadline
    [System.Windows.Forms.SendKeys]::SendWait('{HOME}+{END}' + $keys)
    Wait-FileName $Window $Path $false $Deadline
}

if ($Action -eq 'save') { Add-Type -AssemblyName System.Windows.Forms }
$deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
if ($Action -eq 'list') {
    $dialogs = @(Find-SaveDialogs)
    if ($dialogs.Count -eq 0) {
        # A successful empty enumeration needs no PowerShell JSON pipeline.
        Write-DialogStage 'empty'
        [Console]::Out.WriteLine('[]')
    } else {
        Write-DialogStage 'serialize'
        $items = foreach ($dialog in $dialogs) {
            @{ windowId = [string]$dialog.Current.NativeWindowHandle; title = $dialog.Current.Name }
        }
        [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @($items)))
    }
    Write-DialogStage 'complete'
    exit 0
}

if ($Action -eq 'context-menu') {
    Add-Type -AssemblyName UIAutomationClient
    Add-Type -AssemblyName UIAutomationTypes
    [DownloadDialogInput]::RightClick($AppProcessId, $X, $Y)
    $kind = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::MenuItem)
    $labels = $env:WEWORK_E2E_DOWNLOAD_MENU_LABELS | ConvertFrom-Json
    $observed = [System.Collections.Generic.HashSet[string]]::new()
    while ([DateTime]::UtcNow -lt $deadline) {
        foreach ($window in Find-OwnedWindows) {
            foreach ($item in $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $kind)) {
                [void]$observed.Add("$($item.Current.Name) (offscreen=$($item.Current.IsOffscreen), enabled=$($item.Current.IsEnabled))")
                if ($item.Current.Name -in $labels -and -not $item.Current.IsOffscreen -and $item.Current.IsEnabled) {
                    $item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
                    exit 0
                }
            }
        }
        Start-Sleep -Milliseconds 80
    }
    throw "Native menu lookup at ($X,$Y) expected [$($labels -join ', ')]; observed [$($observed -join ', ')]"
}

$existing = $env:WEWORK_E2E_DOWNLOAD_EXISTING_DIALOGS | ConvertFrom-Json
$dialogState = $null
$buttonId = if ($Action -eq 'save') { 1 } else { 2 }
while ([DateTime]::UtcNow -lt $deadline) {
    $dialogs = @(Find-SaveDialogs | Where-Object { [string]$_.Current.NativeWindowHandle -notin $existing })
    if ($dialogs.Count -gt 1) { throw 'More than one new native Save As dialog was found' }
    if ($dialogs.Count -eq 1) {
        $dialog = $dialogs[0]
        $handle = [IntPtr]$dialog.Current.NativeWindowHandle
        $blocker = [DownloadDialogInput]::CheckDialogButton($handle, $AppProcessId, $buttonId, $false)
        $dialogState = "window=$handle control=$buttonId blocker=$blocker"
        if (-not $blocker) {
            if ($Action -eq 'save') {
                Set-SaveFilePath $handle $env:WEWORK_E2E_DOWNLOAD_SAVE_PATH $deadline
            }
            $receipt = @{ windowId = [string]$dialog.Current.NativeWindowHandle; title = $dialog.Current.Name }
            $changed = [DownloadDialogInput]::CheckDialogButton($handle, $AppProcessId, $buttonId, $true)
            if ($changed) { throw "The native Save As button changed before clicking ($changed)" }
            do {
                if (-not [DownloadDialogInput]::IsWindowVisible($handle)) {
                    ConvertTo-Json -Compress -InputObject $receipt
                    exit 0
                }
                Start-Sleep -Milliseconds 80
            } while ([DateTime]::UtcNow -lt $deadline)
            throw "The native Save As dialog ${handle} remained visible after clicking its $Action button"
        }
    }
    Start-Sleep -Milliseconds 80
}
if ($dialogState) {
    $buttons = [DownloadDialogInput]::DescribeButtons($handle)
    throw "The owned native download dialog did not expose a clickable $Action button ($dialogState buttons=[$buttons])"
}
throw 'Could not find the owned native Save As dialog'
