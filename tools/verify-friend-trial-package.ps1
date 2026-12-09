#requires -Version 5.1
<#
.SYNOPSIS
通过 Windows UIAutomation 验收独立的共栖试玩 EXE。
.DESCRIPTION
以空 E 盘目录为资料沙箱，直接运行指定 EXE 两次。报告为 UTF-8 JSON，
请使用新报告路径；退出码 0=通过，1=失败，2=UIA 受阻。
.EXAMPLE
powershell.exe -NoProfile -Mta -File .\tools\verify-friend-trial-package.ps1 -Exe 'E:\解压目录\共栖试玩.exe' -Sandbox 'E:\验收\本轮资料' -Report 'E:\验收\本轮资料\result.json'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][string]$Sandbox,
    [Parameter(Mandatory)][string]$Report
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

function Stop-Verification([string]$Code, [string]$Detail) {
    $failure = [InvalidOperationException]::new($Detail)
    $failure.Data['verifyCode'] = $Code
    throw $failure
}

function Get-Failure($Record) {
    $cause = $Record.Exception
    while ($cause.InnerException -and -not $cause.Data.Contains('verifyCode')) { $cause = $cause.InnerException }
    if ($cause.Data.Contains('verifyCode')) {
        return [ordered]@{ code = $cause.Data['verifyCode']; detail = $cause.Message }
    }
    # 不写入系统异常的原始消息，其中可能带本机路径或环境变量。
    return [ordered]@{ code = 'EXCEPTION'; type = $cause.GetType().FullName; hresult = ('0x{0:X8}' -f $cause.HResult); line = $Record.InvocationInfo.ScriptLineNumber }
}

function Resolve-EPath([string]$Path) {
    if ($Path -notmatch '^E:[\\/]' -or $Path.Substring(2) -match '[:*?]') {
        Stop-Verification 'PATH_INVALID' '所有路径须为 E 盘绝对普通路径。'
    }
    $full = [IO.Path]::GetFullPath($Path)
    if ($full.Length -le 3) { Stop-Verification 'PATH_INVALID' '请选择 E 盘上的具体目录或文件。' }
    $full = $full.TrimEnd([char]92)
    for ($entry = $full; $entry; $entry = [IO.Path]::GetDirectoryName($entry)) {
        if (Test-Path -LiteralPath $entry) {
            $attrs = [IO.File]::GetAttributes($entry)
            if ($attrs -band [IO.FileAttributes]::ReparsePoint) {
                Stop-Verification 'PATH_REPARSE' '路径上存在重解析点，请使用普通目录和文件。'
            }
        }
        if ($entry.Length -le 3) { break }
    }
    return $full
}

function Invoke-Step([string]$Id, [string]$Label, [scriptblock]$Action) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        $evidence = & $Action
        $script:steps.Add([ordered]@{ id = $Id; label = $Label; status = 'passed'; elapsedMs = $clock.ElapsedMilliseconds; evidence = $evidence })
    } catch {
        $reason = Get-Failure $_
        $status = if ($reason.code -eq 'UIA_BLOCKED') { 'blocked' } else { 'failed' }
        $script:steps.Add([ordered]@{ id = $Id; label = $Label; status = $status; elapsedMs = $clock.ElapsedMilliseconds; failure = $reason })
        throw
    }
}

function New-AppStartInfo {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $script:exeFile.FullName
    $info.WorkingDirectory = $script:exeFile.DirectoryName
    $info.UseShellExecute = $false
    $info.Arguments = ''
    # .NET Framework首次读取时可能遇到如 NO_PROXY/no_proxy 的继承重名。
    # 字典此时已分配。重新取得字典后立即清空，再构造允许列表。
    try { $vars = $info.get_EnvironmentVariables() }
    catch {
        if ($_.Exception.InnerException -isnot [ArgumentException]) { throw }
        $vars = $info.get_EnvironmentVariables()
    }
    $vars.Clear()
    foreach ($entry in $script:childEnvironment.GetEnumerator()) { $vars[$entry.Key] = $entry.Value }
    if ($vars.Count -ne $script:childEnvironment.Count) { Stop-Verification 'ENVIRONMENT' '子环境允许列表不一致。' }
    return $info
}

