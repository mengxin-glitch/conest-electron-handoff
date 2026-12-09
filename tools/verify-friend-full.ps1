#requires -Version 5.1
<#
.SYNOPSIS
从解包后的朋友测试版 EXE 无参数启动，作独立 Windows UIAutomation 核验。
.DESCRIPTION
通常用 check-friend-full.py 执行：它创建新解包、空资料、随机端口 127.0.0.1 夹具及只读数据库核对。
仅访问本轮 HWND，禁用继承的用户资料、代理和模型环境。退出码 0=通过、1=失败、2=交互桌面受阻。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Exe,
    [Parameter(Mandatory)][string]$Sandbox,
    [Parameter(Mandatory)][string]$Report,
    [Parameter(Mandatory)][string]$BaseUrl,
    [switch]$Standalone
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
    if ('CoNestFriendFullVerify.OwnedJob' -as [type]) { return }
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

namespace CoNestFriendFullVerify {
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
    $handle = [CoNestFriendFullVerify.OwnedJob]::FindWindow($script:app.process, $Title)
    if ($handle -ne [IntPtr]::Zero) { return $handle }
}

function Start-App([string]$Phase) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $run = [ordered]@{ phase = $Phase; pid = $null; hwnd = $null; openedMs = $null; closePosted = $false; gracefulExit = $false; jobEmpty = $false; exitCode = $null; closeElapsedMs = $null }
    $script:launches.Add($run)
    $script:app = [pscustomobject]@{ process = $null; job = [CoNestFriendFullVerify.OwnedJob]::new(); mainHandle = [IntPtr]::Zero; record = $run }
    [string[]]$environment = @($script:childEnvironment.GetEnumerator() | ForEach-Object { '{0}={1}' -f $_.Key, $_.Value })
    $script:app.process = $script:app.job.Start($script:exeFile.FullName, $script:exeFile.DirectoryName, $environment)
    $run.pid = $script:app.process.Id
    $handle = Wait-Evidence '本次启动的共栖朋友测试版主窗口' {
        if ($Standalone) { return Find-OwnedWindow '共栖' }
        $found = Find-OwnedWindow '共栖 · 朋友版'
        if ($found) { return $found }
        Find-OwnedWindow '共栖 · 朋友测试版'
    } 15000 'WINDOW_TIMEOUT'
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
            $run.closePosted = [CoNestFriendFullVerify.OwnedJob]::CloseWindow($process.Id, $owned.mainHandle)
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
    if (-not [CoNestFriendFullVerify.OwnedJob]::OwnsWindow($pidOwned, $Handle)) {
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
    $null = Wait-Evidence '主窗中的网页与客厅导航' {
        # A Chromium accessibility tree can attach after the native HWND exists.
        # Acquire the current automation root on each bounded readiness probe.
        $script:mainRoot = Connect-Window $script:app.mainHandle
        (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Document)) -and
            (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name $script:homeNavigationPattern -Enabled)
    } 12000 'UIA_BLOCKED'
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


function Has-Text([string]$Name, $Scope) {
    return $null -ne (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Text) -Name $Name -Scope $Scope)
}

