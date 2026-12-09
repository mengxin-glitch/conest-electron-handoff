#requires -Version 5.1
<#
.SYNOPSIS
通过 Windows PowerShell 5.1 UIAutomation 验收已解包的共栖评审版。
.DESCRIPTION
使用新建或空的 E 盘资料目录，直接无参数启动成品。每次传入未使用的报告路径。
可选 BaseUrl 仅接受 http://127.0.0.1:<port>/v1，启用真实私聊请求及重开回读。
可选 HomeAway 启用当前成品的离家、正常重开、回家与回顾实窗复验，不改变系统时钟。
夹具只应绑定 127.0.0.1，接受无需认证的 OpenAI 兼容请求。约定模型 review-loopback-fixture，
发送「评审包成品回环验收：请回一声窗边纸鲸鱼。」，夹具返回「评审包回环收到：窗边纸鲸鱼。」。
退出码 0=通过，1=失败，2=UIAutomation 受阻。每一次启动都使用同一轮私有资料目录。
.EXAMPLE
powershell.exe -NoProfile -Mta -ExecutionPolicy RemoteSigned -File .\tools\verify-review-release.ps1 -Exe 'E:\验收成品\CoNest-评审版\共栖评审版.exe' -Sandbox 'E:\验收报告\run-01' -Report 'E:\验收报告\run-01.json' -HomeAway
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][string]$Sandbox,
    [Parameter(Mandatory)][string]$Report,
    [AllowEmptyString()][string]$BaseUrl,
    [switch]$HomeAway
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
    # 系统异常的消息可能含本机环境，报告只留类型、错误号和行号。
    return [ordered]@{ code = 'EXCEPTION'; type = $cause.GetType().FullName; hresult = ('0x{0:X8}' -f $cause.HResult); line = $Record.InvocationInfo.ScriptLineNumber }
}