function Initialize-OwnedJob {
    if ('CoNestTrialVerify.OwnedJob' -as [type]) { return }
    $previousTemp = $env:TEMP
    $previousTmp = $env:TMP
    try {
        # Windows PowerShell 的 Add-Type 编译临时文件也留在独立夹具内。
        $env:TEMP = $script:childEnvironment.TEMP
        $env:TMP = $script:childEnvironment.TMP
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace CoNestTrialVerify {
    // Unnamed job with no breakaway. Disposing only this handle cleans up this app tree.
    public sealed class OwnedJob : IDisposable {
        private readonly SafeFileHandle job;
        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimits {
            public long PerProcessTime, PerJobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Limits {
            public BasicLimits Basic;
            public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Accounting {
            public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
            public uint PageFaults, Total, Active, Terminated;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern SafeFileHandle CreateJobObject(IntPtr attributes, IntPtr name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref Limits limits, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(SafeFileHandle job, int infoClass, out Accounting counts, uint size, IntPtr returned);
        public OwnedJob() {
            job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
            if (job.IsInvalid) throw new Win32Exception();
            var limits = new Limits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(Limits)))) {
                var error = new Win32Exception();
                job.Dispose();
                throw error;
            }
        }
        public void Attach(IntPtr process) {
            if (!AssignProcessToJobObject(job, process)) throw new Win32Exception();
        }
        public uint ActiveProcesses() {
            Accounting counts;
            if (!QueryInformationJobObject(job, 1, out counts, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) throw new Win32Exception();
            return counts.Active;
        }
        public void Dispose() { job.Dispose(); }
    }
}
'@
    } finally {
        $env:TEMP = $previousTemp
        $env:TMP = $previousTmp
    }
}

function Start-App([string]$Phase) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $info = New-AppStartInfo
    $run = [ordered]@{ phase = $Phase; pid = $null; hwnd = $null; openedMs = $null; exitCode = $null; gracefulExit = $false; jobEmpty = $false; closePosted = $false; closeElapsedMs = $null }
    $script:launches.Add($run)
    $script:app = [pscustomobject]@{ process = $null; job = [CoNestTrialVerify.OwnedJob]::new(); attached = $false; window = $null; record = $run }
    $script:app.process = [Diagnostics.Process]::Start($info)
    $process = $script:app.process
    $run.pid = $process.Id
    $script:app.job.Attach($process.Handle)
    $script:app.attached = $true
    do {
        if ($process.HasExited) { Stop-Verification 'EARLY_EXIT' ('成品在窗口就绪前退出，退出码 {0}。' -f $process.ExitCode) }
        $process.Refresh()
        $handle = $process.MainWindowHandle
        if ($handle -ne [IntPtr]::Zero -and $process.MainWindowTitle -eq $script:windowTitle) {
            $run.hwnd = ('0x{0:X}' -f $handle.ToInt64())
            $run.openedMs = $clock.ElapsedMilliseconds
            $script:app.window = $handle
            return $run.openedMs
        }
        Start-Sleep -Milliseconds 100
    } while ($clock.ElapsedMilliseconds -lt 12000)
    Stop-Verification 'WINDOW_TIMEOUT' '12 秒内未取得本次启动的共栖试玩窗口。'
}

function Close-App {
    $owned = $script:app
    if ($null -eq $owned) { return }
    $script:app = $null
    $script:uiRoot = $null
    $process = $owned.process
    $run = $owned.record
    $closeClock = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($null -ne $process -and -not $process.HasExited) {
            $process.Refresh()
            $run.closePosted = $process.MainWindowHandle -eq $owned.window -and $process.CloseMainWindow()
            if ($run.closePosted) {
                $run.gracefulExit = $process.WaitForExit(12000)
            }
        }
        if ($null -ne $process -and $process.HasExited) {
            $run.exitCode = $process.ExitCode
        }
        $clock = [Diagnostics.Stopwatch]::StartNew()
        if ($owned.attached) {
            while ($owned.job.ActiveProcesses() -gt 0 -and $clock.ElapsedMilliseconds -lt 4000) { Start-Sleep -Milliseconds 50 }
            $run.jobEmpty = $owned.job.ActiveProcesses() -eq 0
        }
    } finally {
        $owned.job.Dispose()
        if ($null -ne $process) {
            try {
                if (-not $owned.attached -and -not $process.HasExited) { $process.Kill() }
                if ($process.WaitForExit(2000)) { $run.exitCode = $process.ExitCode }
            } finally { $process.Dispose() }
        }
    }
    $run.closeElapsedMs = $closeClock.ElapsedMilliseconds
    return $run
}

