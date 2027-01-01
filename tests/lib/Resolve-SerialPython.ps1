#Requires -Version 5.1
<#
.SYNOPSIS
    Resolves Python interpreter candidates for Antigravity-ESPRemoteSerial test suites.
#>

Set-StrictMode -Version Latest

if (-not (Get-Command 'Resolve-PythonToolCommand' -ErrorAction SilentlyContinue)) {
    $_esprsCliResolversPath = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'shared\test\TestCliResolvers.ps1'
    if (-not [System.IO.File]::Exists($_esprsCliResolversPath)) {
        throw "Required shared TestCliResolvers helper not found: '$_esprsCliResolversPath'."
    }
    . $_esprsCliResolversPath
    Remove-Variable -Name _esprsCliResolversPath -ErrorAction SilentlyContinue
}

function Resolve-SerialPython {
    [CmdletBinding(PositionalBinding = $false)]
    param(
        [Parameter(Mandatory = $false)]
        [switch]$PreferPySerial,

        [Parameter(Mandatory = $false)]
        [switch]$Optional
    )

    # SYNC-INVARIANT [SYNC-PIO-PYTHON]: Mirror of Antigravity-CachedRAMBuild/tests/lib/TestResolvers.ps1:Resolve-PyserialPython. Keep both implementations in sync.
    $pioCandidates = New-Object System.Collections.Generic.List[string]
    if (-not [string]::IsNullOrWhiteSpace($env:PLATFORMIO_CORE_DIR)) {
        $pioCandidates.Add((Join-Path $env:PLATFORMIO_CORE_DIR 'penv\Scripts\python.exe'))
    }
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
        $pioCandidates.Add((Join-Path $env:USERPROFILE '.platformio\penv\Scripts\python.exe'))
        $pioCandidates.Add((Join-Path $env:USERPROFILE 'scoop\persist\uv\tools\versions\platformio\Scripts\python.exe'))
        $pioCandidates.Add((Join-Path $env:USERPROFILE 'scoop\persist\uv\tools\platformio\Scripts\python.exe'))
        $pioCandidates.Add((Join-Path $env:USERPROFILE 'pipx\venvs\platformio\Scripts\python.exe'))
    }
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $pioCandidates.Add((Join-Path $env:APPDATA 'uv\tools\platformio\Scripts\python.exe'))
    }
    $pioCandidateArr = [string[]]@($pioCandidates.ToArray())

    if ($PreferPySerial) {
        $pyExe = Resolve-PythonToolCommand -ExtraEnvVars @('SERIAL_MONITOR_PYTHON') -ExtraCandidates $pioCandidateArr -RequireModule 'serial' -Optional
        if ($null -ne $pyExe) {
            return $pyExe
        }
    }

    return (Resolve-PythonToolCommand `
        -ExtraEnvVars @('SERIAL_MONITOR_PYTHON') `
        -ExtraCandidates $pioCandidateArr `
        -Optional:$Optional)
    # END SYNC-INVARIANT [SYNC-PIO-PYTHON]
}