function Resolve-EPath([string]$Path) {
    if ($Path -notmatch '\AE:[\\/]' -or $Path.Substring(2) -match '[:*?<>|"\x00-\x1f]') {
        Stop-Verification 'PATH_INVALID' '请输入 E 盘绝对普通路径。'
    }
    $full = [IO.Path]::GetFullPath($Path).TrimEnd([char]92)
    if ($full.Length -le 3) { Stop-Verification 'PATH_INVALID' '请选择 E 盘上具体的目录或文件。' }
    for ($entry = $full; $entry; $entry = [IO.Path]::GetDirectoryName($entry)) {
        try { $attributes = [IO.File]::GetAttributes($entry) }
        catch [IO.FileNotFoundException] { continue }
        catch [IO.DirectoryNotFoundException] { continue }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
            Stop-Verification 'PATH_REPARSE' '路径包含重解析点，请使用普通目录和文件。'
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

# 沿用朋友包的专属 Job Object 与 UIA 模式。进程先挂入 Job 再恢复，子树从第一条指令起归本轮所有。
function Initialize-OwnedJob {
    if ('CoNestReviewVerify.OwnedJob' -as [type]) { return }
    $previousTemp = $env:TEMP
    $previousTmp = $env:TMP
    try {
        $env:TEMP = $script:childEnvironment.TEMP
        $env:TMP = $script:childEnvironment.TMP
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace CoNestReviewVerify {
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
        [StructLayout(LayoutKind.Sequential)]
        private struct Startup {
            public uint Size;
            public IntPtr Reserved, Desktop, Title;
            public uint X, Y, Width, Height, CharWidth, CharHeight, Fill, Flags;
            public ushort ShowWindow, ReservedCount;
            public IntPtr ReservedBytes, StdInput, StdOutput, StdError;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct Child {
            public IntPtr Process, Thread;
            public int ProcessId, ThreadId;
        }
        private delegate bool WindowCallback(IntPtr hwnd, IntPtr data);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern SafeFileHandle CreateJobObject(IntPtr attributes, IntPtr name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, ref Limits limits, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(SafeFileHandle job, int infoClass, out Accounting counts, uint size, IntPtr returned);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(string exe, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
            bool inheritHandles, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint code);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("user32.dll")]
        private static extern bool EnumThreadWindows(int thread, WindowCallback callback, IntPtr data);
        [DllImport("user32.dll")]
        private static extern int GetWindowThreadProcessId(IntPtr hwnd, out int process);
        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);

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
        public Process Start(string exe, string directory, string[] entries) {
            Array.Sort(entries, StringComparer.OrdinalIgnoreCase);
            IntPtr environment = Marshal.StringToHGlobalUni(String.Join("\0", entries) + "\0");
            Child child = new Child();
            Process process = null;
            try {
                var startup = new Startup { Size = (uint)Marshal.SizeOf(typeof(Startup)) };
                // argv[0] only. CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT; no inherited handles.
                if (!CreateProcess(exe, new StringBuilder("\"" + exe + "\""), IntPtr.Zero, IntPtr.Zero,
                        false, 0x404, environment, directory, ref startup, out child)) throw new Win32Exception();
                if (!AssignProcessToJobObject(job, child.Process)) throw new Win32Exception();
                process = Process.GetProcessById(child.ProcessId);
                var heldHandle = process.Handle;
                if (ResumeThread(child.Thread) == UInt32.MaxValue) throw new Win32Exception();
                return process;
            } catch {
                if (child.Process != IntPtr.Zero) TerminateProcess(child.Process, 1);
                if (process != null) process.Dispose();
                throw;
            } finally {
                if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
                if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
                Marshal.FreeHGlobal(environment);
            }
        }
        public static bool OwnsWindow(int pid, IntPtr hwnd) {
            int owner;
            return hwnd != IntPtr.Zero && GetWindowThreadProcessId(hwnd, out owner) != 0 && owner == pid;
        }
        public static IntPtr FindWindow(Process process, string title) {
            process.Refresh();
            if (process.HasExited) return IntPtr.Zero;
            int pid = process.Id;
            IntPtr found = IntPtr.Zero;
            var text = new StringBuilder(256);
            foreach (ProcessThread thread in process.Threads) {
                using (thread) {
                    EnumThreadWindows(thread.Id, (hwnd, data) => {
                        if (!OwnsWindow(pid, hwnd) || !IsWindowVisible(hwnd)) return true;
                        text.Clear();
                        if (GetWindowText(hwnd, text, text.Capacity) > 0 && text.ToString() == title) {
                            found = hwnd;
                            return false;
                        }
                        return true;
                    }, IntPtr.Zero);
                }
                if (found != IntPtr.Zero) break;
            }
            return found;
        }
        public static bool CloseWindow(int pid, IntPtr hwnd) {
            return OwnsWindow(pid, hwnd) && PostMessage(hwnd, 0x0010, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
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
    Stop-Verification $FailureCode ('等待 {0} ms 仍未观察到「{1}」。' -f $TimeoutMs, $Description)
}

function Find-OwnedWindow([string]$Title) {
    $handle = [CoNestReviewVerify.OwnedJob]::FindWindow($script:app.process, $Title)
    if ($handle -ne [IntPtr]::Zero) { return $handle }
}

function Start-App([string]$Phase) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $run = [ordered]@{ phase = $Phase; pid = $null; hwnd = $null; openedMs = $null; closePosted = $false; gracefulExit = $false; jobEmpty = $false; exitCode = $null; closeElapsedMs = $null }
    $script:launches.Add($run)
    $script:app = [pscustomobject]@{ process = $null; job = [CoNestReviewVerify.OwnedJob]::new(); mainHandle = [IntPtr]::Zero; record = $run }
    [string[]]$environment = @($script:childEnvironment.GetEnumerator() | ForEach-Object { '{0}={1}' -f $_.Key, $_.Value })
    $script:app.process = $script:app.job.Start($script:exeFile.FullName, $script:exeFile.DirectoryName, $environment)
    $run.pid = $script:app.process.Id
    $handle = Wait-Evidence '本次启动的共栖评审版主窗口' { Find-OwnedWindow '共栖 · 评审版' } 15000 'WINDOW_TIMEOUT'
    $script:app.mainHandle = $handle
    $run.hwnd = ('0x{0:X}' -f $handle.ToInt64())
    $run.openedMs = $clock.ElapsedMilliseconds
    return $run.openedMs
}

function Close-App {
    $owned = $script:app
    $script:app = $null
    $script:mainRoot = $null
    if ($null -eq $owned) { return }
    $process = $owned.process
    $run = $owned.record
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($null -ne $process -and -not $process.HasExited) {
            $run.closePosted = [CoNestReviewVerify.OwnedJob]::CloseWindow($process.Id, $owned.mainHandle)
            if ($run.closePosted) { $run.gracefulExit = $process.WaitForExit(10000) }
        }
        if ($run.gracefulExit) {
            $children = [Diagnostics.Stopwatch]::StartNew()
            while ($owned.job.ActiveProcesses() -gt 0 -and $children.ElapsedMilliseconds -lt 4000) { Start-Sleep -Milliseconds 50 }
        }
        $run.jobEmpty = $owned.job.ActiveProcesses() -eq 0
    } finally {
        $owned.job.Dispose()
        if ($null -ne $process) {
            try { if ($process.WaitForExit(2000)) { $run.exitCode = $process.ExitCode } }
            finally { $process.Dispose() }
        }
    }
    $run.closeElapsedMs = $clock.ElapsedMilliseconds
    return $run
}

function Assert-NormalExit {
    $run = Close-App
    if (-not $run.gracefulExit -or -not $run.jobEmpty -or $null -eq $run.exitCode -or $run.exitCode -ne 0) {
        Stop-Verification 'EXIT_FAILED' '本次成品未正常关闭，或专属进程树未全部退出。'
    }
    return [ordered]@{ exitCode = 0; jobEmpty = $true }
}

function Connect-Window([IntPtr]$Handle) {
    $pidOwned = $script:app.process.Id
    if (-not [CoNestReviewVerify.OwnedJob]::OwnsWindow($pidOwned, $Handle)) {
        Stop-Verification 'UIA_BLOCKED' '成品窗口归属检查失败。'
    }
    try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($Handle) }
    catch { Stop-Verification 'UIA_BLOCKED' '窗口的 UIAutomation 提供程序未就绪。' }
    if ($null -eq $root -or $root.Current.ProcessId -ne $pidOwned) {
        Stop-Verification 'UIA_BLOCKED' '无法绑定本次成品 HWND 的 UIAutomation 树。'
    }
    return $root
}

function Find-Ui([string]$Name, $Kind, $Scope, [switch]$Enabled, [switch]$All) {
    $root = if ($null -eq $Scope) { $script:mainRoot } else { $Scope }
    $owner = $script:app.process.Id
    if ($null -eq $root -or $root.Current.ProcessId -ne $owner) { return }
    $class = [System.Windows.Automation.AutomationElement]
    $condition = [System.Windows.Automation.PropertyCondition]::new($class::ProcessIdProperty, $owner)
    if ($Kind) {
        $kindCondition = [System.Windows.Automation.PropertyCondition]::new($class::ControlTypeProperty, $Kind)
        $condition = [System.Windows.Automation.AndCondition]::new($condition, $kindCondition)
    }
    foreach ($element in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
        $current = $element.Current
        if ($current.ProcessId -ne $owner -or ($Name -and $current.Name -cnotmatch $Name) -or ($Enabled -and -not $current.IsEnabled)) { continue }
        $element
        if (-not $All) { return }
    }
}

function Connect-Main {
    try { Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes }
    catch { Stop-Verification 'UIA_BLOCKED' 'Windows UIAutomation 程序集当前不可用。' }
    $script:mainRoot = Connect-Window $script:app.mainHandle
    $null = Wait-Evidence '主窗中的网页与家庭客厅导航' {
        (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Document)) -and
            (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^家庭客厅$' -Enabled)
    } 8000 'UIA_BLOCKED'
    return '使用本次启动 HWND 及进程归属过滤。'
}

function Press-Button([string]$Name, $Scope) {
    $button = Wait-Evidence $Name { Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name $Name -Scope $Scope -Enabled }
    $pattern = $null
    if (-not $button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        Stop-Verification 'UIA_BLOCKED' ('按钮缺少 InvokePattern：{0}' -f $Name)
    }
    $pattern.Invoke()
}

function Select-DesktopPartner([string]$Role, $Scope) {
    $partnerName = '^选择' + [regex]::Escape($Role) + '，等待配置模型(?:，|$)'
    $button = Wait-Evidence ('桌面伙伴：' + $Role) {
        Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name $partnerName -Scope $Scope -Enabled
    }
    $pattern = $null
    if ($button.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        if ($pattern.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) { $pattern.Toggle() }
        $used = 'TogglePattern'
    } elseif ($button.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        if (-not $pattern.Current.IsSelected) { $pattern.Select() }
        $used = 'SelectionItemPattern'
    } elseif ($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
        $used = 'InvokePattern'
    } else { Stop-Verification 'UIA_BLOCKED' '桌面伙伴选择控件没有受支持的 UIA 操作模式。' }
    $selectedHint = '^所选 ' + [regex]::Escape($Role) + ' · 点击操作回到小屋$'
    $null = Wait-Evidence ('选中 ' + $Role + ' 后可单独聊聊') {
        (Has-Text $selectedHint $Scope) -and
            (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^单独聊聊$' -Scope $Scope -Enabled)
    }
    return $used
}

function Has-Text([string]$Name, $Scope) {
    return $null -ne (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Text) -Name $Name -Scope $Scope)
}

function Find-Edit([string]$Name) {
    Find-Ui -Kind ([System.Windows.Automation.ControlType]::Edit) -Name ('\A' + [regex]::Escape($Name) + '\z')
}

function Get-Value($Element) {
    $pattern = $null
    if (-not $Element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
        Stop-Verification 'UIA_BLOCKED' '可编辑控件缺少 ValuePattern。'
    }
    return [string]$pattern.Current.Value
}

function Set-Edit([string]$Name, [string]$Value) {
    $element = Wait-Evidence $Name { Find-Edit $Name }
    $pattern = $null
    if ($element.Current.IsPassword -or -not $element.Current.IsEnabled -or
        -not $element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -or $pattern.Current.IsReadOnly) {
        Stop-Verification 'UIA_BLOCKED' ('文本框不支持 UIA 写入：{0}' -f $Name)
    }
    $pattern.SetValue($Value)
    $null = Wait-Evidence ('确认输入值：' + $Name) {
        $current = Find-Edit $Name
        $current -and (Get-Value $current) -ceq $Value
    }
}

function Wait-EmptyChat([string]$Role) {
    $expected = '^这里是你和' + [regex]::Escape($Role) + '的聊天空间。'
    $null = Wait-Evidence ('空的原私聊：' + $Role) {
        (Has-Text $expected) -and (Find-Edit '聊天内容')
    }
}

function Open-Model([string]$Role) {
    # 同名引导按钮在页面重绘后可能留下隐藏副本。逐个尝试可操作项，
    # 以“当前角色的模型设置”标题出现作为成功条件。
    $candidates = @(Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^模型设置$' -All -Enabled)
    if (-not $candidates.Count) { Stop-Verification 'UIA_BLOCKED' '找不到模型设置入口。' }
    $expected = '^' + [regex]::Escape($Role) + '的模型设置$'
    $last = $null
    foreach ($button in @($candidates | Sort-Object { $_.Current.BoundingRectangle.Y } -Descending)) {
        try {
            $pattern = $null
            if ($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
            elseif ($button.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) { $pattern.Expand() }
            else { continue }
            $null = Wait-Evidence ('角色专属模型设置：' + $Role) {
                (Has-Text $expected) -and (Find-Edit '接口地址') -and (Find-Edit '文字模型') -and (Find-Edit 'API密钥')
            } 6000 'UIA_BLOCKED'
            return
        } catch { $last = $_ }
    }
    if ($last) { throw $last }
    Stop-Verification 'UIA_BLOCKED' '模型设置入口无法打开当前角色设置页。'
}

function Open-Home {
    Press-Button '^家庭客厅$'
    $null = Wait-Evidence '小屋中的 GPT 妈妈私聊入口' {
        Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^和GPT 妈妈单独聊聊$' -Enabled
    }
}

function Open-AwayReview {
    # Chromium presents the dialog opener as ExpandCollapse when aria-expanded is present.
    $name = '^查看回顾$'
    $button = Wait-Evidence $name { Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name $name -Enabled }
    $pattern = $null
    if ($button.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        if ($pattern.Current.ExpandCollapseState -ne [System.Windows.Automation.ExpandCollapseState]::Expanded) { $pattern.Expand() }
        return 'ExpandCollapsePattern'
    }
    if ($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
        return 'InvokePattern'
    }
    Stop-Verification 'UIA_BLOCKED' '回顾入口缺少 ExpandCollapsePattern 或 InvokePattern。'
}

function Find-AwayReview {
    # 同名标题也出现在客厅卡片：必须找到包含关闭按钮的独立回顾容器。
    foreach ($candidate in @(Find-Ui -Name '^你不在的这几天$' -All)) {
        if (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^关闭回顾$' -Scope $candidate -Enabled) {
            return $candidate
        }
    }
}

function Select-NoKey {
    $authName = '^认证方式$'
    $noKey = '^无需密钥的本地或匿名服务$'
    $combo = Wait-Evidence '角色模型认证方式下拉框' { Find-Ui -Kind ([System.Windows.Automation.ControlType]::ComboBox) -Name $authName -Enabled }
    $option = Find-Ui -Name $noKey -Scope $combo
    if (-not $option) {
        $expand = $null
        if (-not $combo.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$expand)) {
            Stop-Verification 'UIA_BLOCKED' '认证下拉框缺少 ExpandCollapsePattern。'
        }
        $expand.Expand()
        $option = Wait-Evidence '无需密钥选项' { Find-Ui -Name $noKey -Scope $combo -Enabled } 4000 'UIA_BLOCKED'
    }
    $mode = $null
    if ($option.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$mode)) { $mode.Select() }
    elseif ($option.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$mode)) { $mode.Invoke() }
    else { Stop-Verification 'UIA_BLOCKED' '无需密钥选项缺少 UIA 选择模式。' }
    $null = Wait-Evidence '无需密钥已生效，密码控件已禁用' {
        $key = Find-Edit 'API密钥'
        $key -and $key.Current.IsPassword -and -not $key.Current.IsEnabled
    } 4000 'UIA_BLOCKED'
}

function Wait-FixtureMessages {
    $sent = '^' + [regex]::Escape($script:fixtureMessage) + '$'
    $received = '^' + [regex]::Escape($script:fixtureReply) + '$'
    $null = Wait-Evidence '私聊中各有一条固定合成来信和回复' {
        @(Find-Ui -Kind ([System.Windows.Automation.ControlType]::Text) -Name $sent -All).Count -eq 1 -and
        @(Find-Ui -Kind ([System.Windows.Automation.ControlType]::Text) -Name $received -All).Count -eq 1
    } 30000 'CHAT_TIMEOUT'
    return [ordered]@{ role = $script:fixtureRole; messagesMatched = 2 }
}

$reportPath = Resolve-EPath $Report
if (Test-Path -LiteralPath $reportPath) { Stop-Verification 'REPORT_EXISTS' '请指定尚不存在的报告文件。' }
$script:steps = [Collections.Generic.List[object]]::new()
$script:launches = [Collections.Generic.List[object]]::new()
$script:app = $null
$script:mainRoot = $null
$script:fixtureRole = 'GPT 妈妈'
$script:fixtureModel = 'review-loopback-fixture'
$script:fixtureMessage = '评审包成品回环验收：请回一声窗边纸鲸鱼。'
$script:fixtureReply = '评审包回环收到：窗边纸鲸鱼。'
$script:roles = @('GPT 妈妈', '龙娘', '大肥鱼')
$script:withFixture = $PSBoundParameters.ContainsKey('BaseUrl')
$startedUtc = [DateTime]::UtcNow
$total = [Diagnostics.Stopwatch]::StartNew()
$failure = $null
$cleanupFailure = $null
$exeIdentity = $null
$exitCode = 1

try {
    Invoke-Step 'prepare' '验证成品、隔离目录和夹具参数' {
        if ($script:withFixture) {
            $parsed = [regex]::Match($BaseUrl, '\Ahttp://127\.0\.0\.1:(?<port>[1-9][0-9]{0,4})/v1\z')
            if (-not $parsed.Success -or [int]$parsed.Groups['port'].Value -gt 65535) {
                Stop-Verification 'BASE_URL_INVALID' 'BaseUrl 只接受 http://127.0.0.1:<port>/v1，端口须在 1–65535。'
            }
        }
        $exePath = Resolve-EPath $Exe
        $sandboxPath = Resolve-EPath $Sandbox
        $script:exeFile = Get-Item -LiteralPath $exePath
        if ($script:exeFile.PSIsContainer -or $script:exeFile.Name -cne '共栖评审版.exe') {
            Stop-Verification 'EXE_INVALID' '请选择解包后的共栖评审版.exe。'
        }
        $exeDirectory = $script:exeFile.DirectoryName
        if ($sandboxPath.Equals($exeDirectory, [StringComparison]::OrdinalIgnoreCase) -or
            $sandboxPath.StartsWith($exeDirectory + '\', [StringComparison]::OrdinalIgnoreCase) -or
            $reportPath.StartsWith($exeDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) {
            Stop-Verification 'PATH_OVERLAP' '资料及报告应位于解包目录之外。'
        }
        if (-not [IO.Directory]::Exists([IO.Path]::GetDirectoryName($sandboxPath)) -or [IO.File]::Exists($sandboxPath)) {
            Stop-Verification 'SANDBOX_PATH' '请选择父目录已存在的新建或空资料目录。'
        }
        [void][IO.Directory]::CreateDirectory($sandboxPath)
        if (@(Get-ChildItem -LiteralPath $sandboxPath -Force).Count -ne 0) { Stop-Verification 'SANDBOX_NOT_EMPTY' '资料目录必须为空。' }
        if (-not [IO.Directory]::Exists([IO.Path]::GetDirectoryName($reportPath))) { Stop-Verification 'REPORT_PARENT' '报告父目录须已存在。' }
        if (-not [Environment]::UserInteractive -or [Threading.Thread]::CurrentThread.ApartmentState -ne 'MTA') {
            Stop-Verification 'UIA_BLOCKED' '请在交互式 Windows 桌面用 powershell.exe -Mta 运行。'
        }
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
        return [ordered]@{ initiallyEmpty = $true; pathWindowsOnly = $true; privateEnvironment = @($script:childEnvironment.Keys); fixtureValidated = $script:withFixture }
    }
    Invoke-Step 'launch' '从评审成品 EXE 无参数启动' { Start-App 'first' }
    Invoke-Step 'uia' '绑定本次成品主窗口' { Connect-Main }
    Invoke-Step 'first-home' '核对原小屋中的三位未配置伙伴' {
        $null = Wait-Evidence '独立评审档、客厅空态、首开模型引导与三位未配置伙伴' {
            if (-not (Has-Text '^独立评审档$') -or -not (Has-Text '^先为大肥鱼设置模型$') -or
                -not (Has-Text '^客厅里还没有人开口。')) { return }
            $empty = @(Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^查看.+的客厅状态，等待配置模型$' -All -Enabled)
            if ($empty.Count -ne $script:roles.Count) { return }
            foreach ($roleName in $script:roles) {
                $escaped = [regex]::Escape($roleName)
                if (-not ($empty | Where-Object { $_.Current.Name -ceq ('查看' + $roleName + '的客厅状态，等待配置模型') }) -or
                    -not (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name ('^和' + $escaped + '单独聊聊$') -Enabled)) { return }
            }
            return $true
        }
        $profile = Join-Path $script:childEnvironment.LOCALAPPDATA 'CoNestReview\profile'
        if (-not [IO.Directory]::Exists($profile)) { Stop-Verification 'PROFILE_MISSING' '未在私有 LOCALAPPDATA 中看到本轮新资料目录。' }
        return [ordered]@{ roles = $script:roles; unconfiguredRoles = $script:roles.Count; privateProfileCreated = $true }
    }
    Invoke-Step 'empty-model' '打开原角色私聊与独立模型设置并检查空态' {
        Press-Button '^和大肥鱼单独聊聊$'
        Wait-EmptyChat '大肥鱼'
        $send = Wait-Evidence '首开私聊的发送按钮' { Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^发送$' }
        if ($send.Current.IsEnabled) { Stop-Verification 'SEND_ENABLED' '无模型配置时私聊发送按钮应禁用。' }
        Open-Home
        Open-Model '大肥鱼'
        $base = Find-Edit '接口地址'
        $model = Find-Edit '文字模型'
        $key = Find-Edit 'API密钥'
        $ffmpeg = Find-Edit '本角色的FFmpeg程序路径'
        if (-not (Has-Text '^尚未保存配置$') -or -not (Has-Text '^还没有调用记录。') -or
            (Get-Value $base) -cne '' -or (Get-Value $model) -cne '' -or
            -not $key.Current.IsPassword -or -not $ffmpeg -or (Get-Value $ffmpeg) -cne '') {
            Stop-Verification 'MODEL_PRECONFIGURED' '首开模型状态或接口、模型、程序路径字段不符合空态。'
        }
        Press-Button '^回到私聊$'
        Wait-EmptyChat '大肥鱼'
        return [ordered]@{ role = '大肥鱼'; baseUrlEmpty = $true; modelEmpty = $true; passwordControlPresent = $true; ffmpegPathEmpty = $true; initialModelCalls = 0; sendEnabled = $false }
    }
    Invoke-Step 'pets-roundtrip' '打开独立桌面伙伴并回原角色私聊' {
        Open-Home
        Press-Button '^桌面伙伴$'
        $handle = Wait-Evidence '本次进程的桌面伙伴独立窗口' { Find-OwnedWindow '共栖 · 桌面伙伴' } 10000
        if ($handle -eq $script:app.mainHandle) { Stop-Verification 'PET_WINDOW' '桌面伙伴和主窗应是两个 HWND。' }
        $petsRoot = Connect-Window $handle
        $null = Wait-Evidence '原生桌面伙伴中的三位角色模型空态' {
            $buttons = @(Find-Ui -Scope $petsRoot -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^选择.+，等待配置模型' -All -Enabled)
            if ($buttons.Count -ne $script:roles.Count) { return }
            foreach ($roleName in $script:roles) {
                if (-not ($buttons | Where-Object { $_.Current.Name.StartsWith('选择' + $roleName + '，等待配置模型', [StringComparison]::Ordinal) })) { return }
            }
            return $true
        }
        $selectionPattern = Select-DesktopPartner '龙娘' $petsRoot
        Press-Button '^单独聊聊$' $petsRoot
        Wait-EmptyChat '龙娘'
        $null = Wait-Evidence '桌面伙伴回到同一角色的私聊' { Has-Text '^为龙娘保存自己的模型配置后' }
        Press-Button '^关闭桌面伙伴$' $petsRoot
        $null = Wait-Evidence '桌面伙伴窗口已收起' { -not (Find-OwnedWindow '共栖 · 桌面伙伴') }
        return [ordered]@{ roles = $script:roles; independentOwnedWindow = $true; petHwnd = ('0x{0:X}' -f $handle.ToInt64()); selectionPattern = $selectionPattern; returnedRole = '龙娘'; privateChatEmpty = $true }
    }
    if ($script:withFixture) {
        Invoke-Step 'fixture-config' '保存 GPT 妈妈的回环地址和无需密钥配置' {
            Open-Home
            Press-Button '^和GPT 妈妈单独聊聊$'
            Wait-EmptyChat $script:fixtureRole
            Open-Model $script:fixtureRole
            Set-Edit '接口地址' $BaseUrl
            Set-Edit '文字模型' $script:fixtureModel
            Select-NoKey
            Press-Button '^保存 GPT 妈妈 的设置$'
            $null = Wait-Evidence '角色模型设置已保存' { Has-Text '^已保存配置 v[1-9][0-9]*$' }
            $base = Find-Edit '接口地址'
            $model = Find-Edit '文字模型'
            $key = Find-Edit 'API密钥'
            if ((Get-Value $base) -cne $BaseUrl -or (Get-Value $model) -cne $script:fixtureModel -or $key.Current.IsEnabled) {
                Stop-Verification 'CONFIG_READBACK' '保存后的目标模型或无密钥方式与合成夹具不一致。'
            }
            Press-Button '^回到私聊$'
            Wait-EmptyChat $script:fixtureRole
            return [ordered]@{ role = $script:fixtureRole; model = $script:fixtureModel; auth = 'none'; loopbackConfigurationReadBack = $true }
        }
        Invoke-Step 'fixture-send' '手动发送固定虚构来信并核对回环回复' {
            Set-Edit '聊天内容' $script:fixtureMessage
            if (Has-Text ('^' + [regex]::Escape($script:fixtureMessage) + '$')) { Stop-Verification 'AUTO_SEND' '手动发送前已出现聊天记录。' }
            Press-Button '^发送$'
            Wait-FixtureMessages
        }
    }
    if ($HomeAway) {
        Invoke-Step 'away-leave' '在客厅标记离家并观察回家按钮' {
            Open-Home
            Press-Button '^我出门了$'
            $null = Wait-Evidence '首次启动中的「我回来了」' {
                Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^我回来了$' -Enabled
            }
            return [ordered]@{ invoked = '我出门了'; observed = '我回来了' }
        }
    }
    Invoke-Step 'close-first' '正常关闭首次启动的专属进程树' { Assert-NormalExit }
    if ($script:withFixture -or $HomeAway) {
        Invoke-Step 'relaunch' '用同一私有资料无参数重开成品' { Start-App 'reopen' }
        if ($HomeAway) {
            Invoke-Step 'away-resume' '重开后核对原离家状态仍在' {
                $null = Connect-Main
                $null = Wait-Evidence '重新启动后的「我回来了」' {
                    Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^我回来了$' -Enabled
                }
                return [ordered]@{ observed = '我回来了'; samePrivateProfile = $true }
            }
            Invoke-Step 'away-return' '确认回家并等待查看回顾入口' {
                Press-Button '^我回来了$'
                $null = Wait-Evidence '回家后显示「我出门了」和「查看回顾」' {
                    (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^我出门了$' -Enabled) -and
                        (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^查看回顾$' -Enabled)
                }
                return [ordered]@{ invoked = '我回来了'; observed = @('我出门了', '查看回顾') }
            }
            Invoke-Step 'away-review' '打开、核对并关闭已结束的离家回顾' {
                $activation = Open-AwayReview
                $review = Wait-Evidence '「你不在的这几天」对话框与大肥鱼的回顾' {
                    $candidate = Find-AwayReview
                    if ($candidate -and (Has-Text '^大肥鱼$' $candidate) -and
                        (Has-Text '^小屋模拟日常 · 小屋按北京时间记录。' $candidate)) { $candidate }
                }
                Press-Button '^关闭回顾$' $review
                $null = Wait-Evidence '回顾已经关闭并恢复客厅的回顾入口' {
                    -not (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^关闭回顾$') -and
                        (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^查看回顾$' -Enabled)
                }
                return [ordered]@{ invoked = '查看回顾'; dialog = '你不在的这几天'; activation = $activation; closedWith = '关闭回顾'; role = '大肥鱼'; shanghaiSimulationLabel = $true }
            }
        }
        if ($script:withFixture) {
            Invoke-Step 'fixture-readback' '重开后回原私聊核对已保存的来信与回复' {
                if (-not $HomeAway) { $null = Connect-Main }
                Press-Button '^和GPT 妈妈单独聊聊$'
                Wait-FixtureMessages
            }
        } else {
            foreach ($entry in @('fixture-config', 'fixture-send', 'fixture-readback')) {
                $script:steps.Add([ordered]@{ id = $entry; status = 'skipped'; reason = 'BASE_URL_NOT_SET' })
            }
        }
        Invoke-Step 'close-reopen' '正常关闭重开的专属进程树' { Assert-NormalExit }
    } else {
        foreach ($entry in @('fixture-config', 'fixture-send', 'relaunch', 'fixture-readback', 'close-reopen')) {
            $script:steps.Add([ordered]@{ id = $entry; status = 'skipped'; reason = 'BASE_URL_NOT_SET' })
        }
    }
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
$counts = [ordered]@{ passed = 0; failed = 0; blocked = 0; skipped = 0 }
foreach ($step in $script:steps) { $counts[$step.status]++ }
$result = [ordered]@{
    schemaVersion = 1; ok = ($exitCode -eq 0); status = $status; startedUtc = $startedUtc.ToString('o')
    endedUtc = [DateTime]::UtcNow.ToString('o'); elapsedMs = $total.ElapsedMilliseconds; exe = $exeIdentity
    automation = 'Windows UIAutomation'; launchArguments = @(); useShellExecute = $false; verifierNetworkRequests = 0
    fixtureEnabled = $script:withFixture; homeAwayEnabled = [bool]$HomeAway; counts = $counts; steps = $script:steps.ToArray(); processes = $script:launches.ToArray()
    failure = $failure; cleanupFailure = $cleanupFailure
}
$reportStream = [IO.File]::Open($reportPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
try {
    $writer = [IO.StreamWriter]::new($reportStream, [Text.UTF8Encoding]::new($false))
    try { $writer.WriteLine(($result | ConvertTo-Json -Depth 8)) } finally { $writer.Dispose() }
} finally { $reportStream.Dispose() }
Write-Host ('验收 {0}，通过 {1}，失败 {2}，受阻 {3}，跳过 {4}，耗时 {5} ms。报告 {6}' -f $status, $counts.passed, $counts.failed, $counts.blocked, $counts.skipped, $total.ElapsedMilliseconds, $reportPath)
if ($failure) { Write-Host ('{0}: {1}' -f $failure.code, $(if ($failure.Contains('detail')) { $failure.detail } else { '{0} 第 {1} 行' -f $failure.type, $failure.line })) }
exit $exitCode