function Find-Edit([string]$Name) {
    $exact = '\A' + [regex]::Escape($Name) + '\z'
    $edit = Find-Ui -Kind ([System.Windows.Automation.ControlType]::Edit) -Name $exact
    if ($edit) { return $edit }
    # Chromium exposes text inputs with a datalist as editable ComboBox controls.
    $combo = Find-Ui -Kind ([System.Windows.Automation.ControlType]::ComboBox) -Name $exact
    if ($combo) {
        $child = Find-Ui -Scope $combo -Kind ([System.Windows.Automation.ControlType]::Edit)
        if ($child) { return $child }
        $pattern = $null
        if ($combo.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { return $combo }
    }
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

function Has-Name([string]$Name, $Scope) {
    $null -ne (Find-Ui -Name $Name -Scope $Scope)
}

function Open-Home {
    Press-Button $script:homeNavigationPattern
    $null = Wait-Evidence '朋友版首页「跟他说话」' {
        Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name $script:homeTalkPattern -Enabled
    }
}

function Original-ChatVisible {
    return (Has-Name $script:privateHeadingPattern) -and (Find-Edit '聊天内容') -and
        (Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^发送$')
}

function Wait-OriginalChat {
    $null = Wait-Evidence '大肥鱼的原私聊和输入框' { Original-ChatVisible }
}

function Open-OriginalChat {
    $cta = if ($Standalone -and $script:app.record.phase -eq 'reopen') { '^继续聊天$' } else { $script:homeTalkPattern }
    Press-Button $cta
    if ($Standalone) {
        # InvokePattern may land on a detached element during the first paint.
        # Only retry this navigation, while the same home control is still visible.
        $retryAfter = [Diagnostics.Stopwatch]::StartNew()
        $null = Wait-Evidence '从客厅打开原私聊' {
            if (Original-ChatVisible) { return $true }
            if ($retryAfter.ElapsedMilliseconds -ge 600) {
                $current = Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name $cta -Enabled
                if ($current) {
                    $pattern = $null
                    if ($current.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
                }
                $retryAfter.Restart()
            }
        }
    } else { Wait-OriginalChat }
}

function Wait-ChatLine([string]$LineRegex) {
    $null = Wait-Evidence '已在原私聊显示合成消息' { Has-Text $LineRegex } 20000 'CHAT_TIMEOUT'
}

function Send-TestLine([string]$Line) {
    Set-Edit '聊天内容' $Line
    $name = '\A' + [regex]::Escape($Line) + '\z'
    if (Has-Text $name) { Stop-Verification 'AUTO_SEND' '手动发送前已经显示本轮来信。' }
    Press-Button '^发送$'
    Wait-ChatLine $name
}

function Test-MemorySource {
    $name = '\A' + [regex]::Escape($script:localLetter) + '\z'
    Press-Button '^记忆书架$'
    Wait-ChatLine $name
    Press-Button '^查看来源$'
    $source = Wait-Evidence '记忆书架的来源原文弹层' {
        foreach ($candidate in @(Find-Ui -Name '^来源原文$' -All)) {
            if (Find-Ui -Name '^关闭$' -Kind ([System.Windows.Automation.ControlType]::Button) -Scope $candidate -Enabled) { return $candidate }
        }
    } 5000
    $null = Wait-Evidence '来源弹层显示同一条原始来信' { Has-Text $name $source }
    Press-Button '^关闭$' $source
    return [ordered]@{ originalQuoteMatches=$true; role='大肥鱼' }
}

function Save-LocalMemory {
    $name = '\A' + [regex]::Escape($script:localLetter) + '\z'
    if ($Standalone) {
        # At this point the clean fixture has sent exactly one user message.
        # Chromium can flatten the message wrapper, so use the first disclosure
        # in document order and verify the prefilled text before saving.
        $menu = Wait-Evidence '本轮首条来信的消息选项' { Find-Ui -Name '^消息选项$' -Enabled }
        $null = Activate-UiElement $menu
        Press-Button '^记住这件事$'
    } else {
        $button = Wait-Evidence '第一条原私聊来信所属的记住按钮' {
            $node = Find-Ui -Name $name -Kind ([System.Windows.Automation.ControlType]::Text)
            if ($node) {
                $tree = [System.Windows.Automation.TreeWalker]::RawViewWalker
                for ($depth=0; $node -and $depth -lt 5; $depth++) {
                    $buttonInMessage = @(Find-Ui -Name '^记住这件事$' -Kind ([System.Windows.Automation.ControlType]::Button) -Scope $node -Enabled -All)
                    if ($buttonInMessage.Count -eq 1) { return $buttonInMessage[0] }
                    if ($buttonInMessage.Count -gt 1) { return }
                    $node = $tree.GetParent($node)
                }
            }
        }
        $null = Activate-UiElement $button
    }
    $null = Wait-Evidence '对话原话已随记忆表单打开' {
        $edit = Find-Edit '记忆内容'
        $edit -and (Get-Value $edit) -ceq $script:localLetter
    }
    Press-Button '^保存$'
    $null = Wait-Evidence '关闭保存记忆表单' { -not (Find-Edit '记忆内容') }
    Test-MemorySource
}

function Open-ModelSettings {
    if ($Standalone) { Press-Button '^设置$' }
    $null = Wait-Evidence '模型设置入口' {
        Find-Ui -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^模型设置$' -Enabled
    }
    Press-Button '^模型设置$'
    $null = Wait-Evidence '同一角色的接口地址、文字模型和认证方式' {
        (Has-Text '^大肥鱼的模型设置$') -and (Find-Edit '接口地址') -and (Find-Edit '文字模型') -and (Find-Edit 'API密钥')
    }
}

function Set-AnonymousModel {
    Open-ModelSettings
    # 用固定无密钥夹具，不读取或输入任何凭据，也不依赖模型列表是否刷新。
    Set-Edit '接口地址' $BaseUrl
    Set-Edit '文字模型' $script:model
    # 手填新地址离开本机示例时，界面先恢复需认证默认值。
    if ((Find-Edit 'API密钥').Current.IsEnabled) { Select-NoKey }
    Press-Button '^保存\s*大肥鱼\s*的设置$'
    $null = Wait-Evidence '大肥鱼的本机回环配置已保存' {
        (Has-Text '^已保存配置 v[1-9][0-9]*$') -and (Find-Edit '文字模型')
    }
    if ((Get-Value (Find-Edit '接口地址')) -cne $BaseUrl -or
        (Get-Value (Find-Edit '文字模型')) -cne $script:model -or
        (Find-Edit 'API密钥').Current.IsEnabled) {
        Stop-Verification 'CONFIG_READBACK' '保存后回读的模型地址、模型名或认证方式不一致。'
    }
    Press-Button '^回到私聊$'
    Wait-OriginalChat
    return [ordered]@{ role='大肥鱼'; endpoint=$BaseUrl; model=$script:model; auth='none'; sameChatEntry=$true }
}

function Activate-UiElement($Element) {
    $pattern = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
        if ($pattern.Current.ExpandCollapseState -ne [System.Windows.Automation.ExpandCollapseState]::Expanded) { $pattern.Expand() }
        return 'ExpandCollapsePattern'
    }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        if ($pattern.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) { $pattern.Toggle() }
        return 'TogglePattern'
    }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        if (-not $pattern.Current.IsSelected) { $pattern.Select() }
        return 'SelectionItemPattern'
    }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
        return 'InvokePattern'
    }
    Stop-Verification 'UIA_BLOCKED' '折叠区或角色控件缺少受支持的 UIA 操作模式。'
}

