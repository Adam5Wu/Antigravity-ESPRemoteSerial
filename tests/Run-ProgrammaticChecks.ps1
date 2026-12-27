#Requires -Version 5.1
<#
.SYNOPSIS
    Master non-elevated programmatic test and static-check runner for Antigravity-ESPRemoteSerial.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [Parameter(Mandatory = $false)]
    [string[]]$Only = @(),

    [Parameter(Mandatory = $false)]
    [Alias('Serial')]
    [switch]$Sequential,

    [Parameter(Mandatory = $false)]
    [ValidateSet('shuffle', 'reverse', 'canonical')]
    [string]$Order = 'shuffle',

    [Parameter(Mandatory = $false)]
    [Nullable[int]]$OrderSeed = $null,

    [Parameter(Mandatory = $false)]
    [switch]$NoRamTemp,

    [Parameter(Mandatory = $false)]
    [string]$JsonReport = '',

    [Parameter(Mandatory = $false)]
    [switch]$QuietPass,

    [Parameter(Mandatory = $false)]
    [switch]$CiOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Warning 'Run-ProgrammaticChecks.ps1 is designed to run non-elevated; running elevated is unnecessary.'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$envResolversPath = Join-Path $repoRoot 'shared\ps\TestEnvResolvers.ps1'
if (-not [System.IO.File]::Exists($envResolversPath)) {
    throw "Missing shared TestEnvResolvers.ps1 at '$envResolversPath'. Run git submodule update --init --recursive."
}
. $envResolversPath

$allSuites = @('EncodingAndSyntax', 'Registration', 'PythonCore', 'PythonRamdisk', 'SidecarApi', 'StreamManager', 'UiApp', 'BrowserUi', 'Lint')
$aliasMap = @{
    'Python'  = @('PythonCore', 'PythonRamdisk')
    'Sidecar' = @('SidecarApi', 'StreamManager', 'UiApp', 'BrowserUi')
}

[string[]]$selectedSuites = if (@($Only).Count -gt 0) {
    $expanded = New-Object System.Collections.Generic.List[string]
    $normOnly = @($Only | ForEach-Object { $_.Split(',') } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    foreach ($o in $normOnly) {
        if ($aliasMap.ContainsKey($o)) {
            foreach ($target in $aliasMap[$o]) {
                if (-not $expanded.Contains($target)) { $expanded.Add($target) }
            }
        }
        elseif ($allSuites -contains $o) {
            if (-not $expanded.Contains($o)) { $expanded.Add($o) }
        }
        else {
            throw "Unknown suite '$o'. Valid suites: $($allSuites -join ', ') (aliases: Python, Sidecar)"
        }
    }
    @($expanded.ToArray())
}
else {
    $allSuites
}

function Invoke-CapturedProcess {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $false)][string[]]$Arguments = @(),
        [Parameter(Mandatory = $false)][hashtable]$ExtraEnv = @{},
        [Parameter(Mandatory = $false)][string]$WorkingDirectory = ''
    )

    $savedEnv = @{}
    foreach ($k in $ExtraEnv.Keys) {
        $savedEnv[$k] = [System.Environment]::GetEnvironmentVariable($k, 'Process')
        [System.Environment]::SetEnvironmentVariable($k, [string]$ExtraEnv[$k], 'Process')
    }

    $pushed = $false
    if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) {
        Push-Location -LiteralPath $WorkingDirectory
        $pushed = $true
    }

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $global:LASTEXITCODE = 0
        $out = & $FilePath @Arguments 2>&1
        $ec = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
    }
    finally {
        $ErrorActionPreference = $prevEap
        if ($pushed) { Pop-Location }
        foreach ($k in $savedEnv.Keys) {
            [System.Environment]::SetEnvironmentVariable($k, $savedEnv[$k], 'Process')
        }
    }

    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($line in @($out)) {
        if ($null -ne $line) {
            $msg = if ($line -is [System.Management.Automation.ErrorRecord]) {
                $line.Exception.Message
            }
            else {
                $line.ToString()
            }
            $lines.Add($msg)
        }
    }

    return [pscustomobject]@{
        ExitCode = $ec
        Output   = @($lines.ToArray())
    }
}

