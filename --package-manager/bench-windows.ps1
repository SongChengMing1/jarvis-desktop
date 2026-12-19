param(
    [int]$SampleSeconds = 15,
    [int]$SoakMinutes = 0,
    [string]$OutFile = ''
)

$ErrorActionPreference = 'Stop'

function Find-HudRootProcess {
    $candidates = @('jarvis-desktop', 'JARVIS Desktop')
    foreach ($name in $candidates) {
        $proc = Get-Process -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $proc) { return $proc }
    }
    $fallback = Get-CimInstance Win32_Process |
        Where-Object { $_.Name -match 'jarvis[-_ ]desktop\.exe$' } |
        Select-Object -First 1
    if ($null -ne $fallback) {
        return Get-Process -Id $fallback.ProcessId -ErrorAction SilentlyContinue
    }
    return $null
}

function Get-HudTreePids {
    param([int]$RootPid, [array]$AllProcs)
    $children = @{}
    foreach ($p in $AllProcs) {
        $ppid = [int]$p.ParentProcessId
        if (-not $children.ContainsKey($ppid)) {
            $children[$ppid] = New-Object System.Collections.Generic.List[int]
        }
        $children[$ppid].Add([int]$p.ProcessId)
    }
    $visited = New-Object 'System.Collections.Generic.HashSet[int]'
    $queue = New-Object 'System.Collections.Generic.Queue[int]'
    [void]$visited.Add($RootPid)
    $queue.Enqueue($RootPid)
    $result = New-Object System.Collections.Generic.List[int]
    while ($queue.Count -gt 0) {
        $curr = $queue.Dequeue()
        $result.Add($curr)
        if ($children.ContainsKey($curr)) {
            foreach ($child in $children[$curr]) {
                if ($visited.Add($child)) { $queue.Enqueue($child) }
            }
        }
    }
    return ,$result
}

function Get-HudGpuPercent {
    param([System.Collections.Generic.HashSet[int]]$PidSet)
    try {
        $counter = Get-Counter '\GPU Engine(pid_*)\Utilization Percentage' -ErrorAction Stop
    } catch {
        return $null
    }
    $engineSums = @{}
    foreach ($s in $counter.CounterSamples) {
        if ($s.InstanceName -match 'pid_(\d+)_.*_eng_(\d+)_engtype_([^_]+)') {
            $pidVal = [int]$Matches[1]
            if (-not $PidSet.Contains($pidVal)) { continue }
            $engKey = "$($Matches[2])_$($Matches[3])"
            if (-not $engineSums.ContainsKey($engKey)) { $engineSums[$engKey] = 0.0 }
            $engineSums[$engKey] += [double]$s.CookedValue
        }
    }
    $peak = 0.0
    foreach ($v in $engineSums.Values) {
        if ($v -gt $peak) { $peak = $v }
    }
    return [Math]::Min(100.0, [Math]::Round($peak, 2))
}

function Get-ProcessRole {
    param([int]$ProcId, [int]$RootPid, [string]$CmdLine)
    if ($ProcId -eq $RootPid) { return 'Host' }
    if ($CmdLine -match '--type=gpu-process') { return 'GPU' }
    if ($CmdLine -match '--type=renderer') { return 'Renderer' }
    if ($CmdLine -match '--type=utility') { return 'Utility' }
    return 'Browser'
}

