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
    [switch]$Sequential,

    [Parameter(Mandatory = $false)]
    [ValidateSet('shuffle', 'reverse', 'canonical')]
    [string]$Order = 'shuffle',

    [Parameter(Mandatory = $false)]
    [Nullable[int]]$OrderSeed = $null,

    [Parameter(Mandatory = $false)]
    [switch]$NoRamTemp,

    [Parameter(Mandatory = $false)]
    [switch]$AlwaysClean,

    [Parameter(Mandatory = $false)]
    [string]$JsonReport = '',

    [Parameter(Mandatory = $false)]
    [switch]$QuietPass,

    [Parameter(Mandatory = $false)]
    [switch]$CiOnly,

    [Parameter(Mandatory = $false)]
    [int]$MaxWorkers = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Warning 'Run-ProgrammaticChecks.ps1 is designed to run non-elevated; running elevated is unnecessary.'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$runnerCorePath = Join-Path $repoRoot 'shared\test\TestRunnerCore.ps1'
if (-not [System.IO.File]::Exists($runnerCorePath)) {
    throw "Missing shared TestRunnerCore.ps1 at '$runnerCorePath'. Run git submodule update --init --recursive."
}
. $runnerCorePath

$resolveSerialPythonPath = Join-Path $PSScriptRoot 'lib\Resolve-SerialPython.ps1'
if (-not [System.IO.File]::Exists($resolveSerialPythonPath)) {
    throw "Missing Resolve-SerialPython.ps1 at '$resolveSerialPythonPath'."
}
. $resolveSerialPythonPath

$pyPathEnv = if ([string]::IsNullOrWhiteSpace($env:PYTHONPATH)) { $PSScriptRoot } else { "$PSScriptRoot;$($env:PYTHONPATH)" }

$suites = @(
    [pscustomobject]@{
        Name      = 'EncodingAndSyntax'
        Group     = 'Static'
        Kind      = 'ps1'
        Path      = (Join-Path $repoRoot 'shared\test\Invoke-RepoEncodingAndDocsCheck.ps1')
        Arguments = @('-RepoRoot', $repoRoot, '-ExpectedPluginId', 'serial-monitor', '-RequirePluginManifest', '-RequireReadmeSkeleton')
        UsesNode  = $true
        Weight    = 40
        CiSafe    = $true
    },
    [pscustomobject]@{
        Name     = 'Registration'
        Group    = 'Packaging'
        Path     = (Join-Path $PSScriptRoot 'Test-Registration.ps1')
        UsesNode = $true
        Weight   = 55
        CiSafe   = $true
    },
    [pscustomobject]@{
        Name             = 'PythonCore'
        Group            = 'Python'
        Kind             = 'py'
        Path             = (Join-Path $PSScriptRoot 'test_serial_monitor.py')
        PythonTarget     = 'test_serial_monitor.SerialMonitorCoreTests'
        WorkingDirectory = $PSScriptRoot
        Environment      = @{ PYTHONPATH = $pyPathEnv }
        Weight           = 75
        CiSafe           = $true
    },
    [pscustomobject]@{
        Name             = 'PythonIpcCli'
        Group            = 'Python'
        Kind             = 'py'
        Path             = (Join-Path $PSScriptRoot 'test_serial_monitor.py')
        PythonTarget     = 'test_serial_monitor.SerialMonitorIpcCliTests'
        WorkingDirectory = $PSScriptRoot
        Environment      = @{ PYTHONPATH = $pyPathEnv }
        Weight           = 35
        CiSafe           = $true
    },
    [pscustomobject]@{
        Name             = 'PythonRamdisk'
        Group            = 'Python'
        Kind             = 'py'
        Path             = (Join-Path $PSScriptRoot 'test_serial_monitor.py')
        PythonTarget     = 'test_serial_monitor.SerialMonitorRamdiskTests'
        WorkingDirectory = $PSScriptRoot
        Environment      = @{ PYTHONPATH = $pyPathEnv }
        Weight           = 35
        CiSafe           = $true
    },
    [pscustomobject]@{
        Name             = 'SidecarApi'
        Group            = 'Sidecar'
        Kind             = 'mjs'
        Path             = (Join-Path $PSScriptRoot 'Test-SidecarApi.mjs')
        UseSidecarLoader = $true
        Weight           = 65
        CiSafe           = $true
    },
    [pscustomobject]@{
        Name             = 'StreamManager'
        Group            = 'Sidecar'
        Kind             = 'mjs'
        Path             = (Join-Path $PSScriptRoot 'Test-StreamManager.mjs')
        UseSidecarLoader = $true
        Weight           = 85
        CiSafe           = $true
    },
    [pscustomobject]@{
        Name             = 'UiApp'
        Group            = 'Sidecar'
        Kind             = 'mjs'
        Path             = (Join-Path $PSScriptRoot 'Test-UiApp.mjs')
        UseSidecarLoader = $false
        Weight           = 20
        CiSafe           = $true
    },
    [pscustomobject]@{
        Name             = 'BrowserUi'
        Group            = 'Sidecar'
        Kind             = 'mjs'
        Path             = (Join-Path $PSScriptRoot 'Test-BrowserUi.mjs')
        RequiresBrowser  = $true
        UseSidecarLoader = $true
        Weight           = 95
        CiSafe           = $true
    },
    [pscustomobject]@{
        Name             = 'ScreenshotCheck'
        Group            = 'Sidecar'
        Kind             = 'mjs'
        Path             = (Join-Path $repoRoot 'scripts\screenshots\capture-screenshots.mjs')
        RequiresBrowser  = $true
        UseSidecarLoader = $true
        OmitNodeTestFlag = $true
        Arguments        = @('--check')
        Weight           = 35
        CiSafe           = $true
    }
)

