#Requires -Version 5.1
<#
.SYNOPSIS
    Installs or updates serial-monitor in Antigravity's global plugins directory.

.DESCRIPTION
    By default, copies a complete, self-contained plugin bundle (manifest, optional
    README/LICENSE/CHANGELOG, docs/*.md, assets/logo.svg, Python tools, skill, and
    sidecar monitor/UI) into `$HOME\.gemini\config\plugins\serial-monitor`, prunes stale
    bundle files and empty subdirectories bottom-up, and atomically writes
    `sidecars\monitor\sidecar.json` (UTF-8 without BOM) with `SERIAL_MONITOR_SYNCED_AT`.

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

$srcRoot = (Resolve-Path -LiteralPath (Split-Path -Parent $MyInvocation.MyCommand.Path)).Path
$regDir = [System.IO.Path]::GetFullPath($PSCmdlet.GetUnresolvedProviderPathFromPSPath($PluginRoot))
$sameLocation = $srcRoot.TrimEnd('\', '/').Equals($regDir.TrimEnd('\', '/'), [System.StringComparison]::OrdinalIgnoreCase)

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$utf8Strict = New-Object System.Text.UTF8Encoding($false, $true)

function Remove-DirOrJunctionSafe {
    param([Parameter(Mandatory = $true)][string]$TargetPath)
    if (-not (Test-Path -LiteralPath $TargetPath)) {
        return
    }
    $item = Get-Item -LiteralPath $TargetPath -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        [System.IO.Directory]::Delete($TargetPath, $false)
    }
    elseif ($item.PSIsContainer) {
        Remove-Item -LiteralPath $TargetPath -Recurse -Force
    }
    else {
        Remove-Item -LiteralPath $TargetPath -Force
    }
}

function Assert-SafePluginRoot {
    param(
        [Parameter(Mandatory = $true)][string]$TargetDir,
        [Parameter(Mandatory = $false)][switch]$AllowForce
    )

    if ($AllowForce) {
        return
    }

    $defaultPluginsRoot = [System.IO.Path]::GetFullPath((Join-Path $HOME '.gemini\config\plugins')).TrimEnd('\', '/')
    $normTarget = $TargetDir.TrimEnd('\', '/')
    if ($normTarget.StartsWith(($defaultPluginsRoot + '\'), [System.StringComparison]::OrdinalIgnoreCase)) {
        return
    }

    if (-not (Test-Path -LiteralPath $TargetDir)) {
        return
    }

    if (-not (Test-Path -LiteralPath $TargetDir -PathType Container)) {
        throw "Refusing to modify non-directory PluginRoot '$TargetDir' outside '$defaultPluginsRoot'. Pass -Force to override."
    }

    $entries = @([System.IO.Directory]::GetFileSystemEntries($TargetDir))
    if ($entries.Count -eq 0) {
        return
    }

    $existingManifest = Join-Path $TargetDir 'plugin.json'
    if (Test-Path -LiteralPath $existingManifest -PathType Leaf) {
        try {
            $parsedManifest = ([System.IO.File]::ReadAllText($existingManifest, $utf8Strict)) | ConvertFrom-Json
            if ($null -ne $parsedManifest -and $parsedManifest.PSObject.Properties['name'] -and ([string]$parsedManifest.name -eq 'serial-monitor')) {
                return
            }
        }
        catch {}
    }

    throw "Refusing to modify or prune non-empty directory '$TargetDir' outside '$defaultPluginsRoot' without a 'serial-monitor' plugin.json. Pass -Force to override."
}

function Test-ExcludedMirrorEntry {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $false)][string[]]$ExcludeNames = @(),
        [Parameter(Mandatory = $false)][string[]]$ExcludePatterns = @()
    )

    foreach ($ex in $ExcludeNames) {
        if ($Name.Equals($ex, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    foreach ($pat in $ExcludePatterns) {
        if ($Name -ilike $pat) {
            return $true
        }
    }
    return $false
}

function Remove-EmptySubdirectoriesBottomUp {
    param(
        [Parameter(Mandatory = $true)][string]$RootDir,
        [Parameter(Mandatory = $false)][string[]]$ExcludeNames = @()
    )

    if (-not (Test-Path -LiteralPath $RootDir -PathType Container)) {
        return
    }
    $rootItem = Get-Item -LiteralPath $RootDir -Force
    if (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return
    }

    $dirInfo = New-Object System.IO.DirectoryInfo($RootDir)
    foreach ($sub in $dirInfo.GetDirectories()) {
        if (($sub.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            continue
        }
        if (Test-ExcludedMirrorEntry -Name $sub.Name -ExcludeNames $ExcludeNames) {
            continue
        }
        Remove-EmptySubdirectoriesBottomUp -RootDir $sub.FullName -ExcludeNames $ExcludeNames
        try {
            $remaining = @([System.IO.Directory]::GetFileSystemEntries($sub.FullName))
            if ($remaining.Count -eq 0) {
                [System.IO.Directory]::Delete($sub.FullName, $false)
            }
        }
        catch {}
    }
}

function Prune-StaleMirrorEntries {
    param(
        [Parameter(Mandatory = $true)][string]$DestDir,
        [Parameter(Mandatory = $true)][System.Collections.Generic.HashSet[string]]$ExpectedRelPaths,
        [Parameter(Mandatory = $false)][string[]]$ExcludeNames = @('node_modules', '.git', 'runtime.json'),
        [Parameter(Mandatory = $false)][string[]]$ExcludePatterns = @('*.log')
    )

    if (-not (Test-Path -LiteralPath $DestDir -PathType Container)) {
        return
    }
    $destItem = Get-Item -LiteralPath $DestDir -Force
    if (($destItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return
    }

    $normDest = [System.IO.Path]::GetFullPath($DestDir).TrimEnd('\', '/')
    $stack = New-Object 'System.Collections.Generic.Stack[System.IO.DirectoryInfo]'
    $stack.Push((New-Object System.IO.DirectoryInfo($normDest)))

    while ($stack.Count -gt 0) {
        $cur = $stack.Pop()
        foreach ($sub in $cur.GetDirectories()) {
            if (($sub.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                continue
            }
            if (Test-ExcludedMirrorEntry -Name $sub.Name -ExcludeNames $ExcludeNames) {
                continue
            }
            $stack.Push($sub)
        }
        foreach ($file in $cur.GetFiles()) {
            if (Test-ExcludedMirrorEntry -Name $file.Name -ExcludeNames $ExcludeNames -ExcludePatterns $ExcludePatterns) {
                continue
            }
            $rel = $file.FullName.Substring($normDest.Length).TrimStart('\')
            if (-not $ExpectedRelPaths.Contains($rel)) {
                [System.IO.File]::Delete($file.FullName)
            }
        }
    }

    Remove-EmptySubdirectoriesBottomUp -RootDir $normDest -ExcludeNames $ExcludeNames
}

function Sync-DirectoryMirror {
    param(
        [Parameter(Mandatory = $true)][string]$SourceDir,
        [Parameter(Mandatory = $true)][string]$DestDir,
        [Parameter(Mandatory = $false)][string[]]$ExcludeNames = @('node_modules', '__pycache__', '.git', 'runtime.json'),
        [Parameter(Mandatory = $false)][string[]]$ExcludePatterns = @('*.log'),
        [Parameter(Mandatory = $false)][string[]]$ExcludeSourceRelPaths = @(),
        [Parameter(Mandatory = $false)][string[]]$PreserveDestRelPaths = @()
    )

    $normSrc = [System.IO.Path]::GetFullPath($SourceDir).TrimEnd('\', '/')
    $normDest = [System.IO.Path]::GetFullPath($DestDir).TrimEnd('\', '/')

    if (Test-Path -LiteralPath $normDest) {
        $destItem = Get-Item -LiteralPath $normDest -Force
        if (($destItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            [System.IO.Directory]::Delete($normDest, $false)
        }
        elseif (-not $destItem.PSIsContainer) {
            Remove-Item -LiteralPath $normDest -Force
        }
    }
    if (-not (Test-Path -LiteralPath $normDest -PathType Container)) {
        New-Item -ItemType Directory -Path $normDest -Force | Out-Null
    }

    $skipSrcSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($sr in $ExcludeSourceRelPaths) {
        if (-not [string]::IsNullOrWhiteSpace($sr)) {
            [void]$skipSrcSet.Add(($sr -replace '/', '\').TrimStart('\'))
        }
    }

    $expectedRelPaths = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($pr in $PreserveDestRelPaths) {
        if (-not [string]::IsNullOrWhiteSpace($pr)) {
            [void]$expectedRelPaths.Add(($pr -replace '/', '\').TrimStart('\'))
        }
    }

    $stack = New-Object 'System.Collections.Generic.Stack[System.IO.DirectoryInfo]'
    $stack.Push((New-Object System.IO.DirectoryInfo($normSrc)))

    while ($stack.Count -gt 0) {
        $cur = $stack.Pop()
        foreach ($sub in $cur.GetDirectories()) {
            if (($sub.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                continue
            }
            if (Test-ExcludedMirrorEntry -Name $sub.Name -ExcludeNames $ExcludeNames) {
                continue
            }
            $stack.Push($sub)
        }
        foreach ($file in $cur.GetFiles()) {
            if (Test-ExcludedMirrorEntry -Name $file.Name -ExcludeNames $ExcludeNames -ExcludePatterns $ExcludePatterns) {
                continue
            }
            $rel = $file.FullName.Substring($normSrc.Length).TrimStart('\')
            if ($skipSrcSet.Contains($rel)) {
                continue
            }
            $destFile = Join-Path $normDest $rel
            $destParent = Split-Path -Parent $destFile
            if (-not [System.IO.Directory]::Exists($destParent)) {
                [System.IO.Directory]::CreateDirectory($destParent) | Out-Null
            }
            [System.IO.File]::Copy($file.FullName, $destFile, $true)
            [void]$expectedRelPaths.Add($rel)
        }
    }

    Prune-StaleMirrorEntries -DestDir $normDest -ExpectedRelPaths $expectedRelPaths -ExcludeNames $ExcludeNames -ExcludePatterns $ExcludePatterns
}

if ($sameLocation) {
    Write-Host "Repository is already located at '$regDir'; skipping bundle copy." -ForegroundColor Green
    return
}

$requiredSourceRelPaths = New-Object 'System.Collections.Generic.List[string]'
$requiredSourceRelPaths.Add('plugin.json') | Out-Null
$requiredSourceRelPaths.Add('assets\logo.svg') | Out-Null
$requiredSourceRelPaths.Add('skills\esp-remote-serial\SKILL.md') | Out-Null
$requiredSourceRelPaths.Add('tools\serial_monitor.py') | Out-Null
$requiredSourceRelPaths.Add('tools\pio_hub4com_rfc2217.py') | Out-Null
$requiredSourceRelPaths.Add('sidecars\monitor\sidecar.json') | Out-Null

if ($LinkSource) {
    $requiredSourceRelPaths.Add('sidecars\monitor\main.mjs') | Out-Null
}
else {
    foreach ($f in @('package.json', 'main.mjs', 'index.html', 'styles.css', 'app.js')) {
        $requiredSourceRelPaths.Add("sidecars\monitor\$f") | Out-Null
    }
}

foreach ($rel in $requiredSourceRelPaths) {
    $fullSrc = Join-Path $srcRoot $rel
    if (-not (Test-Path -LiteralPath $fullSrc -PathType Leaf)) {
        throw "Required plugin source file not found: $fullSrc"
    }
}

Assert-SafePluginRoot -TargetDir $regDir -AllowForce:$Force

foreach ($d in @($regDir, (Join-Path $regDir 'assets'), (Join-Path $regDir 'sidecars\monitor'))) {
    if (-not (Test-Path -LiteralPath $d -PathType Container)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

# Top-level manifest + optional docs/license
Copy-Item -LiteralPath (Join-Path $srcRoot 'plugin.json') -Destination (Join-Path $regDir 'plugin.json') -Force
foreach ($optTop in @('README.md', 'LICENSE', 'CHANGELOG.md')) {
    $srcTop = Join-Path $srcRoot $optTop
    $dstTop = Join-Path $regDir $optTop
    if (Test-Path -LiteralPath $srcTop -PathType Leaf) {
        Copy-Item -LiteralPath $srcTop -Destination $dstTop -Force
    }
    elseif (Test-Path -LiteralPath $dstTop -PathType Leaf) {
        Remove-Item -LiteralPath $dstTop -Force
    }
}

# assets\: copy logo.svg only (exclude panel-dark.png / panel-light.png) and prune stale entries
$destAssetsDir = Join-Path $regDir 'assets'
Copy-Item -LiteralPath (Join-Path $srcRoot 'assets\logo.svg') -Destination (Join-Path $destAssetsDir 'logo.svg') -Force
$expectedAssets = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
[void]$expectedAssets.Add('logo.svg')
Prune-StaleMirrorEntries -DestDir $destAssetsDir -ExpectedRelPaths $expectedAssets -ExcludeNames @() -ExcludePatterns @()

# docs\: dynamic glob *.md (prune stale docs/empty dirs or remove docs/ if absent)
$srcDocsDir = Join-Path $srcRoot 'docs'
$destDocsDir = Join-Path $regDir 'docs'
if (Test-Path -LiteralPath $srcDocsDir -PathType Container) {
    $docFiles = @(Get-ChildItem -LiteralPath $srcDocsDir -Filter '*.md' -File)
    if ($docFiles.Count -gt 0) {
        if (-not (Test-Path -LiteralPath $destDocsDir -PathType Container)) {
            New-Item -ItemType Directory -Path $destDocsDir -Force | Out-Null
        }
        $expectedDocs = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($df in $docFiles) {
            Copy-Item -LiteralPath $df.FullName -Destination (Join-Path $destDocsDir $df.Name) -Force
            [void]$expectedDocs.Add($df.Name)
        }
        Prune-StaleMirrorEntries -DestDir $destDocsDir -ExpectedRelPaths $expectedDocs -ExcludeNames @() -ExcludePatterns @()
    }
    elseif (Test-Path -LiteralPath $destDocsDir) {
        Remove-DirOrJunctionSafe -TargetPath $destDocsDir
    }
}
elseif (Test-Path -LiteralPath $destDocsDir) {
    Remove-DirOrJunctionSafe -TargetPath $destDocsDir
}

# skills\esp-remote-serial\
Sync-DirectoryMirror `
    -SourceDir (Join-Path $srcRoot 'skills\esp-remote-serial') `
    -DestDir (Join-Path $regDir 'skills\esp-remote-serial') `
    -ExcludeNames @('node_modules', '.git', 'runtime.json') `
    -ExcludePatterns @('*.log')

# tools\ & sidecars\monitor\
$srcToolsDir = Join-Path $srcRoot 'tools'
$destToolsDir = Join-Path $regDir 'tools'
$srcSidecarDir = Join-Path $srcRoot 'sidecars\monitor'
$destSidecarDir = Join-Path $regDir 'sidecars\monitor'

if ($LinkSource) {
    Remove-DirOrJunctionSafe -TargetPath $destToolsDir
    New-Item -ItemType Junction -Path $destToolsDir -Target $srcToolsDir | Out-Null

    # Prune any previously copied sidecar files/subdirs so only sidecar.json (+ runtime logs/state) remains
    $keepSidecar = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    [void]$keepSidecar.Add('sidecar.json')
    Prune-StaleMirrorEntries `
        -DestDir $destSidecarDir `
        -ExpectedRelPaths $keepSidecar `
        -ExcludeNames @('node_modules', '.git', 'runtime.json') `
        -ExcludePatterns @('*.log')

    $normSrcRoot = $srcRoot -replace '\\', '/'
    $sidecarArgs = @("$normSrcRoot/sidecars/monitor/main.mjs")
    $targetDesc = "$normSrcRoot/sidecars/monitor/main.mjs (linked)"
}
else {
    # Switching back from -LinkSource or fresh install: safely remove junction without touching source tools/
    if (Test-Path -LiteralPath $destToolsDir) {
        $toolsItem = Get-Item -LiteralPath $destToolsDir -Force
        if ((($toolsItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) -or (-not $toolsItem.PSIsContainer)) {
            Remove-DirOrJunctionSafe -TargetPath $destToolsDir
        }
    }
    if (-not (Test-Path -LiteralPath $destToolsDir -PathType Container)) {
        New-Item -ItemType Directory -Path $destToolsDir -Force | Out-Null
    }

    $expectedTools = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($toolFile in @('serial_monitor.py', 'pio_hub4com_rfc2217.py')) {
        Copy-Item -LiteralPath (Join-Path $srcToolsDir $toolFile) -Destination (Join-Path $destToolsDir $toolFile) -Force
        [void]$expectedTools.Add($toolFile)
    }

    $srcPkgDir = Join-Path $srcToolsDir '_serial_monitor'
    if (Test-Path -LiteralPath $srcPkgDir -PathType Container) {
        $destPkgDir = Join-Path $destToolsDir '_serial_monitor'
        if (-not (Test-Path -LiteralPath $destPkgDir -PathType Container)) {
            New-Item -ItemType Directory -Path $destPkgDir -Force | Out-Null
        }
        foreach ($pyMod in @(Get-ChildItem -LiteralPath $srcPkgDir -Filter '*.py' -File)) {
            Copy-Item -LiteralPath $pyMod.FullName -Destination (Join-Path $destPkgDir $pyMod.Name) -Force
            [void]$expectedTools.Add("_serial_monitor\$($pyMod.Name)")
        }
    }

    # Explicitly do NOT exclude '__pycache__' so stale/empty tools\__pycache__\ is pruned bottom-up
    Prune-StaleMirrorEntries `
        -DestDir $destToolsDir `
        -ExpectedRelPaths $expectedTools `
        -ExcludeNames @('node_modules', '.git') `
        -ExcludePatterns @()

    $expectedSidecar = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    [void]$expectedSidecar.Add('sidecar.json')

    foreach ($staticFile in @('package.json', 'index.html', 'styles.css', 'app.js')) {
        Copy-Item -LiteralPath (Join-Path $srcSidecarDir $staticFile) -Destination (Join-Path $destSidecarDir $staticFile) -Force
        [void]$expectedSidecar.Add($staticFile)
    }
    foreach ($mjsFile in @(Get-ChildItem -LiteralPath $srcSidecarDir -Filter '*.mjs' -File)) {
        Copy-Item -LiteralPath $mjsFile.FullName -Destination (Join-Path $destSidecarDir $mjsFile.Name) -Force
        [void]$expectedSidecar.Add($mjsFile.Name)
    }

    Prune-StaleMirrorEntries `
        -DestDir $destSidecarDir `
        -ExpectedRelPaths $expectedSidecar `
        -ExcludeNames @('node_modules', '.git', 'runtime.json') `
        -ExcludePatterns @('*.log')

    $sidecarArgs = @('main.mjs')
    $targetDesc = (Join-Path $regDir 'sidecars\monitor\main.mjs') + ' (self-contained)'
}

# Atomic sidecar.json patch: preserve all source keys, patch args & env.SERIAL_MONITOR_SYNCED_AT, omit SERIAL_MONITOR_SCRIPT
$srcSidecarPath = Join-Path $srcSidecarDir 'sidecar.json'
$srcSidecarJson = [System.IO.File]::ReadAllText($srcSidecarPath, $utf8Strict)
$sidecarObj = $srcSidecarJson | ConvertFrom-Json
if ($null -eq $sidecarObj) {
    throw "Parsed null JSON from '$srcSidecarPath'."
}

$sidecarObj | Add-Member -NotePropertyName args -NotePropertyValue ([string[]]@($sidecarArgs)) -Force
if (-not $sidecarObj.PSObject.Properties['env'] -or $null -eq $sidecarObj.env) {
    $sidecarObj | Add-Member -NotePropertyName env -NotePropertyValue ([pscustomobject]@{}) -Force
}
if ($sidecarObj.env.PSObject.Properties['SERIAL_MONITOR_SCRIPT']) {
    $sidecarObj.env.PSObject.Properties.Remove('SERIAL_MONITOR_SCRIPT')
}
$sidecarObj.env | Add-Member -NotePropertyName SERIAL_MONITOR_SYNCED_AT -NotePropertyValue ([DateTime]::UtcNow.ToString('o')) -Force

$regSidecarPath = Join-Path $destSidecarDir 'sidecar.json'
$tmpSidecarPath = "$regSidecarPath.tmp.$PID.$([Guid]::NewGuid().ToString('N'))"
try {
    [System.IO.File]::WriteAllText($tmpSidecarPath, ($sidecarObj | ConvertTo-Json -Depth 8) + "`n", $utf8NoBom)
    if ([System.IO.File]::Exists($regSidecarPath)) {
        [System.IO.File]::Replace($tmpSidecarPath, $regSidecarPath, [NullString]::Value)
    }
    else {
        [System.IO.File]::Move($tmpSidecarPath, $regSidecarPath)
    }
}
finally {
    if ([System.IO.File]::Exists($tmpSidecarPath)) {
        try { [System.IO.File]::Delete($tmpSidecarPath) } catch {}
    }
}

Write-Host "Registered plugin 'serial-monitor' -> $targetDesc" -ForegroundColor Green