function Wait-Evidence([string]$Description, [scriptblock]$Probe, [int]$TimeoutMs = 8000, [string]$FailureCode = 'UI_TIMEOUT') {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($script:app.process.HasExited) {
            Stop-Verification 'EARLY_EXIT' ('操作时成品退出，退出码 {0}。' -f $script:app.process.ExitCode)
        }
        try {
            $result = & $Probe
            if ($result) { return $result }
        } catch {
            $cause = $_.Exception
            while ($cause.InnerException) { $cause = $cause.InnerException }
            if ($cause.GetType().FullName -ne 'System.Windows.Automation.ElementNotAvailableException') { throw }
        }
        Start-Sleep -Milliseconds 120
    } while ($clock.ElapsedMilliseconds -lt $TimeoutMs)
    Stop-Verification $FailureCode ('超过 {0} ms 未观察到：{1}' -f $TimeoutMs, $Description)
}

function Connect-Uia {
    try {
        Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
        $script:uiRoot = [System.Windows.Automation.AutomationElement]::FromHandle($script:app.window)
        if ($null -eq $script:uiRoot -or $script:uiRoot.Current.ProcessId -ne $script:app.process.Id) {
            Stop-Verification 'UIA_BLOCKED' 'UIA 窗口缺失或窗口归属不符。'
        }
    } catch { Stop-Verification 'UIA_BLOCKED' '未能从本次进程 HWND 建立 Windows UIAutomation 会话。' }
    $null = Wait-Evidence '无参数窗口中的 UIA 网页和试玩按钮' {
        if ((Find-Ui -Kind ([System.Windows.Automation.ControlType]::Document)) -and (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^填入试玩示例')) { $true }
    } 5000 'UIA_BLOCKED'
    return 'UIAutomation 从精确 HWND 读取网页控件。'
}

function Find-Ui([string]$Id, $Kind, [string]$Name, [string]$ScopeId, [switch]$Enabled) {
    $root = $script:uiRoot
    if ($ScopeId) {
        $root = Find-Ui -Id $ScopeId
        if ($null -eq $root) { return }
    }
    $condition = [System.Windows.Automation.Condition]::TrueCondition
    if ($Id) {
        $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $Id)
    } elseif ($Kind) {
        $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind)
    }
    foreach ($element in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
        $current = $element.Current
        if ($Kind -and $current.ControlType -ne $Kind) { continue }
        if ($Name -and $current.Name -notmatch $Name) { continue }
        if ($Enabled -and -not $current.IsEnabled) { continue }
        return $element
    }
}

function Text-In([string]$ScopeId) {
    $container = if ($ScopeId) { Find-Ui -Id $ScopeId } else { $script:uiRoot }
    if ($null -eq $container) { return }
    $condition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
    foreach ($element in $container.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
        $name = [string]$element.Current.Name
        if ($name.Length -gt 0) { $name }
    }
}