function Measure-HudScenario {
    param(
        [string]$Label,
        [int]$RootPid,
        [int]$Seconds,
        [int]$LogicalCpus
    )
    Write-Host "`n[$Label] 正在采样 $Seconds 秒，请保持窗口状态不变..." -ForegroundColor Cyan
    $prevTicks = @{}
    $prevTime = $null
    $cpuSamples = New-Object System.Collections.Generic.List[double]
    $gpuSamples = New-Object System.Collections.Generic.List[double]
    $wsSamples = New-Object System.Collections.Generic.List[double]
    $privSamples = New-Object System.Collections.Generic.List[double]
    $roleWs = @{}
    $lastProcCount = 0

    for ($i = 0; $i -le $Seconds; $i++) {
        $now = [DateTime]::UtcNow
        $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, WorkingSetSize, PrivatePageCount, KernelModeTime, UserModeTime, CommandLine
        $pids = Get-HudTreePids -RootPid $RootPid -AllProcs $all
        $pidSet = New-Object 'System.Collections.Generic.HashSet[int]'
        foreach ($id in $pids) { [void]$pidSet.Add($id) }

        $currTicks = @{}
        $totalWs = [double]0
        $totalPriv = [double]0
        $deltaTicks = [double]0
        $currRoleWs = @{}
        $count = 0

        foreach ($p in $all) {
            $id = [int]$p.ProcessId
            if (-not $pidSet.Contains($id)) { continue }
            $count++
            $wsMb = [double]$p.WorkingSetSize / 1MB
            $privMb = [double]$p.PrivatePageCount / 1MB
            $totalWs += $wsMb
            $totalPriv += $privMb
            $role = Get-ProcessRole -ProcId $id -RootPid $RootPid -CmdLine ([string]$p.CommandLine)
            if (-not $currRoleWs.ContainsKey($role)) { $currRoleWs[$role] = 0.0 }
            $currRoleWs[$role] += $wsMb

            $ticks = [double]$p.KernelModeTime + [double]$p.UserModeTime
            $currTicks[$id] = $ticks
            if ($null -ne $prevTime -and $prevTicks.ContainsKey($id)) {
                $d = $ticks - [double]$prevTicks[$id]
                if ($d -gt 0) { $deltaTicks += $d }
            }
        }

        if ($null -ne $prevTime) {
            $wall100ns = ($now - $prevTime).TotalMilliseconds * 10000.0
            if ($wall100ns -gt 0) {
                $cpuPct = [Math]::Min(100.0, [Math]::Round(100.0 * $deltaTicks / ($wall100ns * $LogicalCpus), 2))
                $cpuSamples.Add($cpuPct)
            }
            $wsSamples.Add([Math]::Round($totalWs, 1))
            $privSamples.Add([Math]::Round($totalPriv, 1))
            $gpuPct = Get-HudGpuPercent -PidSet $pidSet
            if ($null -ne $gpuPct) { $gpuSamples.Add($gpuPct) }
            $roleWs = $currRoleWs
            $lastProcCount = $count
        }

        $prevTicks = $currTicks
        $prevTime = $now
        if ($i -lt $Seconds) { Start-Sleep -Seconds 1 }
    }

    $avg = { param($list) if ($list.Count -eq 0) { $null } else { [Math]::Round(($list | Measure-Object -Average).Average, 2) } }
    $max = { param($list) if ($list.Count -eq 0) { $null } else { [Math]::Round(($list | Measure-Object -Maximum).Maximum, 2) } }

    return [PSCustomObject]@{
        Scenario      = $Label
        Processes     = $lastProcCount
        CpuAvg        = & $avg $cpuSamples
        CpuMax        = & $max $cpuSamples
        GpuAvg        = & $avg $gpuSamples
        GpuMax        = & $max $gpuSamples
        WsAvgMb       = & $avg $wsSamples
        WsMaxMb       = & $max $wsSamples
        PrivAvgMb     = & $avg $privSamples
        RoleBreakdown = ($roleWs.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Key) $([Math]::Round($_.Value, 1))MB" }) -join ' / '
    }
}

$root = Find-HudRootProcess
if ($null -eq $root) {
    Write-Error '未检测到运行中的 JARVIS Desktop HUD 进程，请先启动 HUD 后再执行本脚本。'
    exit 1
}

$cpuInfo = Get-CimInstance Win32_Processor | Select-Object -First 1
$gpuInfo = Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name } | Select-Object -Unique
$osInfo = Get-CimInstance Win32_OperatingSystem
$csInfo = Get-CimInstance Win32_ComputerSystem
$logicalCpus = [Math]::Max(1, [int]$csInfo.NumberOfLogicalProcessors)

Add-Type -AssemblyName System.Windows.Forms
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