function Verify-DesktopPartner {
    Open-Home
    $tools = Find-Ui -Name '^桌宠与工具$' -Enabled
    if ($tools) { $null = Activate-UiElement $tools }
    if (-not $tools -and -not (Has-Name '^打开桌面伙伴$')) {
        return [ordered]@{ advertised=$false; reason='首页未显示桌宠工具或独立桌面伙伴入口' }
    }
    Press-Button '^打开桌面伙伴$'
    $handle = Wait-Evidence '本进程的独立桌面伙伴窗口' { Find-OwnedWindow '共栖 · 桌面伙伴' } 10000 'DESKTOP_WINDOW_TIMEOUT'
    if ($handle -eq $script:app.mainHandle) { Stop-Verification 'DESKTOP_WINDOW' '桌面伙伴没有独立窗口。' }
    $root = Connect-Window $handle
    $fish = Wait-Evidence '桌面伙伴中的大肥鱼' {
        Find-Ui -Scope $root -Kind ([System.Windows.Automation.ControlType]::Button) -Name '^选择大肥鱼(?:，|$)' -Enabled
    }
    $activation = Activate-UiElement $fish
    Press-Button '^单独聊聊$' $root
    Wait-OriginalChat
    Wait-ChatLine ('\A'+[regex]::Escape($script:localLetter)+'\z')
    $owned = Find-OwnedWindow '共栖 · 桌面伙伴'
    if ($owned) {
        Press-Button '^关闭桌面伙伴$' (Connect-Window $owned)
        $null = Wait-Evidence '桌面伙伴已收起' { -not (Find-OwnedWindow '共栖 · 桌面伙伴') }
    }
    return [ordered]@{ advertised=$true; independentOwnedWindow=$true; hwnd=('0x{0:X}' -f $handle.ToInt64()); selection=$activation; sameChatHistory=$true }
}

