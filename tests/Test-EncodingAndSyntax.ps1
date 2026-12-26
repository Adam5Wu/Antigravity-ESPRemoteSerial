#Requires -Version 5.1
<#
.SYNOPSIS
    Verifies UTF-8 BOM/no-BOM rules, PowerShell 5.1 syntax, JSON/manifest parity,
    Node/Python syntax checks, and DOCS_STYLE.md hygiene.
#>
[CmdletBinding(PositionalBinding = $false)]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Split-Path -Parent $PSScriptRoot).TrimEnd('\', '/')
$envResolversPath = Join-Path $repoRoot 'shared\ps\TestEnvResolvers.ps1'
if (-not [System.IO.File]::Exists($envResolversPath)) {
    throw "Missing shared TestEnvResolvers.ps1 at '$envResolversPath'."
}
. $envResolversPath

$utf8Strict = New-Object System.Text.UTF8Encoding($false, $true)
$errors = New-Object System.Collections.Generic.List[string]

$sharedPrefix = ($repoRoot + '\shared\').ToLowerInvariant()
$distPrefix = ($repoRoot + '\dist\').ToLowerInvariant()
$gitPrefix = ($repoRoot + '\.git\').ToLowerInvariant()
$nodePrefix = ($repoRoot + '\node_modules\').ToLowerInvariant()

$allFiles = @(
    Get-ChildItem -LiteralPath $repoRoot -Recurse -File -Force | Where-Object {
        $low = $_.FullName.ToLowerInvariant()
        (-not $low.StartsWith($sharedPrefix)) -and
        (-not $low.StartsWith($distPrefix)) -and
        (-not $low.StartsWith($gitPrefix)) -and
        (-not $low.StartsWith($nodePrefix)) -and
        ($low -notmatch '\\__pycache__(\\|$)') -and
        ($low -notmatch '\\\.(pytest|ruff)_cache(\\|$)')
    }
)

$psExtensions = @('.ps1', '.psd1', '.psm1')
$noBomExtensions = @('.json', '.mjs', '.js', '.py', '.md', '.yml', '.yaml', '.css', '.html', '.svg')
$noBomExactNames = @('.gitignore', '.gitmodules', 'LICENSE')

$checkedCount = 0
$mdFiles = New-Object System.Collections.Generic.List[object]
$jsonMap = @{}
$jsFiles = New-Object System.Collections.Generic.List[System.IO.FileInfo]
$pyFiles = New-Object System.Collections.Generic.List[System.IO.FileInfo]

foreach ($f in $allFiles) {
    $rel = $f.FullName.Substring($repoRoot.Length).TrimStart('\')
    $ext = $f.Extension.ToLowerInvariant()
    $isPs = $psExtensions -contains $ext
    $isNoBom = ($noBomExtensions -contains $ext) -or ($noBomExactNames -contains $f.Name)
    if (-not $isPs -and -not $isNoBom) {
        continue
    }

    $checkedCount++
    $bytes = [System.IO.File]::ReadAllBytes($f.FullName)
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)

    if ($isPs) {
        if (-not $hasBom) {
            $errors.Add("${rel}: expected UTF-8 BOM")
        }
        else {
            $payload = New-Object byte[] ($bytes.Length - 3)
            [Array]::Copy($bytes, 3, $payload, 0, $payload.Length)
            try { [void]$utf8Strict.GetString($payload) } catch { $errors.Add("${rel}: invalid UTF-8") }
        }

        $parseErrors = $null
        $tokens = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$parseErrors)
        if ($null -ne $parseErrors -and $parseErrors.Count -gt 0) {
            foreach ($pe in $parseErrors) {
                $errors.Add("${rel}:$($pe.Extent.StartLineNumber): $($pe.Message)")
            }
        }
    }
    else {
        if ($hasBom) {
            $errors.Add("${rel}: unexpected UTF-8 BOM")
        }
        try {
            $text = $utf8Strict.GetString($bytes)
            if ($ext -eq '.json') {
                $parsed = $text | ConvertFrom-Json
                if ($null -eq $parsed) {
                    $errors.Add("${rel}: parsed null JSON")
                }
                else {
                    $jsonMap[$rel.ToLowerInvariant()] = $parsed
                }
            }
            elseif ($ext -eq '.md') {
                $mdFiles.Add([pscustomobject]@{ Rel = $rel; Text = $text })
            }
            elseif ($ext -in @('.mjs', '.js')) {
                $jsFiles.Add($f)
            }
            elseif ($ext -eq '.py') {
                $pyFiles.Add($f)
            }
        }
        catch {
            $errors.Add("${rel}: $($_.Exception.Message)")
        }
    }
}

# Manifest & config parity checks
$pluginJson = $jsonMap['plugin.json']
$sidecarJson = $jsonMap['sidecars\monitor\sidecar.json']
$pkgJson = $jsonMap['sidecars\monitor\package.json']

if ($null -eq $pluginJson) {
    $errors.Add('Missing plugin.json')
}
else {
    if ($pluginJson.name -ne 'serial-monitor') {
        $errors.Add("plugin.json.name expected 'serial-monitor', got '$($pluginJson.name)'")
    }
    if (-not $pluginJson.PSObject.Properties['repository'] -or [string]::IsNullOrWhiteSpace([string]$pluginJson.repository)) {
        $errors.Add('plugin.json missing repository field')
    }
}

if ($null -eq $sidecarJson) {
    $errors.Add('Missing sidecars\monitor\sidecar.json')
}
elseif ($sidecarJson.ui_config.views[0].entrypoint -ne 'SIDECAR_UI_ENTRYPOINT_AUX_PANE') {
    $errors.Add("sidecar.json entrypoint expected 'SIDECAR_UI_ENTRYPOINT_AUX_PANE'")
}

if ($null -eq $pkgJson) {
    $errors.Add('Missing sidecars\monitor\package.json')
}
else {
    if ($pkgJson.type -ne 'module') {
        $errors.Add("sidecars/monitor/package.json type expected 'module', got '$($pkgJson.type)'")
    }
    if ($null -ne $pluginJson -and [string]$pkgJson.version -ne [string]$pluginJson.version) {
        $errors.Add("Version mismatch: plugin.json=$($pluginJson.version) vs package.json=$($pkgJson.version)")
    }
}

# Node.js syntax check on all .mjs/.js files
if ($jsFiles.Count -lt 3) {
    $errors.Add("Expected at least 3 .mjs/.js files, found $($jsFiles.Count)")
}
else {
    $nodeExe = Resolve-AgyNodeCommand -AllowSystemNodeFallback
    foreach ($jf in $jsFiles) {
        $prevEap = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $out = & $nodeExe --check $jf.FullName 2>&1
            $ec = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
        }
        finally {
            $ErrorActionPreference = $prevEap
        }
        if ($ec -ne 0) {
            $errors.Add("$($jf.Name): node --check failed (exit $ec): $($out | Out-String)")
        }
    }
}

# Python py_compile check (zero __pycache__ left in repo)
if ($pyFiles.Count -lt 1) {
    $errors.Add('Expected at least 1 .py file, found 0')
}
else {
    $pyExe = Resolve-PythonToolCommand
    $tempPycDir = Join-Path ([System.IO.Path]::GetTempPath()) ("esprs_pyc_" + [Guid]::NewGuid().ToString('N'))
    [void][System.IO.Directory]::CreateDirectory($tempPycDir)
    try {
        $idx = 0
        foreach ($pf in $pyFiles) {
            $idx++
            $pycOut = Join-Path $tempPycDir ("{0}_{1}.pyc" -f $idx, $pf.BaseName)
            $prevEap = $ErrorActionPreference
            try {
                $ErrorActionPreference = 'Continue'
                $out = & $pyExe -B -c "import py_compile, sys; py_compile.compile(sys.argv[1], cfile=sys.argv[2], doraise=True)" $pf.FullName $pycOut 2>&1
                $ec = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
            }
            finally {
                $ErrorActionPreference = $prevEap
            }
            if ($ec -ne 0) {
                $errors.Add("$($pf.Name): py_compile failed (exit $ec): $($out | Out-String)")
            }
        }
    }
    finally {
        Remove-Item -LiteralPath $tempPycDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# DOCS_STYLE.md checks
$forbiddenTokens = @('WIN11DEV', 'C:\Users\adam', 'C:/Users/adam', 'Model 5B', 'chip-unread-pill')
foreach ($mf in $mdFiles) {
    foreach ($tok in $forbiddenTokens) {
        if ($mf.Text.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $errors.Add("$($mf.Rel): contains forbidden token '$tok'")
        }
    }

    $noCodeBlocks = [regex]::Replace($mf.Text, '```[\s\S]*?```', ' ')
    $noFrontmatter = [regex]::Replace($noCodeBlocks, '\A---[\s\S]*?---\s*', ' ')
    $codeSpans = [regex]::Matches($noFrontmatter, '`[^`]+`')
    $plainProse = [regex]::Replace($noFrontmatter, '`[^`]+`', ' word ')
    $plainProse = [regex]::Replace($plainProse, '\[([^\]]+)\]\([^)]+\)', '$1')
    $words = @([regex]::Matches($plainProse, '\b[A-Za-z0-9_]+\b'))
    if ($words.Count -ge 40) {
        $density = ($codeSpans.Count / $words.Count) * 100.0
        if ($density -gt 15.0) {
            $errors.Add(("{0}: inline code span density {1:F1}/100 prose words exceeds 15 ({2} spans / {3} words)" -f $mf.Rel, $density, $codeSpans.Count, $words.Count))
        }
    }
}

$readmeEntry = $mdFiles | Where-Object { $_.Rel -ieq 'README.md' } | Select-Object -First 1
if ($null -eq $readmeEntry) {
    $errors.Add('Missing README.md')
}
else {
    foreach ($sec in @(
        '## Overview',
        '## Quick Start / Install',
        '## Usage',
        '## Configuration / Env Vars',
        '## Testing',
        '## Troubleshooting',
        '## Uninstall',
        '## License'
    )) {
        if ($readmeEntry.Text.IndexOf($sec, [System.StringComparison]::Ordinal) -lt 0) {
            $errors.Add("README.md missing required section '$sec'")
        }
    }
}

if ($errors.Count -gt 0) {
    foreach ($e in $errors) {
        Write-Host ("  [FAIL] {0}" -f $e) -ForegroundColor Red
    }
    exit 1
}

Write-Host ("Test-EncodingAndSyntax.ps1: checked {0} files, {1} markdown docs passed." -f $checkedCount, $mdFiles.Count) -ForegroundColor Green
exit 0