$aliasMap = @{
    'Python'  = @('PythonCore', 'PythonIpcCli', 'PythonRamdisk')
    'Sidecar' = @('SidecarApi', 'StreamManager', 'UiApp', 'BrowserUi', 'ScreenshotCheck')
}

$prevSerialPy = [System.Environment]::GetEnvironmentVariable('SERIAL_MONITOR_PYTHON', 'Process')
$prevAgyPy = [System.Environment]::GetEnvironmentVariable('AGY_PYTHON_PATH', 'Process')
$prevNoBytecode = [System.Environment]::GetEnvironmentVariable('PYTHONDONTWRITEBYTECODE', 'Process')

$exitCode = 1
try {
    $runRes = Invoke-AgyTestSuiteMatrix `
        -Suites $suites `
        -ProjectName 'Antigravity-ESPRemoteSerial' `
        -RepoRoot $repoRoot `
        -Only $Only `
        -AliasMap $aliasMap `
        -Sequential:$Sequential `
        -Order $Order `
        -OrderExplicit:($PSBoundParameters.ContainsKey('Order')) `
        -OrderSeed $OrderSeed `
        -SeedExplicit:($PSBoundParameters.ContainsKey('OrderSeed')) `
        -NoRamTemp:$NoRamTemp `
        -AlwaysClean:$AlwaysClean `
        -JsonReport $JsonReport `
        -QuietPass:$QuietPass `
        -CiOnly:$CiOnly `
        -MaxWorkers $MaxWorkers `
        -OrderSalt 'ESPRemoteSerial-Outer' `
        -SuiteBudgetSeconds 60.0 `
        -TotalBudgetSeconds 180.0 `
        -MinParallelUtilization 0.85 `
        -OnBeforeRun {
            param($ctx)
            [System.Environment]::SetEnvironmentVariable('PYTHONDONTWRITEBYTECODE', '1', 'Process')

            $selectedNames = @($ctx.Selected | ForEach-Object { $_.Name })
            $needsPyserial = (@($selectedNames | Where-Object { $_ -in @('PythonCore', 'PythonIpcCli', 'PythonRamdisk', 'SidecarApi', 'StreamManager') })).Count -gt 0
            $needsAnyPy = $needsPyserial -or ($selectedNames -contains 'EncodingAndSyntax') -or ($selectedNames -contains 'Registration')
            if ($needsAnyPy) {
                $pyExe = Resolve-SerialPython -PreferPySerial
                [System.Environment]::SetEnvironmentVariable('AGY_PYTHON_PATH', $pyExe, 'Process')
                if ([string]::IsNullOrWhiteSpace($env:SERIAL_MONITOR_PYTHON)) {
                    [System.Environment]::SetEnvironmentVariable('SERIAL_MONITOR_PYTHON', $pyExe, 'Process')
                }
                if ($needsPyserial) {
                    $prevEap = $ErrorActionPreference
                    $ErrorActionPreference = 'Continue'
                    try {
                        & $pyExe -B -c 'import serial' 2>$null | Out-Null
                        $hasSerial = ($LASTEXITCODE -eq 0)
                    }
                    finally {
                        $ErrorActionPreference = $prevEap
                    }
                    if (-not $hasSerial -and ($ctx.CiOnly -or $env:CI -eq 'true')) {
                        Write-Host '[CI bootstrap] Installing pyserial for tests...' -ForegroundColor DarkGray
                        $pipRes = Invoke-AgyCapturedProcess -FilePath $pyExe -Arguments @('-m', 'pip', 'install', '--quiet', 'pyserial')
                        if ($pipRes.ExitCode -ne 0) {
                            throw ("Failed installing pyserial for CI tests:`n" + $pipRes.Stdout + "`n" + $pipRes.Stderr)
                        }
                    }
                }
            }
        }

    $exitCode = if ($runRes.Summary.TotalFailed -gt 0) { 1 } else { 0 }
}
finally {
    [System.Environment]::SetEnvironmentVariable('PYTHONDONTWRITEBYTECODE', $prevNoBytecode, 'Process')
    [System.Environment]::SetEnvironmentVariable('AGY_PYTHON_PATH', $prevAgyPy, 'Process')
    [System.Environment]::SetEnvironmentVariable('SERIAL_MONITOR_PYTHON', $prevSerialPy, 'Process')
}

exit $exitCode
