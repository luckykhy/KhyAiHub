# win-uia-act.ps1 — background UIA element action without moving the mouse
# (DESIGN-ARCH-056 background CUA).
#
# Given a window title (or the focused window if omitted) and a compact locator
# emitted by win-uia-tree.ps1 (rid / aid / name+role / hwnd), re-find the element
# and perform:
#   1) UIA patterns: InvokePattern / ValuePattern / TogglePattern /
#      SelectionItemPattern / ExpandCollapsePattern;
#   2) fallback for legacy Win32 / WinForms controls that the managed UIA client
#      exposes as Pattern-less Pane: SendMessageTimeout(BM_CLICK) / (WM_SETTEXT)
#      to the element's HWND — still no SetCursorPos / mouse_event / focus steal.
#
# Output: one JSON object { ok, method, name, role } or { ok:false, error }.
# All user data arrives via typed PowerShell parameters (argv) — no interpolation.

param(
  [ValidateSet('invoke', 'setvalue', 'toggle', 'select', 'expand')]
  [string]$Action = 'invoke',
  [string]$TargetName = '',
  [string]$Rid = '',
  [string]$Aid = '',
  [string]$Name = '',
  [string]$Role = '',
  [string]$Hwnd = '',
  [string]$Value = ''
)

$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes

try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class KhyBgMsg {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);
}
'@
} catch {}

function Emit($obj) {
  [pscustomobject]$obj | ConvertTo-Json -Compress
  exit 0
}

function Get-KhyRidString($el) {
  try {
    $r = $el.GetRuntimeId()
    if ($r -and $r.Length -gt 0) { return ($r -join '.') }
  } catch {}
  return ''
}

$root = [System.Windows.Automation.AutomationElement]::RootElement
$scope = $root

if ($TargetName) {
  $found = $null
  try {
    $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $TargetName)
    $found = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $nameCond)
  } catch {}
  if (-not $found) {
    try {
      $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
      foreach ($w in $wins) {
        try {
          $wn = $w.Current.Name
          if ($wn -and $wn.IndexOf($TargetName, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $found = $w; break }
        } catch {}
      }
    } catch {}
  }
  if (-not $found) {
    Emit @{ ok = $false; error = 'window-not-found'; requested = $TargetName }
  }
  $scope = $found
} else {
  try {
    $fe = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($fe) {
      $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
      $cur = $fe
      while ($cur -ne $null -and $cur.Current.ControlType -ne [System.Windows.Automation.ControlType]::Window) {
        $cur = $walker.GetParent($cur)
      }
      if ($cur -ne $null) { $scope = $cur }
    }
  } catch {}
}

if (-not $Rid -and -not $Aid -and -not $Name -and -not $Role -and -not $Hwnd) {
  Emit @{ ok = $false; error = 'missing-locator' }
}

$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsOffscreenProperty, $false)
$els = $scope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
$target = $null
foreach ($e in $els) {
  try {
    $match = $true
    if ($Rid) {
      if ((Get-KhyRidString $e) -ne $Rid) { $match = $false }
    } else {
      if ($Aid -and ([string]$e.Current.AutomationId) -ne $Aid) { $match = $false }
      if ($Name -and ([string]$e.Current.Name) -ne $Name) { $match = $false }
      if ($Role -and ([string]$e.Current.ControlType.ProgrammaticName) -ne $Role) { $match = $false }
    }
    if ($match) { $target = $e; break }
  } catch {}
}

if (-not $target) {
  # Direct-HWND fallback when the UIA proxy node cannot be re-found (legacy controls).
  $hInt = 0
  $haveHwnd = $false
  if ($Hwnd) { $haveHwnd = [int]::TryParse($Hwnd, [ref]$hInt) -and $hInt -gt 0 }
  $hwndOk = $false
  if ($haveHwnd) {
    try { $hwndOk = [KhyBgMsg]::IsWindow([IntPtr]$hInt) } catch { $hwndOk = $false }
  }
  if (-not $hwndOk) {
    Emit @{ ok = $false; error = 'element-not-found' }
  }
}

$method = ''
$lastError = ''
function Try-Pattern($el, $pattern, $script) {
  try {
    $p = $el.GetCurrentPattern($pattern)
    if ($p) { & $script $p; return $true }
  } catch {
    $script:lastError = [string]$_.Exception.Message
  }
  return $false
}

function Send-BgMsg($msg, $isText, $textValue) {
  $hInt = 0
  if (-not [int]::TryParse($Hwnd, [ref]$hInt) -or $hInt -le 0) { return $false }
  $ptr = [IntPtr]$hInt
  if (-not [KhyBgMsg]::IsWindow($ptr)) { return $false }
  $res = [IntPtr]::Zero
  try {
    if ($isText) {
      $rc = [KhyBgMsg]::SendMessageTimeout($ptr, $msg, [IntPtr]::Zero, $textValue, 2, 2000, [ref]$res)
    } else {
      $rc = [KhyBgMsg]::SendMessageTimeout($ptr, $msg, [IntPtr]::Zero, [IntPtr]::Zero, 2, 2000, [ref]$res)
    }
    return ($rc -ne [IntPtr]::Zero)
  } catch {
    $script:lastError = [string]$_.Exception.Message
    return $false
  }
}

if ($target) {
  switch ($Action) {
    'invoke' {
      if (Try-Pattern $target ([System.Windows.Automation.InvokePattern]::Pattern) { param($p) $p.Invoke() }) { $method = 'uia-invoke' }
      elseif (Try-Pattern $target ([System.Windows.Automation.SelectionItemPattern]::Pattern) { param($p) $p.Select() }) { $method = 'uia-select' }
    }
    'setvalue' {
      if (Try-Pattern $target ([System.Windows.Automation.ValuePattern]::Pattern) { param($p) $p.SetValue($Value) }) { $method = 'uia-setvalue' }
    }
    'toggle' {
      if (Try-Pattern $target ([System.Windows.Automation.TogglePattern]::Pattern) { param($p) $p.Toggle() }) { $method = 'uia-toggle' }
    }
    'select' {
      if (Try-Pattern $target ([System.Windows.Automation.SelectionItemPattern]::Pattern) { param($p) $p.Select() }) { $method = 'uia-select' }
    }
    'expand' {
      if (Try-Pattern $target ([System.Windows.Automation.ExpandCollapsePattern]::Pattern) { param($p) $p.Expand() }) { $method = 'uia-expand' }
    }
  }
}

# Legacy Win32 / WinForms fallback when UIA patterns are unavailable.
if (-not $method) {
  if ($Action -eq 'invoke' -and (Send-BgMsg 0x00F5 $false '')) {
    $method = 'win32-bm-click'
  } elseif ($Action -eq 'setvalue' -and (Send-BgMsg 0x000C $true $Value)) {
    $method = 'win32-wm-settext'
  }
}

if (-not $method) {
  $detail = if ($lastError) { $lastError } else { 'no supported UIA pattern and no usable HWND' }
  Emit @{ ok = $false; error = ('pattern-not-supported: ' + $detail) }
}

Emit @{
  ok = $true
  method = $method
  name = if ($target) { [string]$target.Current.Name } else { $Name }
  role = if ($target) { [string]$target.Current.ControlType.ProgrammaticName } else { $Role }
}
