param(
  [Parameter(Mandatory = $true)]
  [string]$ConfigPath,
  [Parameter(Mandatory = $true)]
  [string]$ResultPath
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class Win32Native {
  public const uint WM_SETTEXT = 0x000C;
  public const uint WM_CLOSE = 0x0010;
  public const uint BM_CLICK = 0x00F5;
  public const int SW_RESTORE = 9;

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SendMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
}
"@

function Write-JsonResult($obj) {
  $json = $obj | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($ResultPath, $json, [System.Text.Encoding]::UTF8)
}

function Save-DesktopScreenshot([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  try {
    $dir = [System.IO.Path]::GetDirectoryName($Path)
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
      New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
    if ($bounds.Width -le 0 -or $bounds.Height -le 0) {
      $bounds = New-Object System.Drawing.Rectangle(0, 0, 1280, 720)
    }
    $bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
    $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
    $gfx.Dispose()
    $bmp.Dispose()
    return $true
  } catch {
    return $false
  }
}

function Get-WindowsInfo {
  $os = Get-CimInstance Win32_OperatingSystem
  $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $proc = [System.Diagnostics.Process]::GetCurrentProcess()
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
  return @{
    caption = $os.Caption
    version = $os.Version
    buildNumber = $os.BuildNumber
    displayVersion = $cv.DisplayVersion
    productName = $cv.ProductName
    ubr = $cv.UBR
    architecture = $os.OSArchitecture
    sessionId = $proc.SessionId
    userInteractive = [Environment]::UserInteractive
    screenWidth = $bounds.Width
    screenHeight = $bounds.Height
  }
}

function Get-TopWindowsForProcess([int]$TargetPid) {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $cond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
    $TargetPid
  )
  $found = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
  $list = @()
  for ($i = 0; $i -lt $found.Count; $i++) {
    $list += $found.Item($i)
  }
  return $list
}

function Find-DialogsForProcess([int]$TargetPid) {
  $dialogs = @()
  $topWindows = Get-TopWindowsForProcess $TargetPid
  foreach ($w in $topWindows) {
    try {
      if ($w.Current.ClassName -eq '#32770') {
        $dialogs += $w
      }
      # Also search immediate child dialogs owned by main window
      $dlgCond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ClassNameProperty,
        '#32770'
      )
      $children = $w.FindAll([System.Windows.Automation.TreeScope]::Children, $dlgCond)
      for ($j = 0; $j -lt $children.Count; $j++) {
        $dialogs += $children.Item($j)
      }
    } catch {
      # Window may have closed during enumeration
    }
  }
  # Deduplicate by NativeWindowHandle
  $seen = @{}
  $unique = @()
  foreach ($d in $dialogs) {
    try {
      $hwnd = $d.Current.NativeWindowHandle
      if ($hwnd -ne 0 -and -not $seen.ContainsKey($hwnd)) {
        $seen[$hwnd] = $true
        $unique += $d
      }
    } catch {}
  }
  return $unique
}

function Find-SaveAsDialog([int]$TargetPid, [int]$TimeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    $dialogs = Find-DialogsForProcess $TargetPid
    foreach ($d in $dialogs) {
      try {
        $name = [string]$d.Current.Name
        # Check if it has the File Name Edit box (AutomationId 1001) or title matches Save As
        $editCond = New-Object System.Windows.Automation.AndCondition(
          (New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Edit
          )),
          (New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::AutomationIdProperty,
            '1001'
          ))
        )
        $edit = $d.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $editCond)
        if ($null -ne $edit -or $name -like '*保存*' -or $name -like '*Save*') {
          return $d
        }
      } catch {}
    }
    Start-Sleep -Milliseconds 150
  }
  return $null
}

