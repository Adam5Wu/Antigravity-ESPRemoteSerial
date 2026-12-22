#Requires -Version 5.1
<#
.SYNOPSIS
    Master non-elevated programmatic test and static-check runner for Antigravity-ESPRemoteSerial.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [Parameter(Mandatory = $false)]
    [string[]]$Only = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-AgyNodeCommand {
    if (-not [string]::IsNullOrWhiteSpace($env:AGY_NODE_PATH) -and [System.IO.File]::Exists($env:AGY_NODE_PATH)) {
        return $env:AGY_NODE_PATH
    }
    $cmd = Get-Command "agy-node.cmd" -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and (-not [string]::IsNullOrWhiteSpace($cmd.Source)) -and [System.IO.File]::Exists($cmd.Source)) {
        return $cmd.Source
    }
    $fallback = Join-Path $env:APPDATA "Antigravity\bin\agy-node.cmd"
    if ([System.IO.File]::Exists($fallback)) {
        return $fallback
    }
    throw "agy-node.cmd was not found on PATH or at '$fallback' (set AGY_NODE_PATH to override)."
}

function Resolve-SidecarLoaderUri {
    $candidates = New-Object System.Collections.Generic.List[string]
    if (-not [string]::IsNullOrWhiteSpace($env:SIDECAR_SDK_LOADER)) {
        $candidates.Add($env:SIDECAR_SDK_LOADER)
    }
    if (-not [string]::IsNullOrWhiteSpace($env:ANTIGRAVITY_APP_DATA_DIR)) {
        $candidates.Add((Join-Path $env:ANTIGRAVITY_APP_DATA_DIR "lib\node_modules\sidecar_sdk\register_loader.js"))
    }
    $candidates.Add((Join-Path $env:USERPROFILE ".gemini\antigravity\lib\node_modules\sidecar_sdk\register_loader.js"))
    foreach ($lp in $candidates) {
        if (-not [string]::IsNullOrWhiteSpace($lp) -and [System.IO.File]::Exists($lp)) {
            return ([System.Uri]$lp).AbsoluteUri
        }
    }
    throw "sidecar_sdk register_loader.js was not found (checked SIDECAR_SDK_LOADER, ANTIGRAVITY_APP_DATA_DIR, and standard user path)."
}

function Resolve-PlatformIoPython {
    param(
        [switch]$AllowGenericFallback
    )
    $candidates = New-Object System.Collections.Generic.List[string]
    if (-not [string]::IsNullOrWhiteSpace($env:SERIAL_MONITOR_PYTHON)) {
        $candidates.Add($env:SERIAL_MONITOR_PYTHON)
    }
    $candidates.Add((Join-Path $env:USERPROFILE ".platformio\penv\Scripts\python.exe"))
    $candidates.Add((Join-Path $env:USERPROFILE "scoop\persist\uv\tools\versions\platformio\Scripts\python.exe"))
    $candidates.Add((Join-Path $env:USERPROFILE "scoop\persist\uv\tools\platformio\Scripts\python.exe"))
    if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
        $candidates.Add((Join-Path $env:APPDATA "uv\tools\platformio\Scripts\python.exe"))
        $candidates.Add((Join-Path $env:APPDATA "uv\tools\versions\platformio\Scripts\python.exe"))
    }
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        $candidates.Add((Join-Path $env:LOCALAPPDATA "uv\tools\platformio\Scripts\python.exe"))
        $candidates.Add((Join-Path $env:LOCALAPPDATA "uv\tools\versions\platformio\Scripts\python.exe"))
    }
    $candidates.Add((Join-Path $env:USERPROFILE "pipx\venvs\platformio\Scripts\python.exe"))

    foreach ($c in $candidates) {
        if (-not [string]::IsNullOrWhiteSpace($c) -and [System.IO.File]::Exists($c)) {
            return $c
        }
    }

    if ($AllowGenericFallback) {
        $uvPyRoot = Join-Path $env:USERPROFILE "scoop\persist\uv\python\versions"
        if ([System.IO.Directory]::Exists($uvPyRoot)) {
            $pyExe = Get-ChildItem -LiteralPath $uvPyRoot -Filter "python.exe" -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($null -ne $pyExe) {
                return $pyExe.FullName
            }
        }
        foreach ($cmdName in @("python", "py")) {
            $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
            if ($null -ne $cmd -and [System.IO.File]::Exists($cmd.Source)) {
                return $cmd.Source
            }
        }
    }

    throw "PlatformIO Python executable was not found (checked SERIAL_MONITOR_PYTHON, ~/.platformio/penv, uv tools, and pipx)."
}