function Get-SceneDiagnostics {
    if ($null -eq $script:app -or $null -eq $script:app.process -or $script:app.process.HasExited -or $null -eq $script:mainRoot) { return @() }
    try {
        return @(Find-Ui -Name '本机示例|模型设置|聊天内容|跟他说话|桌宠|桌面伙伴|^发送$|^家庭客厅$|接口地址|文字模型|认证方式|API密钥|无需密钥|保存配置|回到私聊|查看原私聊|资料待核对|当前为查阅' -All |
            Select-Object -First 30 | ForEach-Object {
                $c = $_.Current
                $text = [string]$c.Name
                if ($text.Length -gt 220) { $text = $text.Substring(0,220) }
                [ordered]@{ name=$text; control=$c.ControlType.ProgrammaticName; enabled=$c.IsEnabled }
            })
    } catch { return @() }
}

$reportPath = Resolve-EPath $Report
if (Test-Path -LiteralPath $reportPath) { Stop-Verification 'REPORT_EXISTS' '指定的报告已存在，请另用新路径。' }
if (-not [IO.Directory]::Exists([IO.Path]::GetDirectoryName($reportPath))) { Stop-Verification 'REPORT_PARENT' '报告父目录必须先存在。' }
$script:steps = [Collections.Generic.List[object]]::new()
$script:launches = [Collections.Generic.List[object]]::new()
$script:app = $null
$script:mainRoot = $null
$script:exeIdentity = $null
$script:model = 'friend-loopback-fixture'
$script:localLetter = '朋友版验收：桌上放着一盏测试纸灯。'
$script:httpLetter = '朋友版验收：现在请用回环模型回一声纸灯。'
$script:httpReply = '本机 HTTP 夹具收到：纸灯还在桌上。'
$script:localReplyRegex = '^（本机示例）'
$script:packageDirectory = if ($Standalone) { 'CoNest' } else { 'CoNest-Friends' }
$script:entryFilename = if ($Standalone) { 'CoNest.exe' } else { '共栖朋友测试版.exe' }
$script:profileRoot = if ($Standalone) { 'CoNest' } else { 'CoNestFriendTest' }
$script:homeNavigationPattern = if ($Standalone) { '^客厅$' } else { '^家庭客厅$' }
$script:homeTalkPattern = if ($Standalone) { '^(进入私聊|继续聊天)$' } else { '^跟他说话$' }
$script:privateHeadingPattern = if ($Standalone) { '^大肥鱼\s*·\s*私聊$' } else { '^和大肥鱼单独聊聊$' }
$started = [DateTime]::UtcNow
$timer = [Diagnostics.Stopwatch]::StartNew()
$failure = $null
$cleanupFailure = $null
$diagnostics = @()
$exitCode = 1