function Initialize-PythonWithPyserial {
    $pyExe = Resolve-PythonToolCommand
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $pyExe -c 'import serial' 2>$null | Out-Null
        $hasSerial = ($LASTEXITCODE -eq 0)
    }
    finally {
        $ErrorActionPreference = $prevEap
    }

    if (-not $hasSerial -and ($CiOnly -or $env:CI -eq 'true')) {
        Write-Host '[CI bootstrap] Installing pyserial for tests...' -ForegroundColor DarkGray
        $pipRes = Invoke-CapturedProcess -FilePath $pyExe -Arguments @('-m', 'pip', 'install', '--quiet', 'pyserial')
        if ($pipRes.ExitCode -ne 0) {
            throw ("Failed installing pyserial for CI tests:`n" + ($pipRes.Output -join "`n"))
        }
    }
    return $pyExe
}

function Invoke-SingleSuite {
    param([Parameter(Mandatory = $true)][string]$SuiteName)

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $status = 'PASS'
    $details = ''
    $outputLines = @()

    try {
        switch ($SuiteName) {
            'EncodingAndSyntax' {
                $scriptPath = Join-Path $PSScriptRoot 'Test-EncodingAndSyntax.ps1'
                $res = Invoke-CapturedProcess -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $scriptPath)
                $outputLines = $res.Output
                if ($res.ExitCode -ne 0) { throw "Test-EncodingAndSyntax.ps1 exited with code $($res.ExitCode)" }
                $details = 'Encoding, syntax, and docs hygiene passed'
            }
            'Registration' {
                $scriptPath = Join-Path $PSScriptRoot 'Test-RegisterPlugin.ps1'
                $res = Invoke-CapturedProcess -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $scriptPath)
                $outputLines = $res.Output
                if ($res.ExitCode -ne 0) { throw "Test-RegisterPlugin.ps1 exited with code $($res.ExitCode)" }
                $details = 'Repo, -LinkSource, and standalone release-zip registration passed'
            }
            'PythonCore' {
                $pyExe = Resolve-PythonToolCommand
                $testOrderScript = Join-Path $repoRoot 'shared\test\test_order.py'
                $pyPathEnv = if ([string]::IsNullOrWhiteSpace($env:PYTHONPATH)) { $PSScriptRoot } else { "$PSScriptRoot;$($env:PYTHONPATH)" }
                $res = Invoke-CapturedProcess -FilePath $pyExe -Arguments @('-B', $testOrderScript, '-v', 'test_serial_monitor.SerialMonitorCoreTests') -ExtraEnv @{ PYTHONPATH = $pyPathEnv } -WorkingDirectory $PSScriptRoot
                $outputLines = $res.Output
                if ($res.ExitCode -ne 0) { throw "SerialMonitorCoreTests exited with code $($res.ExitCode)" }
                $details = 'Python core CLI/broker/lease unit tests passed'
            }
            'PythonRamdisk' {
                $pyExe = Resolve-PythonToolCommand
                $testOrderScript = Join-Path $repoRoot 'shared\test\test_order.py'
                $pyPathEnv = if ([string]::IsNullOrWhiteSpace($env:PYTHONPATH)) { $PSScriptRoot } else { "$PSScriptRoot;$($env:PYTHONPATH)" }
                $res = Invoke-CapturedProcess -FilePath $pyExe -Arguments @('-B', $testOrderScript, '-v', 'test_serial_monitor.SerialMonitorRamdiskTests') -ExtraEnv @{ PYTHONPATH = $pyPathEnv } -WorkingDirectory $PSScriptRoot
                $outputLines = $res.Output
                if ($res.ExitCode -ne 0) { throw "SerialMonitorRamdiskTests exited with code $($res.ExitCode)" }
                $details = 'Python RAMDisk, failover, and replay tests passed'
            }
            'SidecarApi' {
                $nodeExe = Resolve-AgyNodeCommand -AllowSystemNodeFallback
                $testFile = Join-Path $PSScriptRoot 'test_sidecar_api.test.mjs'
                $args = @('--test', $testFile)
                $extraEnv = @{}
                if ($CiOnly) {
                    $extraEnv['SERIAL_MONITOR_CI_ONLY'] = '1'
                }
                else {
                    $loaderUri = Resolve-SidecarSdkLoaderUri -Optional
                    if ($loaderUri) {
                        $args = @('--import', $loaderUri, '--test', $testFile)
                    }
                }
                $res = Invoke-CapturedProcess -FilePath $nodeExe -Arguments $args -ExtraEnv $extraEnv -WorkingDirectory $repoRoot
                $outputLines = $res.Output
                if ($res.ExitCode -ne 0) { throw "test_sidecar_api.test.mjs exited with code $($res.ExitCode)" }
                $details = "Node ($nodeExe) API suite passed"
            }
            'StreamManager' {
                $nodeExe = Resolve-AgyNodeCommand -AllowSystemNodeFallback
                $testFile = Join-Path $PSScriptRoot 'test_stream_manager.test.mjs'
                $args = @('--test', $testFile)
                $extraEnv = @{}
                if ($CiOnly) {
                    $extraEnv['SERIAL_MONITOR_CI_ONLY'] = '1'
                }
                else {
                    $loaderUri = Resolve-SidecarSdkLoaderUri -Optional
                    if ($loaderUri) {
                        $args = @('--import', $loaderUri, '--test', $testFile)
                    }
                }
                $res = Invoke-CapturedProcess -FilePath $nodeExe -Arguments $args -ExtraEnv $extraEnv -WorkingDirectory $repoRoot
                $outputLines = $res.Output
                if ($res.ExitCode -ne 0) { throw "test_stream_manager.test.mjs exited with code $($res.ExitCode)" }
                $details = "Node ($nodeExe) stream manager suite passed"
            }
            'UiApp' {
                $nodeExe = Resolve-AgyNodeCommand -AllowSystemNodeFallback
                $testFile = Join-Path $PSScriptRoot 'test_ui_app.test.mjs'
                $res = Invoke-CapturedProcess -FilePath $nodeExe -Arguments @('--test', $testFile) -WorkingDirectory $repoRoot
                $outputLines = $res.Output
                if ($res.ExitCode -ne 0) { throw "test_ui_app.test.mjs exited with code $($res.ExitCode)" }
                $details = "Node ($nodeExe) UI unit suite passed"
            }
            'BrowserUi' {
                $browserExe = Resolve-ChromiumCommand -Optional
                if ([string]::IsNullOrWhiteSpace($browserExe)) {
                    if ($CiOnly -or $env:CI -eq 'true' -or $env:GITHUB_ACTIONS -eq 'true') {
                        throw 'No Chromium/Chrome/Edge executable found for BrowserUi in CI.'
                    }
                    $status = 'SKIP'
                    $details = 'SKIP: no local Chromium/Chrome/Edge executable found'
                    break
                }
                $nodeExe = Resolve-AgyNodeCommand -AllowSystemNodeFallback
                $loaderUri = Resolve-SidecarSdkLoaderOrMockUri -RepoRoot $repoRoot -ForceMock:$CiOnly
                $testFile = Join-Path $PSScriptRoot 'test_browser_ui.test.mjs'
                $extraEnv = @{
                    ANTIGRAVITY_TEST_BROWSER = $browserExe
                }
                if (-not [string]::IsNullOrWhiteSpace($env:AGY_BROWSER_ARTIFACT_DIR)) {
                    $extraEnv['AGY_BROWSER_ARTIFACT_DIR'] = $env:AGY_BROWSER_ARTIFACT_DIR
                }
                $res = Invoke-CapturedProcess -FilePath $nodeExe -Arguments @('--import', $loaderUri, '--test', $testFile) -ExtraEnv $extraEnv -WorkingDirectory $repoRoot
                $outputLines = $res.Output
                if ($res.ExitCode -ne 0) { throw "test_browser_ui.test.mjs exited with code $($res.ExitCode)" }
                $details = "Chromium UI suite passed ($browserExe)"
            }
            'Lint' {
                $ran = New-Object System.Collections.Generic.List[string]
                $skipped = New-Object System.Collections.Generic.List[string]

                $psaMod = Get-Module -ListAvailable -Name 'PSScriptAnalyzer' | Select-Object -First 1
                if ($null -ne $psaMod) {
                    Import-Module PSScriptAnalyzer
                    $sharedPrefix = ($repoRoot.TrimEnd('\', '/') + '\shared\').ToLowerInvariant()
                    $distPrefix = ($repoRoot.TrimEnd('\', '/') + '\dist\').ToLowerInvariant()
                    $psFiles = Get-ChildItem -LiteralPath $repoRoot -Recurse -File | Where-Object {
                        $low = $_.FullName.ToLowerInvariant()
                        ($_.Extension -in @('.ps1', '.psd1', '.psm1')) -and
                        (-not $low.StartsWith($sharedPrefix)) -and
                        (-not $low.StartsWith($distPrefix))
                    }
                    $findings = @()
                    $settings = Join-Path $repoRoot 'shared\lint\PSScriptAnalyzerSettings.psd1'
                    foreach ($pf in $psFiles) {
                        $findings += Invoke-ScriptAnalyzer -Path $pf.FullName -Settings $settings
                    }
                    $blocking = @($findings | Where-Object { $_.Severity -in @('Error', 'Warning') })
                    if ($blocking.Count -gt 0) {
                        $outputLines += ($blocking | Format-Table -AutoSize | Out-String)
                        throw "PSScriptAnalyzer reported $($blocking.Count) finding(s)"
                    }
                    $ran.Add('PSScriptAnalyzer')
                }
                else {
                    $skipped.Add('PSScriptAnalyzer')
                }

                $eslintCmd = Get-Command 'eslint' -ErrorAction SilentlyContinue
                if ($null -ne $eslintCmd) {
                    $ec = Invoke-NodeEslint -ConfigPath (Join-Path $repoRoot 'eslint.config.mjs') -Targets @('.') -WorkingDirectory $repoRoot
                    if ($ec -ne 0) {
                        throw "eslint exited with code $ec"
                    }
                    $ran.Add('eslint')
                }
                else {
                    $skipped.Add('eslint')
                }

                $ruffExe = Resolve-RuffCommand -Optional
                if ($null -ne $ruffExe) {
                    $ruffRes = Invoke-CapturedProcess -FilePath $ruffExe -Arguments @('check', '--config', 'shared\lint\ruff.toml', 'tools', 'tests') -WorkingDirectory $repoRoot
                    if ($ruffRes.ExitCode -ne 0) {
                        $outputLines += $ruffRes.Output
                        throw "ruff exited with code $($ruffRes.ExitCode)"
                    }
                    $ran.Add('ruff')
                }
                else {
                    $skipped.Add('ruff')
                }

                if ($ran.Count -eq 0 -and $CiOnly) {
                    $status = 'SKIP'
                    $details = 'SKIP: linters run in dedicated CI steps'
                }
                elseif ($ran.Count -eq 0) {
                    $status = 'SKIP'
                    $details = "SKIP: local linters not installed ($($skipped -join ', '))"
                }
                else {
                    $skipNote = if ($skipped.Count -gt 0) { "; skipped: $($skipped -join ', ')" } else { '' }
                    $details = "Ran: $($ran -join ', ')$skipNote"
                }
            }
        }
    }
    catch {
        $status = 'FAIL'
        $details = $_.Exception.Message
    }

    $sw.Stop()
    return [pscustomobject]@{
        Name           = $SuiteName
        Status         = $status
        ElapsedSeconds = $sw.Elapsed.TotalSeconds
        Details        = $details
        Output         = $outputLines
    }
}

$prevAgyOrder = [System.Environment]::GetEnvironmentVariable('AGY_TEST_ORDER', 'Process')
$prevAgySeed = [System.Environment]::GetEnvironmentVariable('AGY_TEST_SEED', 'Process')
$prevSerialPy = [System.Environment]::GetEnvironmentVariable('SERIAL_MONITOR_PYTHON', 'Process')
$prevNoBytecode = [System.Environment]::GetEnvironmentVariable('PYTHONDONTWRITEBYTECODE', 'Process')
$ramScratchHandle = $null
$exitCode = 1

try {
    $orderCfg = Resolve-TestOrderConfig `
        -Order $Order `
        -OrderExplicit:($PSBoundParameters.ContainsKey('Order')) `
        -OrderSeed $OrderSeed `
        -SeedExplicit:($PSBoundParameters.ContainsKey('OrderSeed')) `
        -Quiet:$QuietPass

    $ramScratchHandle = Enter-TestRamScratch `
        -ProjectName 'Antigravity-ESPRemoteSerial' `
        -NoRamTemp:($NoRamTemp -or $CiOnly) `
        -Quiet:$QuietPass

    [System.Environment]::SetEnvironmentVariable('PYTHONDONTWRITEBYTECODE', '1', 'Process')

    $needsPyserial = @($selectedSuites | Where-Object { $_ -in @('PythonCore', 'PythonRamdisk', 'SidecarApi', 'StreamManager') }).Count -gt 0
    if ($needsPyserial) {
        $resolvedPy = Initialize-PythonWithPyserial
        if ([string]::IsNullOrWhiteSpace($env:SERIAL_MONITOR_PYTHON)) {
            $env:SERIAL_MONITOR_PYTHON = $resolvedPy
        }
    }

    $totalSw = [System.Diagnostics.Stopwatch]::StartNew()
    $results = New-Object System.Collections.Generic.List[object]

    $parallelEligible = @('EncodingAndSyntax', 'Registration', 'PythonCore', 'PythonRamdisk', 'SidecarApi', 'StreamManager', 'UiApp', 'BrowserUi')
    $useParallel = (-not $Sequential) -and (@($selectedSuites).Count -gt 1)

    if ($useParallel) {
        $maxConcurrency = 4
        $pendingQueue = New-Object 'System.Collections.Generic.Queue[string]'
        # Schedule heaviest suites first across bounded worker slots to avoid CPU thrash (LPT scheduling)
        $priorityOrder = @('BrowserUi', 'StreamManager', 'PythonCore', 'SidecarApi', 'Registration', 'EncodingAndSyntax', 'PythonRamdisk', 'UiApp')
        $remainingSerial = New-Object System.Collections.Generic.List[string]
        foreach ($p in $priorityOrder) {
            if ($selectedSuites -contains $p) {
                $pendingQueue.Enqueue($p)
            }
        }
        foreach ($s in $selectedSuites) {
            if (($parallelEligible -contains $s) -and ($priorityOrder -notcontains $s)) {
                $pendingQueue.Enqueue($s)
            }
            elseif ($parallelEligible -notcontains $s) {
                $remainingSerial.Add($s)
            }
        }

        $activeJobs = New-Object System.Collections.Generic.List[object]
        $completedEntries = New-Object System.Collections.Generic.List[object]
        $metaPrefix = '##SUITE_ELAPSED_SEC##='
        $runnerScriptPath = $PSCommandPath

        $startQueuedJob = {
            param([string]$SuiteToRun)
            $job = Start-Job -ScriptBlock {
                param($RunnerPath, $SuiteName, $IsCiOnly, $OrderMode, $OrderSeed, $MarkerPrefix)
                $innerSw = [System.Diagnostics.Stopwatch]::StartNew()
                & $RunnerPath -Only $SuiteName -Sequential -NoRamTemp -Order $OrderMode -OrderSeed $OrderSeed -CiOnly:$IsCiOnly -QuietPass
                $ec = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
                $innerSw.Stop()
                Write-Output ("{0}{1:F3}" -f $MarkerPrefix, $innerSw.Elapsed.TotalSeconds)
                if ($ec -ne 0) {
                    throw "Suite '$SuiteName' failed with exit code $ec"
                }
            } -ArgumentList $runnerScriptPath, $SuiteToRun, ([bool]$CiOnly), $orderCfg.Mode, ([int]$orderCfg.Seed), $metaPrefix
            return [pscustomobject]@{
                Suite = $SuiteToRun
                Job   = $job
                Sw    = [System.Diagnostics.Stopwatch]::StartNew()
            }
        }

        while ($pendingQueue.Count -gt 0 -or $activeJobs.Count -gt 0) {
            while ($pendingQueue.Count -gt 0 -and $activeJobs.Count -lt $maxConcurrency) {
                $nextSuite = $pendingQueue.Dequeue()
                $activeJobs.Add((& $startQueuedJob $nextSuite))
            }
            if ($activeJobs.Count -eq 0) { break }

            $doneJob = Wait-Job -Job @($activeJobs | ForEach-Object { $_.Job }) -Any
            $entryIdx = -1
            for ($i = 0; $i -lt $activeJobs.Count; $i++) {
                if ($activeJobs[$i].Job.Id -eq $doneJob.Id) {
                    $entryIdx = $i
                    break
                }
            }
            $entry = $activeJobs[$entryIdx]
            $activeJobs.RemoveAt($entryIdx)
            $entry.Sw.Stop()

            $prevJobEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $jobOut = Receive-Job -Job $entry.Job 2>&1
            }
            finally {
                $ErrorActionPreference = $prevJobEap
            }
            $failed = ($entry.Job.State -ne 'Completed')
            Remove-Job -Job $entry.Job -Force

            $measuredElapsed = $entry.Sw.Elapsed.TotalSeconds
            $lines = New-Object System.Collections.Generic.List[string]
            foreach ($item in @($jobOut)) {
                if ($null -eq $item) { continue }
                $txt = $item.ToString()
                if ($txt.StartsWith($metaPrefix, [System.StringComparison]::Ordinal)) {
                    $parsed = 0.0
                    if ([double]::TryParse($txt.Substring($metaPrefix.Length), [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$parsed)) {
                        $measuredElapsed = $parsed
                    }
                }
                else {
                    $lines.Add($txt)
                }
            }

            $status = if ($failed) { 'FAIL' } else { 'PASS' }
            $details = if ($failed) { ($lines | Select-Object -Last 3) -join ' | ' } else { "$($entry.Suite) passed" }

            if (-not $QuietPass -or $failed) {
                Write-Host ("==> {0} [{1}]" -f $entry.Suite, $status) -ForegroundColor $(if ($failed) { 'Red' } else { 'Cyan' })
                foreach ($ln in $lines) {
                    Write-Host $ln
                }
            }
            $completedEntries.Add([pscustomobject]@{
                Name           = $entry.Suite
                Status         = $status
                ElapsedSeconds = $measuredElapsed
                Details        = $details
            })
        }

        foreach ($ce in $completedEntries) {
            $results.Add($ce)
        }

        if ($remainingSerial.Count -gt 0) {
            $orderedRemaining = Get-OrderedTestItems -Items @($remainingSerial.ToArray()) -Mode $orderCfg.Mode -Seed $orderCfg.Seed -Salt 'ESPRemoteSerial-OuterSerial'
            foreach ($s in $orderedRemaining) {
                if (-not $QuietPass) {
                    Write-Host ("==> Running {0}..." -f $s) -ForegroundColor Cyan
                }
                $r = Invoke-SingleSuite -SuiteName $s
                if (-not $QuietPass -or $r.Status -eq 'FAIL') {
                    foreach ($ln in @($r.Output)) {
                        Write-Host $ln
                    }
                    if ($r.Status -eq 'FAIL') {
                        Write-Host ("  [FAIL] {0}: {1}" -f $r.Name, $r.Details) -ForegroundColor Red
                    }
                }
                $results.Add([pscustomobject]@{
                    Name           = $r.Name
                    Status         = $r.Status
                    ElapsedSeconds = $r.ElapsedSeconds
                    Details        = $r.Details
                })
            }
        }
    }
    else {
        $orderedSuites = Get-OrderedTestItems -Items $selectedSuites -Mode $orderCfg.Mode -Seed $orderCfg.Seed -Salt 'ESPRemoteSerial-Outer'
        foreach ($s in $orderedSuites) {
            if (-not $QuietPass) {
                Write-Host ("==> Running {0}..." -f $s) -ForegroundColor Cyan
            }
            $r = Invoke-SingleSuite -SuiteName $s
            if (-not $QuietPass -or $r.Status -eq 'FAIL') {
                foreach ($ln in @($r.Output)) {
                    Write-Host $ln
                }
                if ($r.Status -eq 'FAIL') {
                    Write-Host ("  [FAIL] {0}: {1}" -f $r.Name, $r.Details) -ForegroundColor Red
                }
            }
            $results.Add([pscustomobject]@{
                Name           = $r.Name
                Status         = $r.Status
                ElapsedSeconds = $r.ElapsedSeconds
                Details        = $r.Details
            })
        }
    }

    $totalSw.Stop()
    $summary = Write-PerfBudgetSummary `
        -Results @($results.ToArray()) `
        -TotalElapsedSeconds $totalSw.Elapsed.TotalSeconds `
        -JsonReport $JsonReport `
        -OrderMode $orderCfg.Mode `
        -OrderSeed $orderCfg.Seed `
        -QuietPass:$QuietPass

    $exitCode = if ($summary.TotalFailed -gt 0) { 1 } else { 0 }
}
finally {
    if ($null -ne $ramScratchHandle) {
        Exit-TestRamScratch -Handle $ramScratchHandle -Quiet:$QuietPass
    }
    [System.Environment]::SetEnvironmentVariable('PYTHONDONTWRITEBYTECODE', $prevNoBytecode, 'Process')
    [System.Environment]::SetEnvironmentVariable('SERIAL_MONITOR_PYTHON', $prevSerialPy, 'Process')
    [System.Environment]::SetEnvironmentVariable('AGY_TEST_ORDER', $prevAgyOrder, 'Process')
    [System.Environment]::SetEnvironmentVariable('AGY_TEST_SEED', $prevAgySeed, 'Process')
}

exit $exitCode
