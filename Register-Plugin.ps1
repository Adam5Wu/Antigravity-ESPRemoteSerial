#Requires -Version 5.1
<#
.SYNOPSIS
    Installs or updates serial-monitor in Antigravity's global plugins directory.

.DESCRIPTION
    By default, copies a complete, self-contained plugin bundle (manifest, license,
    optional README/CHANGELOG, docs/*.md, assets/* including panel screenshots, Python tools, skill,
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
$resolvedPluginRoot = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($PluginRoot)

$mirrorHelper = Join-Path $srcRoot 'shared\ps\Mirror-PluginFiles.ps1'
if (-not [System.IO.File]::Exists($mirrorHelper)) {
    throw "Missing required shared helper: '$mirrorHelper'. Initialize git submodules or unpack a release archive."
}
. $mirrorHelper

$linkRequiredRelPaths = @(
    'plugin.json',
    'LICENSE',
    'assets\logo.svg',
    'assets\panel-dark.png',
    'assets\panel-light.png',
    'skills\esp-remote-serial\SKILL.md',
    'tools\serial_monitor.py',
    'tools\pio_hub4com_rfc2217.py',
    'sidecars\monitor\sidecar.json'
)

$copyRequired = New-Object 'System.Collections.Generic.List[string]'
foreach ($req in ($linkRequiredRelPaths + @(
    'sidecars\monitor\package.json',
    'sidecars\monitor\main.mjs',
    'sidecars\monitor\index.html',
    'sidecars\monitor\styles.css',
    'sidecars\monitor\app.js',
    'shared\js\sidecarBootstrap.mjs',
    'shared\js\dataDir.mjs',
    'shared\js\fsAtomic.mjs',
    'shared\js\classicUiBundle.mjs',
    'shared\ui\sidecarClient.js',
    'shared\ui\themeSync.js',
    'shared\ui\themeTokens.css',
    'shared\ui\twoClickArm.js',
    'shared\ui\toast.js',
    'shared\ui\components.css',
    'shared\py\antigravity_common\__init__.py',
    'shared\py\antigravity_common\data_dir.py'
))) {
    if (-not $copyRequired.Contains($req)) {
        [void]$copyRequired.Add($req)
    }
}

if (-not $LinkSource) {
    $srcPkgDir = Join-Path $srcRoot 'tools\_serial_monitor'
    if ([System.IO.Directory]::Exists($srcPkgDir)) {
        foreach ($pyMod in @(Get-ChildItem -LiteralPath $srcPkgDir -Filter '*.py' -File | Sort-Object Name)) {
            [void]$copyRequired.Add("tools\_serial_monitor\$($pyMod.Name)")
        }
    }
    $srcSidecarDir = Join-Path $srcRoot 'sidecars\monitor'
    if ([System.IO.Directory]::Exists($srcSidecarDir)) {
        foreach ($mjsMod in @(Get-ChildItem -LiteralPath $srcSidecarDir -Filter '*.mjs' -File | Sort-Object Name)) {
            $relMjs = "sidecars\monitor\$($mjsMod.Name)"
            if (-not $copyRequired.Contains($relMjs)) {
                [void]$copyRequired.Add($relMjs)
            }
        }
    }
    $srcUiDir = Join-Path $srcRoot 'sidecars\monitor\ui'
    if ([System.IO.Directory]::Exists($srcUiDir)) {
        foreach ($uiMod in @(Get-ChildItem -LiteralPath $srcUiDir -Filter '*.js' -File | Sort-Object Name)) {
            [void]$copyRequired.Add("sidecars\monitor\ui\$($uiMod.Name)")
        }
    }
}

$forbiddenRelPaths = @(
    'shared\.git',
    'shared\test',
    'shared\tests'
)

Invoke-AgyPluginRegistration `
    -SourceRoot $srcRoot `
    -PluginRoot $resolvedPluginRoot `
    -PluginId 'serial-monitor' `
    -SidecarManifestRelPath 'sidecars\monitor\sidecar.json' `
    -SidecarEntryRelPath 'sidecars\monitor\main.mjs' `
    -BaseBundleFiles @('plugin.json', 'LICENSE', 'assets\logo.svg', 'skills\esp-remote-serial\SKILL.md') `
    -OptionalFiles @('README.md', 'CHANGELOG.md') `
    -ExtraBundleFiles @(
        'tools\serial_monitor.py',
        'tools\pio_hub4com_rfc2217.py',
        'sidecars\monitor\package.json',
        'sidecars\monitor\index.html',
        'sidecars\monitor\styles.css',
        'sidecars\monitor\app.js'
    ) `
    -MirrorDirs @('skills\esp-remote-serial') `
    -HasToolsDir $true `
    -LinkToolsDir $true `
    -LinkSharedDir $false `
    -ExtraSharedPy @('antigravity_common\__init__.py', 'antigravity_common\data_dir.py') `
    -PreserveSidecarPatterns @('runtime.json', '*.log') `
    -SyncTimestampEnvVar 'SERIAL_MONITOR_SYNCED_AT' `
    -RequiredRelPaths @($copyRequired.ToArray()) `
    -LinkRequiredRelPaths $linkRequiredRelPaths `
    -ForbiddenRelPaths $forbiddenRelPaths `
    -LinkForbiddenRelPaths $forbiddenRelPaths `
    -LinkSource:$LinkSource `
    -Force:$Force