$header = @(
    '# JARVIS Desktop HUD 实机性能基准报告',
    '',
    "- **采集时间**：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')",
    "- **宿主 PID**：$($root.Id) ($($root.ProcessName))",
    "- **系统**：$($osInfo.Caption) ($($osInfo.Version))",
    "- **CPU**：$($cpuInfo.Name.Trim())（$logicalCpus 逻辑核）",
    "- **GPU**：$($gpuInfo -join ' / ')",
    "- **主屏分辨率**：$($screen.Width)x$($screen.Height)",
    "- **每场景采样**：$SampleSeconds 秒",
    ''
)

Write-Host ($header -join "`n") -ForegroundColor Green
$results = New-Object System.Collections.Generic.List[object]

[void](Read-Host '1/3 [Active 桌面可见] 请执行 Win+D 或最小化其他窗口使 HUD 完全可见，然后按回车开始采样')
$results.Add((Measure-HudScenario -Label 'Active (桌面可见)' -RootPid $root.Id -Seconds $SampleSeconds -LogicalCpus $logicalCpus))

[void](Read-Host '2/3 [Throttled 半遮挡后台] 请在桌面打开一个非最大化窗口遮挡约一半 HUD 并保持该窗口焦点，然后按回车开始采样')
$results.Add((Measure-HudScenario -Label 'Throttled (半遮挡后台)' -RootPid $root.Id -Seconds $SampleSeconds -LogicalCpus $logicalCpus))

[void](Read-Host '3/3 [Paused 全屏/最大化覆盖] 请将浏览器或 VS Code 最大化/全屏完全覆盖 HUD，然后按回车开始采样')
$results.Add((Measure-HudScenario -Label 'Paused (全屏覆盖)' -RootPid $root.Id -Seconds $SampleSeconds -LogicalCpus $logicalCpus))

if ($SoakMinutes -gt 0) {
    $soakSeconds = $SoakMinutes * 60
    [void](Read-Host "附加项 [Soak 长稳测试] 保持当前状态持续采样 $SoakMinutes 分钟，按回车开始")
    $results.Add((Measure-HudScenario -Label "Soak (${SoakMinutes}min)" -RootPid $root.Id -Seconds $soakSeconds -LogicalCpus $logicalCpus))
}

$active = $results[0]
$paused = $results[2]
$checks = @(
    "- Active CPU ≤ 2.5%：$(if ($active.CpuAvg -le 2.5) { 'PASS' } else { 'FAIL' })（实测 $($active.CpuAvg)%）",
    "- Active 内存 ≤ 220 MB：$(if ($active.WsAvgMb -le 220) { 'PASS' } else { 'FAIL' })（实测 $($active.WsAvgMb) MB）",
    "- Paused CPU ≤ 0.2%：$(if ($paused.CpuAvg -le 0.2) { 'PASS' } else { 'FAIL' })（实测 $($paused.CpuAvg)%）",
    "- Paused GPU 0%：$(if ($null -eq $paused.GpuAvg) { 'N/A（计数器不可用）' } elseif ($paused.GpuAvg -le 0.05) { 'PASS' } else { 'FAIL' })（实测 $($paused.GpuAvg)%）"
)

$table = @(
    '| 场景 | 进程数 | CPU 均值/峰值 | GPU 均值/峰值 | 工作集均值/峰值 (MB) | 私有提交 (MB) | 进程明细 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |'
)
foreach ($r in $results) {
    $gpuStr = if ($null -eq $r.GpuAvg) { 'N/A' } else { "$($r.GpuAvg)% / $($r.GpuMax)%" }
    $table += "| $($r.Scenario) | $($r.Processes) | $($r.CpuAvg)% / $($r.CpuMax)% | $gpuStr | $($r.WsAvgMb) / $($r.WsMaxMb) | $($r.PrivAvgMb) | $($r.RoleBreakdown) |"
}

$report = @($header + $table + @('', '## 预算判定', '') + $checks) -join "`n"
Write-Host "`n$report"

if ($OutFile) {
    Set-Content -LiteralPath $OutFile -Value $report -Encoding UTF8
    Write-Host "`n报告已写入：$OutFile" -ForegroundColor Green
}