function Find-ChildOrSecondaryDialog([int]$TargetPid, [int]$SaveDialogHwnd, [int]$TimeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    $dialogs = Find-DialogsForProcess $TargetPid
    foreach ($d in $dialogs) {
      try {
        $hwnd = $d.Current.NativeWindowHandle
        if ($hwnd -ne 0 -and $hwnd -ne $SaveDialogHwnd) {
          return $d
        }
        # Also inspect nested #32770 inside the Save As dialog
        $dlgCond = New-Object System.Windows.Automation.PropertyCondition(
          [System.Windows.Automation.AutomationElement]::ClassNameProperty,
          '#32770'
        )
        $nested = $d.FindAll([System.Windows.Automation.TreeScope]::Descendants, $dlgCond)
        for ($i = 0; $i -lt $nested.Count; $i++) {
          $n = $nested.Item($i)
          $nhwnd = $n.Current.NativeWindowHandle
          if ($nhwnd -ne 0 -and $nhwnd -ne $SaveDialogHwnd) {
            return $n
          }
        }
      } catch {}
    }
    Start-Sleep -Milliseconds 150
  }
  return $null
}

function Wait-DialogsClosed([int]$TargetPid, [int]$TimeoutMs) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    $dialogs = Find-DialogsForProcess $TargetPid
    if ($dialogs.Count -eq 0) {
      return $true
    }
    Start-Sleep -Milliseconds 150
  }
  return $false
}

function Get-ButtonsInfo($Dialog) {
  $btnCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button
  )
  $btns = $Dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
  $out = @()
  for ($i = 0; $i -lt $btns.Count; $i++) {
    $b = $btns.Item($i)
    try {
      $out += @{
        name = [string]$b.Current.Name
        automationId = [string]$b.Current.AutomationId
        hwnd = $b.Current.NativeWindowHandle
        element = $b
      }
    } catch {}
  }
  return $out
}

function Get-DialogTexts($Dialog) {
  $txtCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Text
  )
  $txts = $Dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, $txtCond)
  $out = @()
  for ($i = 0; $i -lt $txts.Count; $i++) {
    try {
      $name = [string]$txts.Item($i).Current.Name
      if ($name) { $out += $name }
    } catch {}
  }
  return $out
}

function Click-ButtonNonBlocking($ButtonElement) {
  $hwnd = $ButtonElement.Current.NativeWindowHandle
  if ($hwnd -ne 0) {
    [void][Win32Native]::PostMessageW([IntPtr]$hwnd, [Win32Native]::BM_CLICK, [IntPtr]::Zero, [IntPtr]::Zero)
    return 'PostMessage:BM_CLICK'
  }
  $patternObj = $null
  if ($ButtonElement.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$patternObj)) {
    $invokePattern = [System.Windows.Automation.InvokePattern]$patternObj
    [void][System.Threading.Tasks.Task]::Run([Action]{ $invokePattern.Invoke() })
    return 'Task:InvokePattern'
  }
  throw "Button has neither HWND nor InvokePattern"
}

function Find-ButtonByMatches($Buttons, [string[]]$AutomationIds, [string[]]$NamePatterns) {
  foreach ($aid in $AutomationIds) {
    foreach ($b in $Buttons) {
      if ($b.automationId -eq $aid) { return $b }
    }
  }
  foreach ($pat in $NamePatterns) {
    foreach ($b in $Buttons) {
      if ($b.name -match $pat) { return $b }
    }
  }
  return $null
}

