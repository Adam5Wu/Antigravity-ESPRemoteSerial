#Requires -Version 5.1
<#
.SYNOPSIS
    Installs or updates serial-monitor in Antigravity's global plugins directory.

.DESCRIPTION
    By default, copies a complete, self-contained plugin bundle (manifest, license,
    optional README/CHANGELOG, docs/*.md, assets/logo.svg, Python tools, skill,
    sidecar monitor/UI, and required shared runtime helpers) into the target plugin root,
    prunes stale bundle files and __pycache__ artifacts, and atomically writes
    `sidecars\monitor\sidecar.json` (UTF-8 without BOM) from source metadata.

    Pass `-LinkSource` during active development in a worktree to point `sidecar.json`
    directly at this checkout's `sidecars/monitor/main.mjs`, prune stale copied sidecar
    files, and create an NTFS directory junction for `tools/` so edits take effect immediately.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [Parameter(Mandatory = $false)]
    [Alias('PluginDir')]
    [string]$PluginRoot = (Join-Path $HOME '.gemini\config\plugins\serial-monitor'),

    [Parameter(Mandatory = $false)]
    [switch]$LinkSource,

    [Parameter(Mandatory = $false)]
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($PluginRoot)) {
    throw 'PluginRoot must not be empty.'
}

$srcRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $MyInvocation.MyCommand.Path)).Path.TrimEnd('\', '/')
$regDir = [System.IO.Path]::GetFullPath($PSCmdlet.GetUnresolvedProviderPathFromPSPath($PluginRoot)).TrimEnd('\', '/')

if ($srcRoot.Equals($regDir, [System.StringComparison]::OrdinalIgnoreCase)) {
    Write-Host "Repository is already located at '$regDir'; skipping bundle copy." -ForegroundColor Green
    exit 0
}

$mirrorHelper = Join-Path $srcRoot 'shared\ps\Mirror-PluginFiles.ps1'
if (-not [System.IO.File]::Exists($mirrorHelper)) {
    throw "Missing required shared helper: '$mirrorHelper'. Initialize git submodules or unpack a release archive."
}
. $mirrorHelper

Assert-SafePluginRoot -PluginRoot $regDir -ExpectedPluginId 'serial-monitor' -AllowForce:$Force

$utf8Strict = New-Object System.Text.UTF8Encoding($false, $true)
$srcSidecarDir = Join-Path $srcRoot 'sidecars\monitor'
$sidecarSrcPath = Join-Path $srcSidecarDir 'sidecar.json'
if (-not [System.IO.File]::Exists($sidecarSrcPath)) {
    throw "Missing source sidecar manifest: '$sidecarSrcPath'"
}
$sidecarTemplate = ([System.IO.File]::ReadAllText($sidecarSrcPath, $utf8Strict)) | ConvertFrom-Json
if ($null -eq $sidecarTemplate) {
    throw "Parsed null JSON from '$sidecarSrcPath'."
}

$requiredSourceRelPaths = New-Object 'System.Collections.Generic.List[string]'
foreach ($req in @(
    'plugin.json',
    'LICENSE',
    'assets\logo.svg',
    'skills\esp-remote-serial\SKILL.md',
    'tools\serial_monitor.py',
    'tools\pio_hub4com_rfc2217.py',
    'sidecars\monitor\sidecar.json',
    'sidecars\monitor\main.mjs'
)) {
    [void]$requiredSourceRelPaths.Add($req)
}

$sharedRuntimeFiles = @(
    'shared\js\sidecarBootstrap.mjs',
    'shared\js\dataDir.mjs',
    'shared\ui\twoClickArm.js',
    'shared\py\antigravity_common\__init__.py',
    'shared\py\antigravity_common\data_dir.py'
)

if (-not $LinkSource) {
    foreach ($f in @('package.json', 'index.html', 'styles.css', 'app.js')) {
        [void]$requiredSourceRelPaths.Add("sidecars\monitor\$f")
    }
    foreach ($sf in $sharedRuntimeFiles) {
        [void]$requiredSourceRelPaths.Add($sf)
    }
}

foreach ($rel in $requiredSourceRelPaths) {
    $fullSrc = Join-Path $srcRoot $rel
    if (-not [System.IO.File]::Exists($fullSrc)) {
        throw "Required plugin source file not found: $fullSrc"
    }
}

$normSrcRoot = $srcRoot -replace '\\', '/'
$sidecarArgs = if ($LinkSource) {
    @("$normSrcRoot/sidecars/monitor/main.mjs")
}
else {
    @('main.mjs')
}
$targetDesc = if ($LinkSource) {
    "$normSrcRoot/sidecars/monitor/main.mjs (linked)"
}
else {
    "$regDir\sidecars\monitor\main.mjs (self-contained)"
}

$sidecarObj = [ordered]@{}
foreach ($prop in $sidecarTemplate.PSObject.Properties) {
    if ($prop.Name -eq 'args' -or $prop.Name -eq 'env') {
        continue
    }
    $sidecarObj[$prop.Name] = $prop.Value
}

$sidecarEnv = [ordered]@{}
if ($sidecarTemplate.PSObject.Properties['env'] -and $null -ne $sidecarTemplate.env) {
    foreach ($ep in $sidecarTemplate.env.PSObject.Properties) {
        if ($ep.Name -eq 'SERIAL_MONITOR_SCRIPT') {
            continue
        }
        $sidecarEnv[$ep.Name] = $ep.Value
    }
}
$sidecarEnv['SERIAL_MONITOR_SYNCED_AT'] = [DateTime]::UtcNow.ToString('o')

$orderedSidecar = [ordered]@{}
$orderedSidecar['command'] = if ($sidecarObj.Contains('command')) { $sidecarObj['command'] } else { 'node' }
$orderedSidecar['args'] = [string[]]@($sidecarArgs)
$orderedSidecar['restart_policy'] = if ($sidecarObj.Contains('restart_policy')) { $sidecarObj['restart_policy'] } else { 'always' }
$orderedSidecar['env'] = $sidecarEnv
foreach ($k in $sidecarObj.Keys) {
    if ($k -notin @('command', 'args', 'restart_policy')) {
        $orderedSidecar[$k] = $sidecarObj[$k]
    }
}

$baseBundleFiles = @(
    'plugin.json',
    'LICENSE',
    'assets\logo.svg',
    'skills\esp-remote-serial\SKILL.md'
)
$optionalFiles = @('README.md', 'CHANGELOG.md')
$mirrorDirs = @('skills\esp-remote-serial')
$srcDocsDir = Join-Path $srcRoot 'docs'
$hasSrcDocs = [System.IO.Directory]::Exists($srcDocsDir) -and (@(Get-ChildItem -LiteralPath $srcDocsDir -File -ErrorAction SilentlyContinue).Count -gt 0)
if ($hasSrcDocs) {
    $mirrorDirs += 'docs'
}
$preservePaths = @('sidecars\monitor\sidecar.json')

$requiredLayout = New-Object 'System.Collections.Generic.List[string]'
foreach ($req in @(
    'plugin.json',
    'LICENSE',
    'assets\logo.svg',
    'skills\esp-remote-serial\SKILL.md',
    'tools\serial_monitor.py',
    'tools\pio_hub4com_rfc2217.py',
    'sidecars\monitor\sidecar.json'
)) {
    [void]$requiredLayout.Add($req)
}

$srcToolsDir = Join-Path $srcRoot 'tools'
$destToolsDir = Join-Path $regDir 'tools'

if ($LinkSource) {
    if (-not [System.IO.Directory]::Exists($regDir)) {
        [void][System.IO.Directory]::CreateDirectory($regDir)
    }
    Remove-DirectoryReparseSafe -Path $destToolsDir
    New-Item -ItemType Junction -Path $destToolsDir -Target $srcToolsDir | Out-Null

    $destSharedDir = Join-Path $regDir 'shared'
    if (Test-Path -LiteralPath $destSharedDir) {
        Remove-DirectoryReparseSafe -Path $destSharedDir
    }

    $bundleFiles = $baseBundleFiles
    $pruneDirs = @('assets', 'sidecars\monitor', 'skills')
    if ($hasSrcDocs) { $pruneDirs += 'docs' }
}
else {
    if (Test-Path -LiteralPath $destToolsDir) {
        $toolsItem = Get-Item -LiteralPath $destToolsDir -Force
        if ((($toolsItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) -or (-not $toolsItem.PSIsContainer)) {
            Remove-DirectoryReparseSafe -Path $destToolsDir
        }
    }

    $sidecarMjsFiles = @(
        Get-ChildItem -LiteralPath $srcSidecarDir -Filter '*.mjs' -File |
            Sort-Object Name |
            ForEach-Object { "sidecars\monitor\$($_.Name)" }
    )
    $sidecarStaticFiles = @(
        'sidecars\monitor\package.json',
        'sidecars\monitor\index.html',
        'sidecars\monitor\styles.css',
        'sidecars\monitor\app.js'
    )
    $toolEntryFiles = @(
        'tools\serial_monitor.py',
        'tools\pio_hub4com_rfc2217.py'
    )

    $bundleFiles = $baseBundleFiles + $toolEntryFiles + $sidecarStaticFiles + $sidecarMjsFiles + $sharedRuntimeFiles
    $srcPkgDir = Join-Path $srcToolsDir '_serial_monitor'
    if ([System.IO.Directory]::Exists($srcPkgDir)) {
        $mirrorDirs += 'tools\_serial_monitor'
        foreach ($pyMod in @(Get-ChildItem -LiteralPath $srcPkgDir -Filter '*.py' -File | Sort-Object Name)) {
            [void]$requiredLayout.Add("tools\_serial_monitor\$($pyMod.Name)")
        }
    }
    $srcUiDir = Join-Path $srcSidecarDir 'ui'
    if ([System.IO.Directory]::Exists($srcUiDir)) {
        $mirrorDirs += 'sidecars\monitor\ui'
        foreach ($uiMod in @(Get-ChildItem -LiteralPath $srcUiDir -Filter '*.js' -File | Sort-Object Name)) {
            [void]$requiredLayout.Add("sidecars\monitor\ui\$($uiMod.Name)")
        }
    }
    $pruneDirs = @('assets', 'shared', 'sidecars\monitor', 'skills', 'tools')
    if ($hasSrcDocs) { $pruneDirs += 'docs' }

    foreach ($rf in ($sidecarStaticFiles + $sidecarMjsFiles + $sharedRuntimeFiles)) {
        [void]$requiredLayout.Add($rf)
    }
}

[void](Sync-PluginBundleFiles `
    -SourceRoot $srcRoot `
    -DestRoot $regDir `
    -BundleFiles $bundleFiles `
    -OptionalFiles $optionalFiles `
    -MirrorDirs $mirrorDirs `
    -PruneDirs $pruneDirs `
    -PreserveDestRelPaths $preservePaths)

if (-not $hasSrcDocs) {
    $destDocsDir = Join-Path $regDir 'docs'
    if (Test-Path -LiteralPath $destDocsDir) {
        Remove-DirectoryReparseSafe -Path $destDocsDir
    }
}

foreach ($optTop in $optionalFiles) {
    $srcTop = Join-Path $srcRoot $optTop
    $dstTop = Join-Path $regDir $optTop
    if ((-not [System.IO.File]::Exists($srcTop)) -and [System.IO.File]::Exists($dstTop)) {
        Remove-Item -LiteralPath $dstTop -Force
    }
}

Write-TextAtomicUtf8NoBom -Path (Join-Path $regDir 'sidecars\monitor\sidecar.json') -Content (($orderedSidecar | ConvertTo-Json -Depth 8) + "`n")

[void](Test-PluginRegisteredLayout `
    -PluginRoot $regDir `
    -RequiredRelPaths @($requiredLayout.ToArray()) `
    -ForbiddenRelPaths @('assets\panel-dark.png', 'assets\panel-light.png', 'shared\.git', 'shared\test', 'shared\tests') `
    -ThrowOnFailure)

Write-Host "Registered plugin 'serial-monitor' -> $targetDesc" -ForegroundColor Green