function Invoke-EncodingAndSyntaxSuite {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$AgyNode
    )

    $strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
    $passed = 0
    $failed = 0

    $assertCheck = {
        param(
            [string]$Name,
            [scriptblock]$Body
        )
        try {
            & $Body
            Write-Host "[PASS] $Name" -ForegroundColor Green
            $script:__encPassed++
        }
        catch {
            Write-Host "[FAIL] ${Name}: $($_.Exception.Message)" -ForegroundColor Red
            $script:__encFailed++
        }
    }

    $script:__encPassed = 0
    $script:__encFailed = 0

    $allFiles = @(
        Get-ChildItem -LiteralPath $RepoRoot -Recurse -File -Force | Where-Object {
            $rel = $_.FullName.Substring($RepoRoot.Length).TrimStart('\')
            $rel -notmatch '(^|\\)(\.git|node_modules|__pycache__|\.pytest_cache)(\\|$)'
        }
    )
    if ($allFiles.Count -eq 0) {
        throw "No files discovered under '$RepoRoot'."
    }

    $ps1Files = @($allFiles | Where-Object { $_.Extension.Equals('.ps1', [System.StringComparison]::OrdinalIgnoreCase) })
    $noBomExtensions = @('.json', '.mjs', '.js', '.py', '.md', '.css', '.html', '.svg')
    $noBomExactNames = @('.gitignore', 'LICENSE')
    $noBomFiles = @(
        $allFiles | Where-Object {
            ($noBomExtensions -contains $_.Extension.ToLowerInvariant()) -or
            ($noBomExactNames -contains $_.Name)
        }
    )

    & $assertCheck "PS1 UTF-8 BOM + strict UTF-8 + PowerShell 5.1 AST parse ($($ps1Files.Count) files)" {
        if ($ps1Files.Count -lt 2) {
            throw "Expected at least 2 .ps1 files, found $($ps1Files.Count)."
        }
        foreach ($f in $ps1Files) {
            $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
            if ($bytes.Length -lt 3 -or $bytes[0] -ne 0xEF -or $bytes[1] -ne 0xBB -or $bytes[2] -ne 0xBF) {
                throw "Missing UTF-8 BOM in '$($f.FullName)'."
            }
            $payload = New-Object byte[] ($bytes.Length - 3)
            [Array]::Copy($bytes, 3, $payload, 0, $payload.Length)
            [void]$strictUtf8.GetString($payload)

            $tokens = $null
            $parseErrors = $null
            [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$parseErrors)
            if ($null -ne $parseErrors -and $parseErrors.Count -gt 0) {
                $errText = ($parseErrors | ForEach-Object { "Line $($_.Extent.StartLineNumber): $($_.Message)" }) -join "; "
                throw "PS 5.1 AST parse error(s) in '$($f.FullName)': $errText"
            }
        }
    }

    & $assertCheck "Non-PS1 UTF-8 without BOM + strict UTF-8 ($($noBomFiles.Count) files)" {
        if ($noBomFiles.Count -lt 10) {
            throw "Expected at least 10 non-PS1 text files, found $($noBomFiles.Count)."
        }
        foreach ($f in $noBomFiles) {
            $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
            if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
                throw "Unexpected UTF-8 BOM in '$($f.FullName)'."
            }
            [void]$strictUtf8.GetString($bytes)
        }
    }

    & $assertCheck "JSON schema & manifest validation" {
        $jsonFiles = @($allFiles | Where-Object { $_.Extension.Equals('.json', [System.StringComparison]::OrdinalIgnoreCase) })
        if ($jsonFiles.Count -lt 3) {
            throw "Expected at least 3 JSON files, found $($jsonFiles.Count)."
        }
        foreach ($jf in $jsonFiles) {
            $raw = [System.IO.File]::ReadAllText($jf.FullName, $strictUtf8)
            $parsed = $raw | ConvertFrom-Json
            if ($null -eq $parsed) {
                throw "Parsed null JSON from '$($jf.FullName)'."
            }
        }

        $pluginJson = ([System.IO.File]::ReadAllText((Join-Path $RepoRoot "plugin.json"), $strictUtf8)) | ConvertFrom-Json
        if ($pluginJson.name -ne "serial-monitor") {
            throw "plugin.json.name expected 'serial-monitor', got '$($pluginJson.name)'."
        }

        $sidecarJson = ([System.IO.File]::ReadAllText((Join-Path $RepoRoot "sidecars\monitor\sidecar.json"), $strictUtf8)) | ConvertFrom-Json
        $entrypoint = $sidecarJson.ui_config.views[0].entrypoint
        if ($entrypoint -ne "SIDECAR_UI_ENTRYPOINT_AUX_PANE") {
            throw "sidecar.json entrypoint expected 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', got '$entrypoint'."
        }

        $pkgJson = ([System.IO.File]::ReadAllText((Join-Path $RepoRoot "sidecars\monitor\package.json"), $strictUtf8)) | ConvertFrom-Json
        if ($pkgJson.type -ne "module") {
            throw "sidecars/monitor/package.json type expected 'module', got '$($pkgJson.type)'."
        }
    }

    $jsFiles = @($allFiles | Where-Object { $_.Extension.ToLowerInvariant() -in @('.mjs', '.js') })
    & $assertCheck "Node.js syntax check (--check) on all .mjs/.js files ($($jsFiles.Count) files)" {
        if ($jsFiles.Count -lt 3) {
            throw "Expected at least 3 .mjs/.js files, found $($jsFiles.Count)."
        }
        foreach ($jf in $jsFiles) {
            $prevEap = $ErrorActionPreference
            try {
                $ErrorActionPreference = "Continue"
                $out = & $AgyNode --check $jf.FullName 2>&1
                $ec = $LASTEXITCODE
            }
            finally {
                $ErrorActionPreference = $prevEap
            }
            if ($ec -ne 0) {
                throw "agy-node --check failed for '$($jf.FullName)' (exit $ec): $($out | Out-String)"
            }
        }
    }

    $pyFiles = @($allFiles | Where-Object { $_.Extension.Equals('.py', [System.StringComparison]::OrdinalIgnoreCase) })
    & $assertCheck "Python py_compile check ($($pyFiles.Count) files, zero __pycache__ left in repo)" {
        if ($pyFiles.Count -lt 1) {
            throw "Expected at least 1 .py file, found 0."
        }
        $py = Resolve-PlatformIoPython -AllowGenericFallback
        $tempPycDir = Join-Path ([System.IO.Path]::GetTempPath()) ("esprs_pyc_" + [Guid]::NewGuid().ToString("N"))
        [System.IO.Directory]::CreateDirectory($tempPycDir) | Out-Null
        try {
            $idx = 0
            foreach ($pf in $pyFiles) {
                $idx++
                $pycOut = Join-Path $tempPycDir ("{0}_{1}.pyc" -f $idx, $pf.BaseName)
                $prevEap = $ErrorActionPreference
                try {
                    $ErrorActionPreference = "Continue"
                    $out = & $py -B -c "import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)" $pf.FullName $pycOut 2>&1
                    $ec = $LASTEXITCODE
                }
                finally {
                    $ErrorActionPreference = $prevEap
                }
                if ($ec -ne 0) {
                    throw "py_compile failed for '$($pf.FullName)' (exit $ec): $($out | Out-String)"
                }
            }
        }
        finally {
            Remove-Item -LiteralPath $tempPycDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    $passed = $script:__encPassed
    $failed = $script:__encFailed
    Write-Host ""
    Write-Host ("Encoding & Syntax Summary: {0} passed, {1} failed." -f $passed, $failed) -ForegroundColor Cyan
    if ($failed -gt 0) {
        return 1
    }
    return 0
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Warning "Run-ProgrammaticChecks.ps1 is designed to run non-elevated; running elevated is unnecessary."
}

$testsDir = $PSScriptRoot
$repoRoot = Split-Path -Parent $testsDir
$psExe = Join-Path $PSHOME "powershell.exe"
$agyNode = Resolve-AgyNodeCommand
$loaderUri = Resolve-SidecarLoaderUri
$regTestPath = Join-Path $testsDir "Test-RegisterPlugin.ps1"

$validSuiteNames = @("EncodingAndSyntax", "Python", "Sidecar", "Registration")
$onlySet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
foreach ($item in @($Only)) {
    foreach ($part in ([string]$item -split ',')) {
        if (-not [string]::IsNullOrWhiteSpace($part)) {
            $trimmed = $part.Trim()
            if ($validSuiteNames -notcontains $trimmed) {
                throw "Unknown suite '$trimmed' in -Only. Valid suites: $($validSuiteNames -join ', ')."
            }
            [void]$onlySet.Add($trimmed)
        }
    }
}

$allSuites = @(
    [pscustomobject]@{
        Name = "EncodingAndSyntax"
        Kind = "encoding"
    },
    [pscustomobject]@{
        Name = "Python"
        Kind = "python"
        Path = Join-Path $testsDir "test_serial_monitor.py"
    },
    [pscustomobject]@{
        Name    = "Sidecar"
        Kind    = "mjs-glob"
        Pattern = "*.test.mjs"
    },
    [pscustomobject]@{
        Name = "Registration"
        Kind = "ps1"
        Path = $regTestPath
    }
)

$selectedSuites = New-Object System.Collections.Generic.List[object]
foreach ($s in $allSuites) {
    if ($onlySet.Count -gt 0 -and (-not $onlySet.Contains($s.Name))) {
        continue
    }
    if ($s.Name -eq "Registration" -and $onlySet.Count -eq 0 -and (-not [System.IO.File]::Exists($regTestPath))) {
        continue
    }
    $selectedSuites.Add($s)
}

if ($selectedSuites.Count -eq 0) {
    throw "No test suites matched -Only filter ($($Only -join ', '))."
}

$savedPsModuleCache = $env:PSModuleAnalysisCachePath
$addedPsModuleCache = $false
if ([string]::IsNullOrWhiteSpace($savedPsModuleCache)) {
    $env:PSModuleAnalysisCachePath = Join-Path ([System.IO.Path]::GetTempPath()) "esprs_ps_module_analysis_cache"
    $addedPsModuleCache = $true
}

$results = New-Object System.Collections.Generic.List[object]
$overallSw = [System.Diagnostics.Stopwatch]::StartNew()
$anyFailed = $false

try {
    foreach ($suite in $selectedSuites) {
        Write-Host ""
        Write-Host "========================================================================" -ForegroundColor Cyan
        Write-Host ("  Running Suite: {0}" -f $suite.Name) -ForegroundColor Cyan
        Write-Host "========================================================================" -ForegroundColor Cyan

        if ($suite.Kind -eq "mjs-glob") {
            $matchedFiles = @(Get-ChildItem -LiteralPath $testsDir -Filter $suite.Pattern -File -ErrorAction SilentlyContinue | Sort-Object Name)
            if ($matchedFiles.Count -eq 0) {
                Write-Host ("[FAIL] Missing test files matching: {0}" -f (Join-Path $testsDir $suite.Pattern)) -ForegroundColor Red
                $results.Add([pscustomobject]@{
                    Name     = $suite.Name
                    Status   = "MISSING"
                    Duration = "0.00s"
                    ExitCode = 1
                })
                $anyFailed = $true
                continue
            }
        }
        elseif (($suite.Kind -eq "ps1" -or $suite.Kind -eq "python") -and (-not [System.IO.File]::Exists($suite.Path))) {
            Write-Host ("[FAIL] Missing test file: {0}" -f $suite.Path) -ForegroundColor Red
            $results.Add([pscustomobject]@{
                Name     = $suite.Name
                Status   = "MISSING"
                Duration = "0.00s"
                ExitCode = 1
            })
            $anyFailed = $true
            continue
        }

        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $exitCode = 1
        $sawSkip = $false
        $sawPassOrFail = $false
        $prevEap = $ErrorActionPreference

        try {
            if ($suite.Kind -eq "encoding") {
                $exitCode = Invoke-EncodingAndSyntaxSuite -RepoRoot $repoRoot -AgyNode $agyNode
            }
            elseif ($suite.Kind -eq "python") {
                $py = Resolve-PlatformIoPython
                $ErrorActionPreference = "Continue"
                $hadPrevPyDontWrite = Test-Path Env:\PYTHONDONTWRITEBYTECODE
                $prevPyDontWrite = $env:PYTHONDONTWRITEBYTECODE
                $env:PYTHONDONTWRITEBYTECODE = "1"
                Push-Location -LiteralPath $repoRoot
                try {
                    & $py -B -m unittest -v "tests/test_serial_monitor.py" 2>&1 | ForEach-Object {
                        if ($_ -is [System.Management.Automation.ErrorRecord]) {
                            Write-Host $_.Exception.Message
                        }
                        else {
                            Write-Host $_.ToString()
                        }
                    }
                    $exitCode = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
                }
                finally {
                    Pop-Location
                    if ($hadPrevPyDontWrite) {
                        $env:PYTHONDONTWRITEBYTECODE = $prevPyDontWrite
                    }
                    else {
                        Remove-Item Env:\PYTHONDONTWRITEBYTECODE -ErrorAction SilentlyContinue
                    }
                }
            }
            elseif ($suite.Kind -eq "mjs-glob") {
                $ErrorActionPreference = "Continue"
                $hadPrevPyDontWrite = Test-Path Env:\PYTHONDONTWRITEBYTECODE
                $prevPyDontWrite = $env:PYTHONDONTWRITEBYTECODE
                $env:PYTHONDONTWRITEBYTECODE = "1"
                try {
                    $exitCode = 0
                    foreach ($mf in $matchedFiles) {
                        Write-Host ("  -> {0}" -f $mf.Name) -ForegroundColor DarkCyan
                        & $agyNode "--import=$loaderUri" --test $mf.FullName 2>&1 | ForEach-Object {
                            if ($_ -is [System.Management.Automation.ErrorRecord]) {
                                Write-Host $_.Exception.Message
                            }
                            else {
                                Write-Host $_.ToString()
                            }
                        }
                        $subExit = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
                        if ($subExit -ne 0) {
                            $exitCode = $subExit
                        }
                    }
                }
                finally {
                    if ($hadPrevPyDontWrite) {
                        $env:PYTHONDONTWRITEBYTECODE = $prevPyDontWrite
                    }
                    else {
                        Remove-Item Env:\PYTHONDONTWRITEBYTECODE -ErrorAction SilentlyContinue
                    }
                }
            }
            elseif ($suite.Kind -eq "ps1") {
                $ErrorActionPreference = "Continue"
                & $psExe -NoProfile -ExecutionPolicy Bypass -File $suite.Path 2>&1 | ForEach-Object {
                    $line = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_.ToString() }
                    if ($line -match '^\[SKIP\]') { $sawSkip = $true }
                    if ($line -match '^\[(PASS|FAIL)\]') { $sawPassOrFail = $true }
                    Write-Host $line
                }
                $exitCode = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
            }
        }
        finally {
            $ErrorActionPreference = $prevEap
            $sw.Stop()
        }

        $status = if ($exitCode -ne 0) {
            "FAIL"
        }
        elseif ($sawSkip -and (-not $sawPassOrFail)) {
            "SKIP"
        }
        else {
            "PASS"
        }
        if ($exitCode -ne 0) {
            $anyFailed = $true
        }
        $results.Add([pscustomobject]@{
            Name     = $suite.Name
            Status   = $status
            Duration = ("{0:N2}s" -f $sw.Elapsed.TotalSeconds)
            ExitCode = $exitCode
        })

        if ($status -eq "PASS") {
            Write-Host ("==> {0}: PASS ({1:N2}s)" -f $suite.Name, $sw.Elapsed.TotalSeconds) -ForegroundColor Green
        }
        elseif ($status -eq "SKIP") {
            Write-Host ("==> {0}: SKIP ({1:N2}s)" -f $suite.Name, $sw.Elapsed.TotalSeconds) -ForegroundColor Yellow
        }
        else {
            Write-Host ("==> {0}: FAIL (exit {1}, {2:N2}s)" -f $suite.Name, $exitCode, $sw.Elapsed.TotalSeconds) -ForegroundColor Red
        }
    }

    $overallSw.Stop()
}
finally {
    if ($addedPsModuleCache) {
        Remove-Item Env:\PSModuleAnalysisCachePath -ErrorAction SilentlyContinue
    }
    elseif ($null -ne $savedPsModuleCache) {
        $env:PSModuleAnalysisCachePath = $savedPsModuleCache
    }
}

Write-Host ""
Write-Host "========================================================================" -ForegroundColor Cyan
Write-Host ("  Programmatic Checks Summary (Total: {0:N2}s)" -f $overallSw.Elapsed.TotalSeconds) -ForegroundColor Cyan
Write-Host "========================================================================" -ForegroundColor Cyan
$results | Format-Table -AutoSize Name, Status, Duration, ExitCode | Out-String | Write-Host

if ($anyFailed) {
    exit 1
}
exit 0