function Set-SaveDialogFilePath($SaveDialog, [string]$FilePath) {
  $editCond = New-Object System.Windows.Automation.AndCondition(
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Edit
    )),
    (New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::AutomationIdProperty,
      '1001'
    ))
  )
  $edit = $SaveDialog.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $editCond)
  if ($null -eq $edit) {
    throw "Could not find native Save As File Name Edit control (AutomationId=1001)"
  }

  $dlgHwnd = [IntPtr]$SaveDialog.Current.NativeWindowHandle
  if ($dlgHwnd -ne [IntPtr]::Zero) {
    [void][Win32Native]::SetForegroundWindow($dlgHwnd)
  }

  # Use Unicode clipboard paste into the focused native Edit control so Vista+
  # IFileSaveDialog ComboBoxEx receives real EN_CHANGE/CBN_EDITCHANGE events
  # and works identically for Chinese characters and spaces. Retry briefly in
  # case the newly-opened dialog is still settling initial focus.
  $actualValue = ''
  $method = 'Clipboard:Ctrl+A,Ctrl+V'
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    if ($dlgHwnd -ne [IntPtr]::Zero) {
      [void][Win32Native]::SetForegroundWindow($dlgHwnd)
    }
    try { $edit.SetFocus() } catch {}
    Start-Sleep -Milliseconds 250
    [System.Windows.Forms.Clipboard]::SetText($FilePath, [System.Windows.Forms.TextDataFormat]::UnicodeText)
    [System.Windows.Forms.SendKeys]::SendWait('^a')
    Start-Sleep -Milliseconds 100
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 250

    $vpObj = $null
    if ($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vpObj)) {
      $actualValue = ([System.Windows.Automation.ValuePattern]$vpObj).Current.Value
    } else {
      $sb = New-Object System.Text.StringBuilder 2048
      [void][Win32Native]::GetWindowTextW([IntPtr]$edit.Current.NativeWindowHandle, $sb, 2048)
      $actualValue = $sb.ToString()
    }
    if ($actualValue -eq $FilePath) { break }
    Start-Sleep -Milliseconds 250
  }
  if ($actualValue -ne $FilePath) {
    throw "Native Save As File Name Edit control value mismatch: expected '$FilePath', actual '$actualValue'"
  }
  return @{
    method = $method
    requested = $FilePath
    actual = $actualValue
  }
}