try {
    Invoke-Step 'prepare' '核对已解包成品、回环地址与空白资料根' {
        $parsed = [regex]::Match($BaseUrl, '\Ahttp://127\.0\.0\.1:(?<port>[1-9][0-9]{0,4})/v1\z')
        if (-not $parsed.Success -or [int]$parsed.Groups['port'].Value -gt 65535) { Stop-Verification 'BASE_URL_INVALID' '只测试 127.0.0.1 随机端口下的 /v1。' }
        $exePath = Resolve-EPath $Exe
        $sandboxPath = Resolve-EPath $Sandbox
        $script:exeFile = Get-Item -LiteralPath $exePath
        if ($script:exeFile.PSIsContainer -or $script:exeFile.Name -cne $script:entryFilename -or
            $script:exeFile.Directory.Name -cne $script:packageDirectory) {
            Stop-Verification 'EXE_INVALID' ('请选择重新解包的 '+$script:packageDirectory+'\'+$script:entryFilename+'。')
        }
        $package = $script:exeFile.DirectoryName
        if ($sandboxPath.Equals($package,[StringComparison]::OrdinalIgnoreCase) -or
            $sandboxPath.StartsWith($package+'\',[StringComparison]::OrdinalIgnoreCase) -or
            $package.StartsWith($sandboxPath+'\',[StringComparison]::OrdinalIgnoreCase) -or
            $reportPath.StartsWith($package+'\',[StringComparison]::OrdinalIgnoreCase) -or
            $reportPath.StartsWith($sandboxPath+'\',[StringComparison]::OrdinalIgnoreCase)) {
            Stop-Verification 'PATH_OVERLAP' '解压目录、隔离资料和报告必须相互分开。'
        }
        if (-not [IO.Directory]::Exists($sandboxPath) -or @(Get-ChildItem -LiteralPath $sandboxPath -Force).Count -ne 0) {
            Stop-Verification 'SANDBOX_NOT_EMPTY' '请选择预先新建的独立空目录。'
        }
        if (-not [Environment]::UserInteractive -or [Threading.Thread]::CurrentThread.ApartmentState -ne 'MTA') {
            Stop-Verification 'UIA_BLOCKED' '需在交互式桌面运行 Windows PowerShell 5.1 -Mta。'
        }
        $windows = [Environment]::GetFolderPath([Environment+SpecialFolder]::Windows)
        $system32 = Join-Path $windows 'System32'
        $script:childEnvironment = [ordered]@{ SystemRoot=$windows; WINDIR=$windows; ComSpec=(Join-Path $system32 'cmd.exe'); PATH="$system32;$windows" }
        foreach ($name in 'APPDATA','LOCALAPPDATA','TEMP','USERPROFILE') {
            $script:childEnvironment[$name] = [IO.Directory]::CreateDirectory((Join-Path $sandboxPath $name)).FullName
        }
        $script:childEnvironment['TMP'] = $script:childEnvironment.TEMP
        $script:childEnvironment['HOME'] = $script:childEnvironment.USERPROFILE
        $script:childEnvironment['HOMEDRIVE'] = 'E:'
        $script:childEnvironment['HOMEPATH'] = $script:childEnvironment.USERPROFILE.Substring(2)
        $script:exeIdentity = [ordered]@{ name=$script:exeFile.Name; bytes=$script:exeFile.Length; sha256=(Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash }
        Initialize-OwnedJob
        return [ordered]@{ initiallyEmpty=$true; profileRelative=('LOCALAPPDATA/'+$script:profileRoot+'/profile'); environmentKeys=@($script:childEnvironment.Keys); inheritedUserEnvironment=$false }
    }
    Invoke-Step 'launch' '从朋友版 EXE 无参数启动' { Start-App 'first' }
    Invoke-Step 'uia' '绑定本次成品主窗口' { Connect-Main }
    Invoke-Step 'home-to-private' '从首页进入大肥鱼原私聊' {
        Open-OriginalChat
        $profile = Join-Path $script:childEnvironment.LOCALAPPDATA ($script:profileRoot+'\profile\library\life.sqlite')
        if (-not [IO.File]::Exists($profile)) { Stop-Verification 'PROFILE_MISSING' '未在新建的私有 LOCALAPPDATA 看到朋友版资料。' }
        $null = Wait-Evidence '本机示例模式提示' { Has-Name '本机示例' }
        return [ordered]@{ homeAction=$script:homeTalkPattern; role='大肥鱼'; isolatedDatabaseCreated=$true }
    }
    Invoke-Step 'local-chat' '手动发送一句，收到本机示例回复' {
        Send-TestLine $script:localLetter
        Wait-ChatLine $script:localReplyRegex
        return [ordered]@{ localSampleMarker=$true; inputVisible=$true }
    }
    Invoke-Step 'save-memory' '将本轮原私聊来信存入记忆书架，并核对来源' { Save-LocalMemory }
    Invoke-Step 'desktop-partner' '检查桌宠工具及桌面伙伴往返' {
        $evidence = Verify-DesktopPartner
        if ($Standalone -and -not $evidence.advertised) { Stop-Verification 'DESKTOP_ENTRY' '独立版缺少桌面伙伴入口。' }
        $evidence
    }
    if ($Standalone) {
        Invoke-Step 'local-settings' '查看独立版的本机模型设置并回到同一私聊' {
            Open-ModelSettings
            if (-not (Has-Name '^当前：本机示例$')) { Stop-Verification 'MODEL_MODE' '试用档没有使用本机示例。' }
            Press-Button '^回到私聊$'
            Wait-OriginalChat
            return [ordered]@{ localSample=$true; sameChatEntry=$true }
        }
    } else {
        Invoke-Step 'loopback-config' '经设置为同一角色保存本机回环模型' { Set-AnonymousModel }
        Invoke-Step 'loopback-chat' '手动发送第二句话并看到 HTTP 夹具回复' {
            Send-TestLine $script:httpLetter
            Wait-ChatLine ('\A'+[regex]::Escape($script:httpReply)+'\z')
            Wait-ChatLine ('\A'+[regex]::Escape($script:localLetter)+'\z')
            return [ordered]@{ httpReplyVisible=$true; localHistoryRetained=$true }
        }
    }
    Invoke-Step 'close-first' '正常关闭本轮成品及专属进程树' { Assert-NormalExit }
    Invoke-Step 'relaunch' '沿用同一独立资料重开' { Start-App 'reopen' }
    Invoke-Step 'reopen-uia' '绑定重开后的成品主窗口' { Connect-Main }
    Invoke-Step 'reopen-readback' '从同一首页重进原私聊，核对两轮来信与回复及模型设置' {
        Open-OriginalChat
        Wait-ChatLine ('\A'+[regex]::Escape($script:localLetter)+'\z')
        Wait-ChatLine $script:localReplyRegex
        if ($Standalone) {
            return [ordered]@{ role='大肥鱼'; persistedLocalTurn=$true }
        }
        Wait-ChatLine ('\A'+[regex]::Escape($script:httpLetter)+'\z')
        Wait-ChatLine ('\A'+[regex]::Escape($script:httpReply)+'\z')
        Open-ModelSettings
        if ((Get-Value (Find-Edit '接口地址')) -cne $BaseUrl -or
            (Get-Value (Find-Edit '文字模型')) -cne $script:model -or
            (Find-Edit 'API密钥').Current.IsEnabled) {
            Stop-Verification 'CONFIG_REOPEN' '重开后没有保留同一位角色的回环模型及免密配置。'
        }
        return [ordered]@{ role='大肥鱼'; persistedTwoTurns=$true; savedEndpointAndModel=$true }
    }
    Invoke-Step 'reopen-memory-source' '重开后经记忆书架复核原话出处' { Test-MemorySource }
    Invoke-Step 'close-reopen' '正常关闭重开的专属进程树' { Assert-NormalExit }
    $exitCode=0
} catch {
    $failure=Get-Failure $_
    $diagnostics=@(Get-SceneDiagnostics)
    if ($failure.code -eq 'UIA_BLOCKED') { $exitCode=2 }
} finally {
    if ($null -ne $script:app) {
        try { $null=Close-App } catch { $cleanupFailure=Get-Failure $_ }
    }
}

$status = switch ($exitCode) { 0 {'passed'} 2 {'blocked'} default {'failed'} }
$counts = [ordered]@{ passed=0; failed=0; blocked=0 }
foreach ($step in $script:steps) { $counts[$step.status]++ }
$reportResult = [ordered]@{
    schemaVersion=1; ok=($exitCode -eq 0); status=$status; startedUtc=$started.ToString('o');
    endedUtc=[DateTime]::UtcNow.ToString('o'); elapsedMs=$timer.ElapsedMilliseconds; exe=$script:exeIdentity;
    automation='Windows UIAutomation'; launchArguments=@(); endpoint=$BaseUrl;
    counts=$counts; steps=$script:steps.ToArray(); processes=$script:launches.ToArray(); failure=$failure;
    ownedUiDiagnostics=$diagnostics; cleanupFailure=$cleanupFailure
}
$stream=[IO.File]::Open($reportPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
try {
    $writer=[IO.StreamWriter]::new($stream,[Text.UTF8Encoding]::new($false))
    try { $writer.WriteLine(($reportResult|ConvertTo-Json -Depth 10)) } finally { $writer.Dispose() }
} finally { $stream.Dispose() }
Write-Host ('朋友版实窗：{0}；通过 {1}，失败 {2}，受阻 {3}。报告：{4}' -f $status,$counts.passed,$counts.failed,$counts.blocked,$reportPath)
if ($failure) { Write-Host ($failure|ConvertTo-Json -Compress) }
exit $exitCode