function Press-Button([string]$Name, [string]$ScopeId) {
    $button = Wait-Evidence $Name { Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name $Name -ScopeId $ScopeId -Enabled }
    $pattern = $null
    if (-not $button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        Stop-Verification 'UIA_BLOCKED' ('按钮缺少 InvokePattern：{0}' -f $Name)
    }
    $pattern.Invoke()
}

function Check-Composer([string]$Expected, [string]$Description) {
    $null = Wait-Evidence $Description {
        $input = Find-Ui -Id 'chat-input' -Kind ([System.Windows.Automation.ControlType]::Edit)
        $pattern = $null
        if ($input -and $input.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
            $pattern.Current.Value -ceq $Expected
        }
    }
}

function Check-Summary([int]$ChatCount, [int]$MemoryCount, [int]$DraftCount) {
    $expected = '{0} 条聊天记录 · {1} 条记忆 · {2} 篇已存稿' -f $ChatCount, $MemoryCount, $DraftCount
    $null = Wait-Evidence $expected { (Text-In) -ccontains $expected }
    return $expected
}

function Check-Offline {
    Wait-Evidence '含版本号的离线试玩标识' {
        (@(Text-In 'connection-state') -cmatch '^离线试玩 · v[\w.+-]+$') | Select-Object -First 1
    }
}