try {
  $rawConfig = [System.IO.File]::ReadAllText($ConfigPath, [System.Text.Encoding]::UTF8)
  $cfg = $rawConfig | ConvertFrom-Json
  $action = [string]$cfg.action
  $timeoutMs = if ($cfg.timeoutMs) { [int]$cfg.timeoutMs } else { 30000 }

  if ($action -eq 'env-info') {
    Write-JsonResult @{
      ok = $true
      windows = Get-WindowsInfo
    }
    exit 0
  }

  if ($action -eq 'launch-and-restart') {
    $exePath = [string]$cfg.executablePath
    $shot1 = [string]$cfg.screenshotFirstLaunch
    $shot2 = [string]$cfg.screenshotRestart
    $runs = @()

    for ($attempt = 1; $attempt -le 2; $attempt++) {
      $proc = Start-Process -FilePath $exePath -PassThru
      $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
      $mainWin = $null
      while ([DateTime]::UtcNow -lt $deadline) {
        if ($proc.HasExited) {
          throw "Installed app exited prematurely on launch attempt $attempt with exit code $($proc.ExitCode)"
        }
        $wins = Get-TopWindowsForProcess $proc.Id
        foreach ($w in $wins) {
          try {
            $title = [string]$w.Current.Name
            $cls = [string]$w.Current.ClassName
            $rect = $w.Current.BoundingRectangle
            if ($cls -eq 'Chrome_WidgetWin_1' -and $rect.Width -gt 200 -and $rect.Height -gt 200 -and -not [string]::IsNullOrWhiteSpace($title)) {
              $mainWin = $w
              break
            }
            if ($title -like '*线缆测试报告编辑器*' -or $title -like '*Cable Report Generator*') {
              $mainWin = $w
              break
            }
          } catch {}
        }
        if ($null -ne $mainWin) { break }
        Start-Sleep -Milliseconds 250
      }

      if ($null -eq $mainWin) {
        $seenWins = @(Get-TopWindowsForProcess $proc.Id | ForEach-Object {
          try { "$($_.Current.ClassName):$($_.Current.Name)" } catch { "err" }
        })
        $failShot = if ($attempt -eq 1) { $shot1 } else { $shot2 }
        if ($failShot) { [void](Save-DesktopScreenshot $failShot) }
        try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
        throw "Main window did not appear within ${timeoutMs}ms on launch attempt $attempt (seen windows: $($seenWins -join ' | '))"
      }

      # Allow renderer to finish painting
      Start-Sleep -Milliseconds 2500
      $hwnd = [IntPtr]$mainWin.Current.NativeWindowHandle
      [void][Win32Native]::ShowWindow($hwnd, [Win32Native]::SW_RESTORE)
      [void][Win32Native]::SetForegroundWindow($hwnd)
      Start-Sleep -Milliseconds 300

      $titleObserved = [string]$mainWin.Current.Name
      $shotPath = if ($attempt -eq 1) { $shot1 } else { $shot2 }
      $shotOk = Save-DesktopScreenshot $shotPath
      if ($titleObserved -notlike '*线缆测试报告编辑器*') {
        try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch {}
        throw "Installed app rendered unexpected window title '$titleObserved' on launch attempt $attempt (expected '线缆测试报告编辑器')"
      }

      # Close cleanly via UIA WindowPattern or WM_CLOSE
      $wpObj = $null
      if ($mainWin.TryGetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern, [ref]$wpObj)) {
        ([System.Windows.Automation.WindowPattern]$wpObj).Close()
      } else {
        [void][Win32Native]::PostMessageW($hwnd, [Win32Native]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
      }

      $exited = $proc.WaitForExit(20000)
      if (-not $exited) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        throw "Installed app did not exit cleanly within 20s on launch attempt $attempt"
      }

      Start-Sleep -Milliseconds 1000
      $leftover = @(Get-Process | Where-Object { $_.ProcessName -in @('Cable Report Generator', 'pdf_worker') })
      if ($leftover.Count -gt 0) {
        throw "Leftover processes after clean close on attempt ${attempt}: $(($leftover | ForEach-Object { $_.ProcessName + ':' + $_.Id }) -join ', ')"
      }

      $runs += @{
        attempt = $attempt
        pid = $proc.Id
        windowTitle = $titleObserved
        screenshotSaved = $shotOk
        exitCode = $proc.ExitCode
        leftoverProcesses = 0
      }
    }

    Write-JsonResult @{
      ok = $true
      runs = $runs
    }
    exit 0
  }

  $targetPid = [int]$cfg.pid
  $saveDialog = Find-SaveAsDialog $targetPid $timeoutMs
  if ($null -eq $saveDialog) {
    $failShot = if ($cfg.screenshotPath) { [string]$cfg.screenshotPath } else { '' }
    if ($failShot) { [void](Save-DesktopScreenshot $failShot) }
    throw "Native Windows Save As dialog did not appear for PID $targetPid within ${timeoutMs}ms"
  }

  $saveDialogHwnd = $saveDialog.Current.NativeWindowHandle
  $saveDialogTitle = [string]$saveDialog.Current.Name
  $saveDialogClass = [string]$saveDialog.Current.ClassName
  $saveButtons = Get-ButtonsInfo $saveDialog

  $setInfo = $null
  if ($cfg.filePath) {
    $setInfo = Set-SaveDialogFilePath $saveDialog ([string]$cfg.filePath)
  }

  $shotBeforeClick = $false
  if ($cfg.screenshotPath) {
    $shotBeforeClick = Save-DesktopScreenshot ([string]$cfg.screenshotPath)
  }

  if ($action -eq 'cancel') {
    $cancelBtn = Find-ButtonByMatches $saveButtons @('2') @('^(&?Cancel|&?取消)$')
    if ($null -eq $cancelBtn) { throw "Could not find Cancel button on native Save As dialog" }
    $clickMethod = Click-ButtonNonBlocking $cancelBtn.element
    $closed = Wait-DialogsClosed $targetPid 15000
    if (-not $closed) { throw "Save As dialog did not close after clicking Cancel" }
    Write-JsonResult @{
      ok = $true
      action = $action
      dialogTitle = $saveDialogTitle
      dialogClass = $saveDialogClass
      setPath = $setInfo
      clickMethod = $clickMethod
      screenshotSaved = $shotBeforeClick
    }
    exit 0
  }

  # All other actions click Save first
  $saveBtn = Find-ButtonByMatches $saveButtons @('1') @('^(&?Save|&?保存)$')
  if ($null -eq $saveBtn) { throw "Could not find Save button on native Save As dialog" }
  $saveClickMethod = Click-ButtonNonBlocking $saveBtn.element

  if ($action -eq 'save') {
    $closed = Wait-DialogsClosed $targetPid 15000
    if (-not $closed) {
      if ($cfg.secondaryScreenshotPath) { [void](Save-DesktopScreenshot ([string]$cfg.secondaryScreenshotPath)) }
      $remaining = Find-DialogsForProcess $targetPid | ForEach-Object {
        @{ title = [string]$_.Current.Name; texts = (Get-DialogTexts $_) }
      }
      throw "Unexpected dialog remained open after Save: $($remaining | ConvertTo-Json -Compress)"
    }
    Write-JsonResult @{
      ok = $true
      action = $action
      dialogTitle = $saveDialogTitle
      dialogClass = $saveDialogClass
      setPath = $setInfo
      clickMethod = $saveClickMethod
      screenshotSaved = $shotBeforeClick
    }
    exit 0
  }

  if ($action -in @('overwrite-decline-native', 'overwrite-confirm-native')) {
    $confirmDlg = Find-ChildOrSecondaryDialog $targetPid $saveDialogHwnd 10000
    if ($null -eq $confirmDlg) {
      throw "Expected native Windows Confirm Save As dialog did not appear"
    }
    Start-Sleep -Milliseconds 250
    $secShotOk = $false
    if ($cfg.secondaryScreenshotPath) {
      $secShotOk = Save-DesktopScreenshot ([string]$cfg.secondaryScreenshotPath)
    }
    $confirmTitle = [string]$confirmDlg.Current.Name
    $confirmTexts = Get-DialogTexts $confirmDlg
    $confirmButtons = Get-ButtonsInfo $confirmDlg
    if ($action -eq 'overwrite-decline-native') {
      $noBtn = Find-ButtonByMatches $confirmButtons @('CommandButton_7', '7') @('^(&?No|&?否)$')
      if ($null -eq $noBtn) {
        throw "Could not find No button on Confirm Save As dialog. Buttons: $(($confirmButtons | ForEach-Object { $_.automationId + ':' + $_.name }) -join ', ')"
      }
      $confirmClick = Click-ButtonNonBlocking $noBtn.element
      Start-Sleep -Milliseconds 400
      # Now cancel the Save As dialog
      $refreshedSave = Find-SaveAsDialog $targetPid 5000
      if ($null -ne $refreshedSave) {
        $refBtns = Get-ButtonsInfo $refreshedSave
        $cancelBtn = Find-ButtonByMatches $refBtns @('2') @('^(&?Cancel|&?取消)$')
        if ($null -ne $cancelBtn) {
          [void](Click-ButtonNonBlocking $cancelBtn.element)
        }
      }
      $closed = Wait-DialogsClosed $targetPid 15000
      if (-not $closed) { throw "Dialogs did not close after declining native overwrite and cancelling" }
      Write-JsonResult @{
        ok = $true
        action = $action
        dialogTitle = $saveDialogTitle
        confirmTitle = $confirmTitle
        confirmTexts = $confirmTexts
        confirmClick = $confirmClick
        setPath = $setInfo
        screenshotSaved = $shotBeforeClick
        secondaryScreenshotSaved = $secShotOk
      }
      exit 0
    } else {
      $yesBtn = Find-ButtonByMatches $confirmButtons @('CommandButton_6', '6') @('^(&?Yes|&?是)$')
      if ($null -eq $yesBtn) {
        throw "Could not find Yes button on Confirm Save As dialog. Buttons: $(($confirmButtons | ForEach-Object { $_.automationId + ':' + $_.name }) -join ', ')"
      }
      $confirmClick = Click-ButtonNonBlocking $yesBtn.element
      $closed = Wait-DialogsClosed $targetPid 15000
      if (-not $closed) { throw "Dialogs did not close after confirming native overwrite" }
      Write-JsonResult @{
        ok = $true
        action = $action
        dialogTitle = $saveDialogTitle
        confirmTitle = $confirmTitle
        confirmTexts = $confirmTexts
        confirmClick = $confirmClick
        setPath = $setInfo
        screenshotSaved = $shotBeforeClick
        secondaryScreenshotSaved = $secShotOk
      }
      exit 0
    }
  }

  if ($action -in @('overwrite-decline-autoappend', 'overwrite-confirm-autoappend')) {
    # Wait for either Electron's confirmOverwrite MessageBox ("确认覆盖文件") OR native Confirm Save As
    $confirmDlg = Find-ChildOrSecondaryDialog $targetPid $saveDialogHwnd 10000
    if ($null -eq $confirmDlg) {
      throw "Expected overwrite confirmation dialog (确认覆盖文件 or Confirm Save As) did not appear"
    }
    Start-Sleep -Milliseconds 250
    $secShotOk = $false
    if ($cfg.secondaryScreenshotPath) {
      $secShotOk = Save-DesktopScreenshot ([string]$cfg.secondaryScreenshotPath)
    }
    $confirmTitle = [string]$confirmDlg.Current.Name
    $confirmTexts = Get-DialogTexts $confirmDlg
    $confirmButtons = Get-ButtonsInfo $confirmDlg
    $isElectronPrompt = ($confirmTitle -like '*确认覆盖文件*') -or (($confirmButtons | Where-Object { $_.name -eq '覆盖' }).Count -gt 0)

    if ($action -eq 'overwrite-decline-autoappend') {
      $declineBtn = if ($isElectronPrompt) {
        Find-ButtonByMatches $confirmButtons @('CommandButton_1000', '2') @('^(&?取消|&?Cancel)$')
      } else {
        Find-ButtonByMatches $confirmButtons @('CommandButton_7', '7') @('^(&?No|&?否)$')
      }
      if ($null -eq $declineBtn) {
        throw "Could not find decline button on overwrite dialog '$confirmTitle'. Buttons: $(($confirmButtons | ForEach-Object { $_.automationId + ':' + $_.name }) -join ', ')"
      }
      $confirmClick = Click-ButtonNonBlocking $declineBtn.element
      Start-Sleep -Milliseconds 400
      # If native Confirm Save As was shown instead of Electron MessageBox, Save As may still be open
      $refreshedSave = Find-SaveAsDialog $targetPid 2000
      if ($null -ne $refreshedSave) {
        $refBtns = Get-ButtonsInfo $refreshedSave
        $cancelBtn = Find-ButtonByMatches $refBtns @('2') @('^(&?Cancel|&?取消)$')
        if ($null -ne $cancelBtn) {
          [void](Click-ButtonNonBlocking $cancelBtn.element)
        }
      }
      $closed = Wait-DialogsClosed $targetPid 15000
      if (-not $closed) { throw "Dialogs did not close after declining auto-append overwrite" }
      Write-JsonResult @{
        ok = $true
        action = $action
        dialogTitle = $saveDialogTitle
        confirmTitle = $confirmTitle
        confirmTexts = $confirmTexts
        isElectronAutoAppendPrompt = $isElectronPrompt
        confirmClick = $confirmClick
        setPath = $setInfo
        screenshotSaved = $shotBeforeClick
        secondaryScreenshotSaved = $secShotOk
      }
      exit 0
    } else {
      $acceptBtn = if ($isElectronPrompt) {
        Find-ButtonByMatches $confirmButtons @('CommandButton_1001', '1') @('^(&?覆盖)$')
      } else {
        Find-ButtonByMatches $confirmButtons @('CommandButton_6', '6') @('^(&?Yes|&?是)$')
      }
      if ($null -eq $acceptBtn) {
        throw "Could not find confirm button on overwrite dialog '$confirmTitle'. Buttons: $(($confirmButtons | ForEach-Object { $_.automationId + ':' + $_.name }) -join ', ')"
      }
      $confirmClick = Click-ButtonNonBlocking $acceptBtn.element
      $closed = Wait-DialogsClosed $targetPid 15000
      if (-not $closed) { throw "Dialogs did not close after confirming auto-append overwrite" }
      Write-JsonResult @{
        ok = $true
        action = $action
        dialogTitle = $saveDialogTitle
        confirmTitle = $confirmTitle
        confirmTexts = $confirmTexts
        isElectronAutoAppendPrompt = $isElectronPrompt
        confirmClick = $confirmClick
        setPath = $setInfo
        screenshotSaved = $shotBeforeClick
        secondaryScreenshotSaved = $secShotOk
      }
      exit 0
    }
  }

  if ($action -eq 'save-readonly-dir') {
    # Wait briefly to see if Windows Save As closes (handing path to Electron) OR pops a permission error dialog
    $deadline = [DateTime]::UtcNow.AddMilliseconds(6000)
    $outcome = 'unknown'
    $errTitle = ''
    $errTexts = @()
    $secShotOk = $false

    while ([DateTime]::UtcNow -lt $deadline) {
      $dialogs = Find-DialogsForProcess $targetPid
      if ($dialogs.Count -eq 0) {
        $outcome = 'electron-received-path'
        break
      }
      $secondary = $null
      foreach ($d in $dialogs) {
        try {
          if ($d.Current.NativeWindowHandle -ne $saveDialogHwnd) {
            $secondary = $d
            break
          }
        } catch {}
      }
      if ($null -ne $secondary) {
        Start-Sleep -Milliseconds 250
        if ($cfg.secondaryScreenshotPath) {
          $secShotOk = Save-DesktopScreenshot ([string]$cfg.secondaryScreenshotPath)
        }
        $errTitle = [string]$secondary.Current.Name
        $errTexts = Get-DialogTexts $secondary
        $errBtns = Get-ButtonsInfo $secondary
        $okBtn = Find-ButtonByMatches $errBtns @('CommandButton_1', '1', '2') @('^(&?OK|&?确定|&?Yes|&?是|&?Cancel|&?取消)$')
        if ($null -ne $okBtn) {
          [void](Click-ButtonNonBlocking $okBtn.element)
          Start-Sleep -Milliseconds 300
        }
        $refreshedSave = Find-SaveAsDialog $targetPid 3000
        if ($null -ne $refreshedSave) {
          $refBtns = Get-ButtonsInfo $refreshedSave
          $cancelBtn = Find-ButtonByMatches $refBtns @('2') @('^(&?Cancel|&?取消)$')
          if ($null -ne $cancelBtn) {
            [void](Click-ButtonNonBlocking $cancelBtn.element)
          }
        }
        [void](Wait-DialogsClosed $targetPid 10000)
        $outcome = 'windows-dialog-blocked'
        break
      }
      Start-Sleep -Milliseconds 150
    }

    Write-JsonResult @{
      ok = $true
      action = $action
      outcome = $outcome
      dialogTitle = $saveDialogTitle
      errorDialogTitle = $errTitle
      errorDialogTexts = $errTexts
      setPath = $setInfo
      screenshotSaved = $shotBeforeClick
      secondaryScreenshotSaved = $secShotOk
    }
    exit 0
  }

  throw "Unknown driver action: $action"
} catch {
  Write-JsonResult @{
    ok = $false
    error = $_.Exception.Message
    scriptStackTrace = $_.ScriptStackTrace
  }
  exit 1
}