function Check-MemorySource {
    $sourceButtonName = '^核对来源原话$'
    if (-not (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name $sourceButtonName -ScopeId 'memory-list')) {
        $summary = Wait-Evidence '试玩示例记忆的展开控件' {
            $found = Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -ScopeId 'memory-list' -Name ('^' + [regex]::Escape($script:sample)) -Enabled
            if ($found) { return $found }
            Find-Ui -ScopeId 'memory-list' -Name ('^' + [regex]::Escape($script:sample) + '\s+v\d+$') -Enabled
        }
        $pattern = $null
        if ($summary.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand() }
        elseif ($summary.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
        else { Stop-Verification 'UIA_BLOCKED' '记忆展开控件缺少 UIA 操作模式。' }
    }
    Press-Button $sourceButtonName 'memory-list'
    $null = Wait-Evidence '记忆来源弹层及逐字相同的保存原话' {
        $texts = @(Text-In 'detail-overlay')
        ($texts -ccontains '记忆来源') -and ($texts -ccontains '保存时的原话') -and
            (@($texts | Where-Object { $_ -ceq $script:sample }).Count -ge 2)
    }
    Press-Button '^关闭$' 'detail-overlay'
    $null = Wait-Evidence '关闭记忆来源弹层' { -not (Find-Ui -Id 'detail-overlay') }
    return '弹层显示记忆来源及保存时的相同虚构原话。'
}

function Open-Draft([int]$Number, [string]$BodyPrefix) {
    Press-Button ('^打开第 {0} 稿：' -f $Number) 'draft-list'
    $body = Wait-Evidence "第 $Number 稿弹层标题与故事正文" {
        $texts = @(Text-In 'detail-overlay')
        $heading = '窗边的纸鲸鱼 · 第 {0} 稿' -f $Number
        $draftHeader = '《窗边的纸鲸鱼》 · 第{0}稿（虚构作品）' -f $Number
        if ($texts -ccontains $heading) {
            $texts | Where-Object {
                $_.Length -gt 70 -and $_.StartsWith($draftHeader, [StringComparison]::Ordinal) -and $_.Contains($BodyPrefix)
            } | Select-Object -First 1
        }
    }
    Press-Button '^关闭$' 'detail-overlay'
    $null = Wait-Evidence '关闭稿件弹层' { -not (Find-Ui -Id 'detail-overlay') }
    return $body
}

function Assert-NormalExit {
    $run = Close-App
    if (-not $run.gracefulExit -or -not $run.jobEmpty -or $null -eq $run.exitCode -or $run.exitCode -ne 0) {
        Stop-Verification 'EXIT_FAILED' '成品未正常关闭，或本次进程树超时未全部退出。'
    }
    return '窗口正常关闭，退出码 0，本次进程树已退出。'
}

$reportPath = Resolve-EPath $Report
if (Test-Path -LiteralPath $reportPath) { Stop-Verification 'REPORT_EXISTS' '请指定尚不存在的报告文件。' }
$script:steps = [Collections.Generic.List[object]]::new()
$script:launches = [Collections.Generic.List[object]]::new()
$script:app = $null
$script:uiRoot = $null
$script:windowTitle = '小鲸鱼的家 · 共栖离线试玩'
$script:sample = '试玩示例 · 虚构资料：散步约定是带蓝色保温杯。'
$recallQuestion = '散步时记得带哪个保温杯？'
$recallAnswer = '按你刚才发送的虚构练习，散步要带蓝色保温杯。'
$firstPrompt = '从窗边的纸鲸鱼写一段故事。'
$secondPrompt = '接着上次写一稿。'
$startedUtc = [DateTime]::UtcNow
$total = [Diagnostics.Stopwatch]::StartNew()
$failure = $null
$cleanupFailure = $null
$exeIdentity = $null
$offline = $null
$exitCode = 1

try {
    Invoke-Step 'prepare' '核验成品及空资料目录' {
        $exePath = Resolve-EPath $Exe
        $sandboxPath = Resolve-EPath $Sandbox
        $script:exeFile = Get-Item -LiteralPath $exePath
        if ($script:exeFile.PSIsContainer -or $script:exeFile.Extension -ine '.exe') { Stop-Verification 'EXE_INVALID' '请选择解压出的普通 EXE 文件。' }
        if (-not [IO.Directory]::Exists([IO.Path]::GetDirectoryName($sandboxPath))) { Stop-Verification 'SANDBOX_PARENT' '资料目录的父目录须已存在。' }
        if ([IO.File]::Exists($sandboxPath)) { Stop-Verification 'SANDBOX_INVALID' '资料路径须是独立空目录。' }
        [void][IO.Directory]::CreateDirectory($sandboxPath)
        if (@(Get-ChildItem -LiteralPath $sandboxPath -Force).Count -ne 0) { Stop-Verification 'SANDBOX_NOT_EMPTY' '请选择空资料目录，避免触碰既有文件。' }
        if (-not [IO.Directory]::Exists([IO.Path]::GetDirectoryName($reportPath))) { Stop-Verification 'REPORT_PARENT' '报告的父目录须已存在。' }
        $windows = [Environment]::GetFolderPath([Environment+SpecialFolder]::Windows)
        $system32 = Join-Path $windows 'System32'
        $script:childEnvironment = [ordered]@{
            SystemRoot = $windows; WINDIR = $windows; ComSpec = (Join-Path $system32 'cmd.exe'); PATH = "$system32;$windows"
        }
        foreach ($name in 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'USERPROFILE') {
            $script:childEnvironment[$name] = [IO.Directory]::CreateDirectory((Join-Path $sandboxPath $name)).FullName
        }
        $script:childEnvironment['TMP'] = $script:childEnvironment.TEMP
        $script:childEnvironment['HOME'] = $script:childEnvironment.USERPROFILE
        $script:childEnvironment['HOMEDRIVE'] = 'E:'
        $script:childEnvironment['HOMEPATH'] = $script:childEnvironment.USERPROFILE.Substring(2)
        $script:exeIdentity = [ordered]@{ name = $script:exeFile.Name; bytes = $script:exeFile.Length; sha256 = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash }
        Initialize-OwnedJob
        return [ordered]@{ initiallyEmpty = $true; environmentNames = @($script:childEnvironment.Keys); pathWindowsOnly = $true }
    }
    if (-not [Environment]::UserInteractive) { Stop-Verification 'UIA_BLOCKED' '当前会话无交互式 Windows 桌面。' }
    Invoke-Step 'launch' '从成品 EXE 无参数启动' { Start-App 'first' }
    Invoke-Step 'uia' '绑定本次成品窗口的 Windows UIAutomation' { Connect-Uia }
    Invoke-Step 'first-open-empty' '首开离线标识与三栏空态' {
        $script:offline = Check-Offline
        $null = Wait-Evidence '聊天、记忆和稿件都为空' {
            $texts = @(Text-In)
            ($texts -cmatch '^这里还没有对话记录。').Count -eq 1 -and
                ($texts -ccontains '还没有已存记忆。') -and ($texts -ccontains '还没有保存稿件。')
        }
        if (-not [IO.Directory]::Exists((Join-Path $script:childEnvironment.LOCALAPPDATA 'CoNestFriendTrial\profile'))) {
            Stop-Verification 'PROFILE_MISSING' '私有 LOCALAPPDATA 中未观察到试玩资料目录。'
        }
        return [ordered]@{ chats = 0; memories = 0; drafts = 0; offlineBadge = $script:offline; privateProfileCreated = $true }
    }
    Invoke-Step 'fill-and-send' '填入且由用户发送虚构示例' {
        Press-Button '^填入试玩示例'
        Check-Composer $script:sample '输入框中逐字匹配虚构示例'
        if ((Text-In 'message-list') -ccontains $script:sample) { Stop-Verification 'SAMPLE_AUTO_SUBMITTED' '点击填入时示例已进入聊天记录。' }
        Press-Button '^发送$'
        $summary = Check-Summary 2 0 0
        $null = Wait-Evidence '本人来信及记入记忆按钮' {
            ((Text-In 'message-list') -ccontains $script:sample) -and
                (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -ScopeId 'message-list' -Name '^将这条来信记入记忆$' -Enabled)
        }
        return $summary
    }
    Invoke-Step 'save-memory' '由用户把本人来信记入记忆' {
        Press-Button '^将这条来信记入记忆$' 'message-list'
        $summary = Check-Summary 2 1 0
        $null = Wait-Evidence '聊天中本人来信标注为已记住' { (Text-In 'message-list') -ccontains '已记住' }
        return $summary
    }
    Invoke-Step 'memory-source' '展开并核对记忆保存时的原话' { Check-MemorySource }
    Invoke-Step 'recall' '问起旧约定并核对蓝色保温杯的回复' {
        Press-Button '^问起旧约定'
        $summary = Check-Summary 4 1 0
        $null = Wait-Evidence '私聊中的提问和标明虚构练习的回复' {
            $texts = @(Text-In 'message-list')
            ($texts -ccontains $recallQuestion) -and ($texts -ccontains $recallAnswer)
        }
        return $summary
    }
    Invoke-Step 'draft-one' '填入首稿提示并发送，打开第一稿' {
        Press-Button '^开始第一稿'
        Check-Composer $firstPrompt '首稿提示已经填入输入框'
        Press-Button '^发送$'
        $summary = Check-Summary 6 1 1
        $script:draftOne = Open-Draft 1 '窗缝漏进一点风'
        return [ordered]@{ summary = $summary; number = 1; bodyLength = $script:draftOne.Length }
    }
    Invoke-Step 'draft-two' '接着写一稿并打开第二稿' {
        Press-Button '^接着写一稿'
        $summary = Check-Summary 8 1 2
        $script:draftTwo = Open-Draft 2 '门前的水洼盛着半扇窗的倒影'
        if ($script:draftOne -ceq $script:draftTwo) { Stop-Verification 'DRAFT_BODY' '两份可读稿件的正文相同。' }
        return [ordered]@{ summary = $summary; number = 2; bodyLength = $script:draftTwo.Length; distinctFromFirst = $true }
    }
    Invoke-Step 'close-first' '正常关闭第一次启动的进程' { Assert-NormalExit }
    Invoke-Step 'relaunch' '以同一私有资料目录无参数重开' { Start-App 'reopen' }
    Invoke-Step 'persist-chat' '重开后核对离线标识与私聊四次发送' {
        $null = Connect-Uia
        $reopenBadge = Check-Offline
        if ($reopenBadge -cne $script:offline) { Stop-Verification 'VERSION_CHANGED' '重开后界面版本标识发生变化。' }
        $summary = Check-Summary 8 1 2
        $null = Wait-Evidence '私聊中保留虚构来信、保温杯提问与回复以及两次稿件指令' {
            $texts = @(Text-In 'message-list')
            ($texts -ccontains $script:sample) -and ($texts -ccontains $recallQuestion) -and
                ($texts -ccontains $recallAnswer) -and ($texts -ccontains $firstPrompt) -and ($texts -ccontains $secondPrompt)
        }
        return $summary
    }
    Invoke-Step 'persist-memory' '重开后重新展开并核对记忆来源' { Check-MemorySource }
    Invoke-Step 'persist-drafts' '重开后逐字核对两份稿件正文' {
        $one = Open-Draft 1 '窗缝漏进一点风'
        $two = Open-Draft 2 '门前的水洼盛着半扇窗的倒影'
        if ($one -cne $script:draftOne -or $two -cne $script:draftTwo) { Stop-Verification 'DRAFT_CHANGED' '重开后读取的稿件正文与关闭前不一致。' }
        return [ordered]@{ numbers = @(1, 2); matchesBeforeExit = $true }
    }
    Invoke-Step 'continue-after-reopen' '重开后接着写并打开第三稿' {
        Press-Button '^接着写一稿'
        $summary = Check-Summary 10 1 3
        $three = Open-Draft 3 '雨停以后'
        $one = Open-Draft 1 '窗缝漏进一点风'
        $two = Open-Draft 2 '门前的水洼盛着半扇窗的倒影'
        if ($three -ceq $one -or $three -ceq $two -or $one -cne $script:draftOne -or $two -cne $script:draftTwo) {
            Stop-Verification 'DRAFT_CHANGED' '重开续写后没有保留三份独立稿件。'
        }
        return [ordered]@{ summary = $summary; number = 3; distinctDrafts = $true; earlierDraftsPreserved = $true }
    }
    Invoke-Step 'close-reopen' '正常关闭重开后的进程' { Assert-NormalExit }
    $exitCode = 0
} catch {
    $failure = Get-Failure $_
    if ($failure.code -eq 'UIA_BLOCKED') { $exitCode = 2 }
} finally {
    if ($null -ne $script:app) {
        try { $null = Close-App } catch { $cleanupFailure = Get-Failure $_ }
    }
}

$status = switch ($exitCode) { 0 { 'passed' } 2 { 'blocked' } default { 'failed' } }
$result = [ordered]@{
    schemaVersion = 1; ok = ($exitCode -eq 0); status = $status; startedUtc = $startedUtc.ToString('o'); endedUtc = [DateTime]::UtcNow.ToString('o'); elapsedMs = $total.ElapsedMilliseconds
    exe = $exeIdentity; launchArguments = @(); useShellExecute = $false; automation = 'Windows UIAutomation'; verifierNetworkRequests = 0
    steps = $script:steps.ToArray(); processes = $script:launches.ToArray(); failure = $failure; cleanupFailure = $cleanupFailure
}
$reportStream = [IO.File]::Open($reportPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
try {
    $writer = [IO.StreamWriter]::new($reportStream, [Text.UTF8Encoding]::new($false))
    try { $writer.WriteLine(($result | ConvertTo-Json -Depth 8)) } finally { $writer.Dispose() }
} finally { $reportStream.Dispose() }
Write-Host ('验收 {0}，{1} 步，{2} ms。报告 {3}' -f $status, $script:steps.Count, $total.ElapsedMilliseconds, $reportPath)
if ($failure) { Write-Host ('{0}: {1}' -f $failure.code, $(if ($failure.Contains('detail')) { $failure.detail } else { $failure.type })) }
exit $exitCode
