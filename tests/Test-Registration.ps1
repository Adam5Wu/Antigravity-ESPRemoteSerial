#Requires -Version 5.1
<#
.SYNOPSIS
    Tests Register-Plugin.ps1 safety guards, copy-mode bundling, -LinkSource NTFS
    tools/ junction + switch-back safety, stale/bottom-up pruning, and atomic sidecar.json.
#>
[CmdletBinding(PositionalBinding = $false)]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$registerScript = Join-Path $repoRoot 'Register-Plugin.ps1'
$safeDeletePath = Join-Path $repoRoot 'shared\ps\SafeDelete.ps1'
$cliResolversPath = Join-Path $repoRoot 'shared\test\TestCliResolvers.ps1'
$testAssertionsPath = Join-Path $repoRoot 'shared\test\TestAssertions.ps1'
foreach ($reqHelper in @($safeDeletePath, $cliResolversPath, $testAssertionsPath)) {
    if (-not [System.IO.File]::Exists($reqHelper)) {
        throw "Missing shared helper at '$reqHelper'."
    }
}
. $safeDeletePath
. $cliResolversPath
. $testAssertionsPath

Initialize-TestSuiteState

$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("esprs_test_reg_" + [Guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($testRoot) | Out-Null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$utf8Strict = New-Object System.Text.UTF8Encoding($false, $true)

try {
    Register-TestCase -Name '1. Assert-SafePluginRoot blocks non-empty non-serial-monitor dirs without -Force' -Body {
        $foreignDir = Join-Path $testRoot 'foreign_nonempty'
        [System.IO.Directory]::CreateDirectory($foreignDir) | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $foreignDir 'keep_me.txt'), 'important user data', $utf8NoBom)

        $threw = $false
        $errMsg = ''
        try {
            & $registerScript -PluginRoot $foreignDir 2>$null | Out-Null
        }
        catch {
            $threw = $true
            $errMsg = $_.Exception.Message
        }
        Assert-True $threw 'Register-Plugin.ps1 must refuse overwriting non-empty non-serial-monitor dir without -Force'
        Assert-True ($errMsg -match 'Pass -Force|serial-monitor|plugin\.json') "Unexpected error message: $errMsg"
        Assert-True ([System.IO.File]::Exists((Join-Path $foreignDir 'keep_me.txt'))) 'Refused dir contents must remain intact'

        # Non-empty dir with another plugin's plugin.json must also be blocked without -Force
        $otherPluginDir = Join-Path $testRoot 'other_plugin'
        [System.IO.Directory]::CreateDirectory($otherPluginDir) | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $otherPluginDir 'plugin.json'), '{"name":"other-plugin"}', $utf8NoBom)
        $threwOther = $false
        try {
            & $registerScript -PluginRoot $otherPluginDir 2>$null | Out-Null
        }
        catch {
            $threwOther = $true
        }
        Assert-True $threwOther 'Register-Plugin.ps1 must refuse dir with non-serial-monitor plugin.json without -Force'

        # Non-directory file path must be blocked without -Force
        $fileTarget = Join-Path $testRoot 'not_a_dir.txt'
        [System.IO.File]::WriteAllText($fileTarget, 'file', $utf8NoBom)
        $threwFile = $false
        try {
            & $registerScript -PluginRoot $fileTarget 2>$null | Out-Null
        }
        catch {
            $threwFile = $true
        }
        Assert-True $threwFile 'Register-Plugin.ps1 must refuse non-directory PluginRoot without -Force'

        # Empty dir and non-existent dir (via -PluginDir alias) are allowed without -Force
        $emptyDir = Join-Path $testRoot 'empty_plugin_dir'
        [System.IO.Directory]::CreateDirectory($emptyDir) | Out-Null
        & $registerScript -PluginRoot $emptyDir | Out-Null
        Assert-True ([System.IO.File]::Exists((Join-Path $emptyDir 'plugin.json'))) 'Empty PluginRoot must succeed'

        # Re-installing into existing serial-monitor dir without -Force must succeed
        & $registerScript -PluginRoot $emptyDir | Out-Null
        Assert-True ([System.IO.File]::Exists((Join-Path $emptyDir 'tools\serial_monitor.py'))) 'Existing serial-monitor dir must succeed without -Force'

        $newDir = Join-Path $testRoot 'brand_new_plugin_dir'
        & $registerScript -PluginDir $newDir | Out-Null
        Assert-True ([System.IO.File]::Exists((Join-Path $newDir 'tools\serial_monitor.py'))) 'Non-existent PluginRoot via -PluginDir alias must succeed'

        # Passing -Force explicitly overrides the safety guard
        & $registerScript -PluginRoot $foreignDir -Force | Out-Null
        Assert-True ([System.IO.File]::Exists((Join-Path $foreignDir 'plugin.json'))) '-Force must allow installing into non-empty non-serial-monitor dir'
    }

    Register-TestCase -Name '2. Copy mode bundles required/optional/globs, excludes PNGs, and writes atomic sidecar.json' -Body {
        $copyDir = Join-Path $testRoot 'copy_bundle'
        & $registerScript -PluginRoot $copyDir | Out-Null

        # Required core files
        foreach ($req in @(
            'plugin.json',
            'LICENSE',
            'skills\esp-remote-serial\SKILL.md',
            'tools\serial_monitor.py',
            'tools\pio_hub4com_rfc2217.py',
            'assets\logo.svg',
            'sidecars\monitor\package.json',
            'sidecars\monitor\main.mjs',
            'sidecars\monitor\index.html',
            'sidecars\monitor\styles.css',
            'sidecars\monitor\app.js',
            'sidecars\monitor\sidecar.json',
            'shared\js\sidecarBootstrap.mjs',
            'shared\js\dataDir.mjs',
            'shared\js\fsAtomic.mjs',
            'shared\js\classicUiBundle.mjs',
            'shared\ui\sidecarClient.js',
            'shared\ui\themeSync.js',
            'shared\ui\themeTokens.css',
            'shared\ui\twoClickArm.js',
            'shared\py\antigravity_common\__init__.py',
            'shared\py\antigravity_common\data_dir.py'
        )) {
            Assert-True ([System.IO.File]::Exists((Join-Path $copyDir $req))) "Missing bundled file '$req'"
        }

        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $copyDir 'scripts'))) 'Copy mode must not ship scripts/'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $copyDir 'SLoC.md'))) 'Copy mode must not ship SLoC.md'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $copyDir 'sloc.config.json'))) 'Copy mode must not ship sloc.config.json'

        # Verify relative Markdown links resolve inside the copy-mode bundle
        $docsCheckScript = Join-Path $repoRoot 'shared\test\Invoke-RepoEncodingAndDocsCheck.ps1'
        Assert-True ([System.IO.File]::Exists($docsCheckScript)) 'shared\test\Invoke-RepoEncodingAndDocsCheck.ps1 must exist'
        $global:LASTEXITCODE = 0
        & $docsCheckScript -RepoRoot $copyDir -CheckRelativeLinksOnly -Quiet
        Assert-Equal $LASTEXITCODE 0 'Copy-mode bundle failed relative link check'

        # PNG screenshots must be excluded
        Assert-True (-not [System.IO.File]::Exists((Join-Path $copyDir 'assets\panel-dark.png'))) 'assets\panel-dark.png must be excluded'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $copyDir 'assets\panel-light.png'))) 'assets\panel-light.png must be excluded'

        # Zero __pycache__ / *.pyc artifacts may ever be copied
        $pycItems = @(Get-ChildItem -LiteralPath $copyDir -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq '__pycache__' -or $_.Name -like '*.pyc' })
        Assert-Equal $pycItems.Count 0 'Copy mode must never ship __pycache__ or *.pyc'

        # Optional top-level files mirror source presence
        foreach ($opt in @('README.md', 'CHANGELOG.md')) {
            $srcHas = [System.IO.File]::Exists((Join-Path $repoRoot $opt))
            $dstHas = [System.IO.File]::Exists((Join-Path $copyDir $opt))
            Assert-Equal $dstHas $srcHas "Optional '$opt' presence mismatch with repo"
        }

        # docs\*.md mirror source
        $srcDocs = Join-Path $repoRoot 'docs'
        if ([System.IO.Directory]::Exists($srcDocs)) {
            foreach ($df in @(Get-ChildItem -LiteralPath $srcDocs -Filter '*.md' -File)) {
                Assert-True ([System.IO.File]::Exists((Join-Path $copyDir "docs\$($df.Name)"))) "Missing doc '$($df.Name)'"
            }
        }

        # tools\_serial_monitor\*.py mirror source when present
        $srcPkg = Join-Path $repoRoot 'tools\_serial_monitor'
        if ([System.IO.Directory]::Exists($srcPkg)) {
            foreach ($pyf in @(Get-ChildItem -LiteralPath $srcPkg -Filter '*.py' -File)) {
                Assert-True ([System.IO.File]::Exists((Join-Path $copyDir "tools\_serial_monitor\$($pyf.Name)"))) "Missing _serial_monitor module '$($pyf.Name)'"
            }
        }

        # sidecars\monitor\*.mjs and sidecars\monitor\ui\*.js mirror source
        foreach ($mjsf in @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'sidecars\monitor') -Filter '*.mjs' -File)) {
            Assert-True ([System.IO.File]::Exists((Join-Path $copyDir "sidecars\monitor\$($mjsf.Name)"))) "Missing sidecar module '$($mjsf.Name)'"
        }
        foreach ($uif in @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'sidecars\monitor\ui') -Filter '*.js' -File)) {
            Assert-True ([System.IO.File]::Exists((Join-Path $copyDir "sidecars\monitor\ui\$($uif.Name)"))) "Missing sidecar UI module '$($uif.Name)'"
        }

        # Verify sidecar.json encoding (UTF-8 without BOM), schema, args, env, and no leftover .tmp
        $sidecarPath = Join-Path $copyDir 'sidecars\monitor\sidecar.json'
        $bytes = [System.IO.File]::ReadAllBytes($sidecarPath)
        $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
        Assert-True (-not $hasBom) 'Registered sidecar.json must be UTF-8 without BOM'

        $sidecarCfg = ([System.IO.File]::ReadAllText($sidecarPath, $utf8Strict)) | ConvertFrom-Json
        Assert-Equal ([string]$sidecarCfg.command) 'node' 'sidecar.json command must be preserved'
        Assert-Equal ([string]$sidecarCfg.restart_policy) 'always' 'sidecar.json restart_policy must be preserved'
        Assert-Equal ([string]$sidecarCfg.display_name) 'Serial Monitor' 'sidecar.json display_name must be preserved'
        Assert-True ([bool]$sidecarCfg.has_web_ui) 'sidecar.json has_web_ui must be preserved'
        Assert-Equal ([string]$sidecarCfg.ui_config.views[0].entrypoint) 'SIDECAR_UI_ENTRYPOINT_AUX_PANE' 'sidecar.json ui_config entrypoint must be preserved'
        $argsArr = @($sidecarCfg.args)
        Assert-Equal $argsArr.Count 1 'sidecar.json args must have 1 element'
        Assert-Equal ([string]$argsArr[0]) 'main.mjs' 'Copy mode sidecar.json args[0] must be main.mjs'
        Assert-True (-not [string]::IsNullOrWhiteSpace([string]$sidecarCfg.env.SERIAL_MONITOR_SYNCED_AT)) 'sidecar.json must set SERIAL_MONITOR_SYNCED_AT'
        Assert-True ($null -eq $sidecarCfg.env.PSObject.Properties['SERIAL_MONITOR_SCRIPT']) 'Copy mode sidecar.json must omit SERIAL_MONITOR_SCRIPT'

        $tmpFiles = @(Get-ChildItem -LiteralPath (Join-Path $copyDir 'sidecars\monitor') -Filter 'sidecar.json.tmp.*' -Force)
        Assert-Equal $tmpFiles.Count 0 'No sidecar.json.tmp.* files may remain'
    }

    Register-TestCase -Name '3. -LinkSource junctions tools/, prunes sidecar files, omits SERIAL_MONITOR_SCRIPT, and switches back safely' -Body {
        $linkDir = Join-Path $testRoot 'link_source_target'

        # Start in copy mode and seed runtime state
        & $registerScript -PluginRoot $linkDir | Out-Null
        $sidecarDir = Join-Path $linkDir 'sidecars\monitor'
        Assert-True ([System.IO.File]::Exists((Join-Path $sidecarDir 'main.mjs'))) 'Precondition: copy mode populated main.mjs'
        [System.IO.File]::WriteAllText((Join-Path $sidecarDir 'runtime.json'), '{"port":9999}', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $sidecarDir 'sidecar.log'), 'log entry', $utf8NoBom)

        # Switch to -LinkSource
        & $registerScript -PluginRoot $linkDir -LinkSource | Out-Null

        $toolsPath = Join-Path $linkDir 'tools'
        $toolsItem = Get-Item -LiteralPath $toolsPath -Force
        Assert-True (($toolsItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) '-LinkSource must create NTFS junction for tools/'
        Assert-True ([System.IO.File]::Exists((Join-Path $toolsPath 'serial_monitor.py'))) 'tools/ junction must expose serial_monitor.py'

        $remainingNames = @(Get-ChildItem -LiteralPath $sidecarDir -Force | Sort-Object Name | ForEach-Object { $_.Name })
        Assert-True ($remainingNames -contains 'sidecar.json') '-LinkSource must keep sidecar.json'
        Assert-True ($remainingNames -contains 'runtime.json') '-LinkSource must preserve runtime.json'
        Assert-True ($remainingNames -contains 'sidecar.log') '-LinkSource must preserve *.log'
        Assert-Equal $remainingNames.Count 3 "-LinkSource must prune copied sidecar files/subdirs (got: $($remainingNames -join ', '))"

        $sidecarCfg = ([System.IO.File]::ReadAllText((Join-Path $sidecarDir 'sidecar.json'), $utf8Strict)) | ConvertFrom-Json
        $normRepoRoot = $repoRoot -replace '\\', '/'
        $argsArr = @($sidecarCfg.args)
        Assert-Equal $argsArr.Count 1 '-LinkSource sidecar.json args must have 1 element'
        Assert-Equal ([string]$argsArr[0]) "$normRepoRoot/sidecars/monitor/main.mjs" '-LinkSource sidecar.json args[0] must point to repo main.mjs'
        Assert-True (-not [string]::IsNullOrWhiteSpace([string]$sidecarCfg.env.SERIAL_MONITOR_SYNCED_AT)) '-LinkSource must set SERIAL_MONITOR_SYNCED_AT'
        Assert-True ($null -eq $sidecarCfg.env.PSObject.Properties['SERIAL_MONITOR_SCRIPT']) '-LinkSource must omit SERIAL_MONITOR_SCRIPT'

        # Switch back to copy mode: must unlink junction safely WITHOUT deleting repo tools/ files
        & $registerScript -PluginRoot $linkDir | Out-Null

        $toolsItemAfter = Get-Item -LiteralPath $toolsPath -Force
        Assert-True (($toolsItemAfter.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) 'Copy mode must replace tools/ junction with a real directory'
        Assert-True ([System.IO.File]::Exists((Join-Path $repoRoot 'tools\serial_monitor.py'))) 'Switching back to copy mode must NOT delete source tools/serial_monitor.py'
        Assert-True ([System.IO.File]::Exists((Join-Path $repoRoot 'tools\pio_hub4com_rfc2217.py'))) 'Switching back to copy mode must NOT delete source tools/pio_hub4com_rfc2217.py'
        Assert-True ([System.IO.File]::Exists((Join-Path $toolsPath 'serial_monitor.py'))) 'Copy mode must restore tools/serial_monitor.py'
        Assert-True ([System.IO.File]::Exists((Join-Path $sidecarDir 'main.mjs'))) 'Copy mode must restore sidecars/monitor/main.mjs'

        $sidecarAfter = ([System.IO.File]::ReadAllText((Join-Path $sidecarDir 'sidecar.json'), $utf8Strict)) | ConvertFrom-Json
        Assert-Equal ([string]$sidecarAfter.args[0]) 'main.mjs' 'Switching back to copy mode must restore args[0] = main.mjs'
        Assert-True ($null -eq $sidecarAfter.env.PSObject.Properties['SERIAL_MONITOR_SCRIPT']) 'Switching back to copy mode must omit SERIAL_MONITOR_SCRIPT'
    }

    Register-TestCase -Name '4. Stale files, PNGs, __pycache__/*.pyc, and bottom-up empty subdirs are pruned' -Body {
        $pruneDir = Join-Path $testRoot 'prune_target'
        & $registerScript -PluginRoot $pruneDir | Out-Null

        # Seed stale files, stale PNGs, __pycache__/*.pyc, and nested empty/stale dirs
        $emptyPycache = Join-Path $pruneDir 'tools\__pycache__'
        $pkgPycache = Join-Path $pruneDir 'tools\_serial_monitor\__pycache__'
        $nestedStaleTools = Join-Path $pruneDir 'tools\stale_nested\deeper_empty'
        $staleToolFile = Join-Path $pruneDir 'tools\obsolete.py'
        $stalePngDark = Join-Path $pruneDir 'assets\panel-dark.png'
        $stalePngLight = Join-Path $pruneDir 'assets\panel-light.png'
        $staleAssetsSub = Join-Path $pruneDir 'assets\old_theme'
        $staleDoc = Join-Path $pruneDir 'docs\OBSOLETE.md'
        $staleSkillFile = Join-Path $pruneDir 'skills\esp-remote-serial\old_note.txt'
        $staleSidecarFile = Join-Path $pruneDir 'sidecars\monitor\broker_client.mjs'
        $staleUiFile = Join-Path $pruneDir 'sidecars\monitor\ui\dead.js'
        $staleSidecarSub = Join-Path $pruneDir 'sidecars\monitor\old_sub'

        foreach ($d in @($emptyPycache, $pkgPycache, $nestedStaleTools, $staleAssetsSub, $staleSidecarSub)) {
            [System.IO.Directory]::CreateDirectory($d) | Out-Null
        }
        [System.IO.File]::WriteAllText((Join-Path $emptyPycache 'stale.pyc'), 'pyc', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $pkgPycache 'cli.cpython-313.pyc'), 'pyc', $utf8NoBom)
        [System.IO.File]::WriteAllText($staleToolFile, '# obsolete', $utf8NoBom)
        [System.IO.File]::WriteAllText($stalePngDark, 'png', $utf8NoBom)
        [System.IO.File]::WriteAllText($stalePngLight, 'png', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $staleAssetsSub 'stale.svg'), '<svg/>', $utf8NoBom)
        [System.IO.Directory]::CreateDirectory((Join-Path $pruneDir 'docs')) | Out-Null
        [System.IO.File]::WriteAllText($staleDoc, '# old', $utf8NoBom)
        [System.IO.File]::WriteAllText($staleSkillFile, 'old', $utf8NoBom)
        [System.IO.File]::WriteAllText($staleSidecarFile, '// legacy', $utf8NoBom)
        [System.IO.File]::WriteAllText($staleUiFile, '// dead ui', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $staleSidecarSub 'dead.mjs'), '// dead', $utf8NoBom)

        & $registerScript -PluginRoot $pruneDir | Out-Null

        Assert-True (-not [System.IO.Directory]::Exists($emptyPycache)) 'tools\__pycache__\ (and *.pyc inside) must be pruned'
        Assert-True (-not [System.IO.Directory]::Exists($pkgPycache)) 'tools\_serial_monitor\__pycache__\ (and *.pyc inside) must be pruned'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $pruneDir 'tools\stale_nested'))) 'Nested stale dirs in tools/ must be pruned bottom-up'
        Assert-True (-not [System.IO.File]::Exists($staleToolFile)) 'Stale file in tools/ must be pruned'
        Assert-True (-not [System.IO.File]::Exists($stalePngDark)) 'Stale assets\panel-dark.png must be pruned'
        Assert-True (-not [System.IO.File]::Exists($stalePngLight)) 'Stale assets\panel-light.png must be pruned'
        Assert-True (-not [System.IO.Directory]::Exists($staleAssetsSub)) 'Stale subdir in assets/ must be pruned'
        Assert-True (-not [System.IO.File]::Exists($staleDoc)) 'Stale doc in docs/ must be pruned'
        Assert-True (-not [System.IO.File]::Exists($staleSkillFile)) 'Stale file in skills/ must be pruned'
        Assert-True (-not [System.IO.File]::Exists($staleSidecarFile)) 'Stale broker_client.mjs in sidecars/monitor/ must be pruned'
        Assert-True (-not [System.IO.File]::Exists($staleUiFile)) 'Stale ui/dead.js in sidecars/monitor/ui/ must be pruned'
        Assert-True (-not [System.IO.Directory]::Exists($staleSidecarSub)) 'Stale subdir in sidecars/monitor/ must be pruned'
        Assert-True ([System.IO.File]::Exists((Join-Path $pruneDir 'assets\logo.svg'))) 'assets\logo.svg must remain'
        Assert-True ([System.IO.File]::Exists((Join-Path $pruneDir 'tools\serial_monitor.py'))) 'tools\serial_monitor.py must remain'
    }

    Register-TestCase -Name '5. Mock source fixture verifies CHANGELOG/LICENSE/docs/_serial_monitor/*.mjs/shared bundling & stale removal' -Body {
        $mockSrc = Join-Path $testRoot 'mock_src'
        $mockDest = Join-Path $testRoot 'mock_dest'
        foreach ($d in @(
            'assets',
            'docs',
            'skills\esp-remote-serial',
            'tools\_serial_monitor',
            'sidecars\monitor\ui',
            'shared\ps',
            'shared\js',
            'shared\ui',
            'shared\py\antigravity_common'
        )) {
            [System.IO.Directory]::CreateDirectory((Join-Path $mockSrc $d)) | Out-Null
        }

        Copy-Item -LiteralPath $registerScript -Destination (Join-Path $mockSrc 'Register-Plugin.ps1') -Force
        Copy-Item -LiteralPath (Join-Path $repoRoot 'shared\ps\SafeDelete.ps1') -Destination (Join-Path $mockSrc 'shared\ps\SafeDelete.ps1') -Force
        Copy-Item -LiteralPath (Join-Path $repoRoot 'shared\ps\FileAtomic.ps1') -Destination (Join-Path $mockSrc 'shared\ps\FileAtomic.ps1') -Force
        Copy-Item -LiteralPath (Join-Path $repoRoot 'shared\ps\Mirror-PluginFiles.ps1') -Destination (Join-Path $mockSrc 'shared\ps\Mirror-PluginFiles.ps1') -Force
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\js\sidecarBootstrap.mjs'), '// boot', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\js\dataDir.mjs'), '// data', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\js\fsAtomic.mjs'), '// atomic', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\js\classicUiBundle.mjs'), '// bundle', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\ui\sidecarClient.js'), '// client', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\ui\themeSync.js'), '// theme', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\ui\themeTokens.css'), ':root{}', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\ui\twoClickArm.js'), '// arm', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\py\antigravity_common\__init__.py'), '', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'shared\py\antigravity_common\data_dir.py'), '# data_dir', $utf8NoBom)

        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'plugin.json'), '{"name":"serial-monitor","version":"3.0.0"}', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'README.md'), '# Mock', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'LICENSE'), 'MIT', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'CHANGELOG.md'), '# 3.0.0', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'docs\ARCHITECTURE.md'), '# Arch', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'assets\logo.svg'), '<svg/>', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'assets\panel-dark.png'), 'png', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'assets\panel-light.png'), 'png', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'skills\esp-remote-serial\SKILL.md'), '# Skill', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'tools\serial_monitor.py'), '# facade', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'tools\pio_hub4com_rfc2217.py'), '# pio', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'tools\_serial_monitor\__init__.py'), '# init', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'tools\_serial_monitor\cli.py'), '# cli', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'sidecars\monitor\package.json'), '{"type":"module"}', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'sidecars\monitor\main.mjs'), '// main', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'sidecars\monitor\paths.mjs'), '// paths', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'sidecars\monitor\index.html'), '<html/>', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'sidecars\monitor\styles.css'), 'body{}', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'sidecars\monitor\app.js'), '// app', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'sidecars\monitor\ui\api.js'), '// api', $utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $mockSrc 'sidecars\monitor\sidecar.json'), '{"command":"node","args":["main.mjs"],"restart_policy":"always","env":{"SERIAL_MONITOR_SCRIPT":"stale"},"display_name":"Serial Monitor","description":"desc","has_web_ui":true,"ui_config":{"display_name":"Serial Monitor","views":[{"path":"/","entrypoint":"SIDECAR_UI_ENTRYPOINT_AUX_PANE","title":"Serial Monitor"}]}}', $utf8NoBom)

        $mockRegister = Join-Path $mockSrc 'Register-Plugin.ps1'
        & $mockRegister -PluginRoot $mockDest | Out-Null

        foreach ($expected in @(
            'CHANGELOG.md',
            'LICENSE',
            'README.md',
            'docs\ARCHITECTURE.md',
            'assets\logo.svg',
            'tools\_serial_monitor\__init__.py',
            'tools\_serial_monitor\cli.py',
            'sidecars\monitor\paths.mjs',
            'sidecars\monitor\ui\api.js',
            'shared\js\sidecarBootstrap.mjs',
            'shared\js\fsAtomic.mjs',
            'shared\js\classicUiBundle.mjs',
            'shared\ui\sidecarClient.js',
            'shared\ui\themeSync.js',
            'shared\ui\themeTokens.css',
            'shared\ui\twoClickArm.js',
            'shared\py\antigravity_common\data_dir.py'
        )) {
            Assert-True ([System.IO.File]::Exists((Join-Path $mockDest $expected))) "Mock bundle missing '$expected'"
        }
        Assert-True (-not [System.IO.File]::Exists((Join-Path $mockDest 'assets\panel-dark.png'))) 'Mock bundle must exclude panel-dark.png'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $mockDest 'assets\panel-light.png'))) 'Mock bundle must exclude panel-light.png'

        $mockSidecarCfg = ([System.IO.File]::ReadAllText((Join-Path $mockDest 'sidecars\monitor\sidecar.json'), $utf8Strict)) | ConvertFrom-Json
        Assert-True ($null -eq $mockSidecarCfg.env.PSObject.Properties['SERIAL_MONITOR_SCRIPT']) 'Register-Plugin.ps1 must strip SERIAL_MONITOR_SCRIPT from sidecar.json env'

        # Remove optional files & modules from mock source, seed tools\__pycache__\stale.pyc, and re-run
        Remove-Item -LiteralPath (Join-Path $mockSrc 'CHANGELOG.md') -Force
        Remove-Item -LiteralPath (Join-Path $mockSrc 'docs\ARCHITECTURE.md') -Force
        Remove-Item -LiteralPath (Join-Path $mockSrc 'tools\_serial_monitor\cli.py') -Force
        Remove-Item -LiteralPath (Join-Path $mockSrc 'sidecars\monitor\paths.mjs') -Force
        Remove-Item -LiteralPath (Join-Path $mockSrc 'sidecars\monitor\ui\api.js') -Force
        [System.IO.Directory]::CreateDirectory((Join-Path $mockDest 'tools\__pycache__')) | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $mockDest 'tools\__pycache__\stale.pyc'), 'pyc', $utf8NoBom)

        & $mockRegister -PluginRoot $mockDest | Out-Null

        Assert-True (-not [System.IO.File]::Exists((Join-Path $mockDest 'CHANGELOG.md'))) 'Removed CHANGELOG.md must be pruned from destination'
        Assert-True ([System.IO.File]::Exists((Join-Path $mockDest 'LICENSE'))) 'Required LICENSE must remain in destination'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $mockDest 'docs'))) 'Empty docs/ after all docs removed must be removed'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $mockDest 'tools\_serial_monitor\cli.py'))) 'Removed _serial_monitor module must be pruned'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $mockDest 'sidecars\monitor\paths.mjs'))) 'Removed sidecar .mjs must be pruned'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $mockDest 'sidecars\monitor\ui\api.js'))) 'Removed sidecar ui/*.js must be pruned'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $mockDest 'tools\__pycache__'))) 'tools\__pycache__\ and *.pyc must be pruned'
    }

    Register-TestCase -Name '6. Standalone unpacked release zip registers cleanly and runs without git or submodule' -Body {
        $buildRel = Join-Path $repoRoot 'shared\ps\Build-PluginRelease.ps1'
        Assert-True ([System.IO.File]::Exists($buildRel)) 'shared\ps\Build-PluginRelease.ps1 must exist'

        $distOut = Join-Path $testRoot 'dist_rel'
        $manifestObj = ([System.IO.File]::ReadAllText((Join-Path $repoRoot 'plugin.json'), $utf8Strict)) | ConvertFrom-Json
        $tagVer = "v$($manifestObj.version)"

        & $buildRel -RepoRoot $repoRoot -TagName $tagVer -OutputDir $distOut -SharedInclude @('py/*.py') | Out-Null
        $pluginIdVal = if ($manifestObj.PSObject.Properties['id'] -and $manifestObj.id) { [string]$manifestObj.id } else { [string]$manifestObj.name }
        $zipPath = Join-Path $distOut "$pluginIdVal-$tagVer.zip"
        $sumsPath = Join-Path $distOut 'SHA256SUMS.txt'
        Assert-True ([System.IO.File]::Exists($zipPath)) "Release zip missing: $zipPath"
        Assert-True ([System.IO.File]::Exists($sumsPath)) 'SHA256SUMS.txt missing'

        $zipFileName = [System.IO.Path]::GetFileName($zipPath)
        $sumsLines = @([System.IO.File]::ReadAllLines($sumsPath, $utf8Strict))
        $zipSumLine = $sumsLines | Where-Object { $_ -match ("^([0-9a-fA-F]{64})\s+\*?" + [regex]::Escape($zipFileName) + "$") } | Select-Object -First 1
        Assert-True (-not [string]::IsNullOrWhiteSpace($zipSumLine)) "SHA256SUMS.txt missing digest entry for '$zipFileName'"
        $null = $zipSumLine -match '^([0-9a-fA-F]{64})\s+'
        $expectedHash = $Matches[1].ToLowerInvariant()
        $actualHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        Assert-Equal $actualHash $expectedHash 'Release zip SHA256 digest must match SHA256SUMS.txt'

        $unpackedDir = Join-Path $testRoot 'unpacked_rel'
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $unpackedDir)

        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $unpackedDir '.git'))) 'Release zip must not contain .git'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $unpackedDir 'shared\.git'))) 'Release zip must not contain shared\.git'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $unpackedDir 'shared\test'))) 'Release zip must not contain shared\test'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $unpackedDir 'shared\ps\TestRamScratch.ps1'))) 'Release zip must not contain shared\ps\TestRamScratch.ps1'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $unpackedDir 'TODO.md'))) 'Release zip must not contain TODO.md'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $unpackedDir 'SLoC.md'))) 'Release zip must not contain SLoC.md'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $unpackedDir 'sloc.config.json'))) 'Release zip must not contain sloc.config.json'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $unpackedDir 'tests'))) 'Release zip must not contain tests/'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $unpackedDir 'scripts'))) 'Release zip must not contain scripts/'
        $unpackedPanelPngs = @(Get-ChildItem -LiteralPath (Join-Path $unpackedDir 'assets') -Filter 'panel-*.png' -File -ErrorAction SilentlyContinue)
        Assert-Equal $unpackedPanelPngs.Count 0 'Release zip must not contain assets/panel-*.png'

        $docsCheckScript = Join-Path $repoRoot 'shared\test\Invoke-RepoEncodingAndDocsCheck.ps1'
        $global:LASTEXITCODE = 0
        & $docsCheckScript -RepoRoot $unpackedDir -CheckRelativeLinksOnly -Quiet
        Assert-Equal $LASTEXITCODE 0 'Unpacked release zip failed relative link check'

        $standaloneDest = Join-Path $testRoot 'standalone_installed'
        & (Join-Path $unpackedDir 'Register-Plugin.ps1') -PluginRoot $standaloneDest | Out-Null

        $pycStandalone = @(Get-ChildItem -LiteralPath $standaloneDest -Recurse -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq '__pycache__' -or $_.Name -like '*.pyc' })
        Assert-Equal $pycStandalone.Count 0 'Standalone installed bundle must contain zero __pycache__ or *.pyc files'

        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $standaloneDest 'scripts'))) 'Standalone bundle must not contain scripts/'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $standaloneDest 'SLoC.md'))) 'Standalone bundle must not contain SLoC.md'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $standaloneDest 'sloc.config.json'))) 'Standalone bundle must not contain sloc.config.json'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $standaloneDest 'shared\test'))) 'Standalone bundle must not contain shared\test'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $standaloneDest 'shared\ps\TestRamScratch.ps1'))) 'Standalone bundle must not contain shared\ps\TestRamScratch.ps1'
        Assert-True ([System.IO.File]::Exists((Join-Path $standaloneDest 'shared\js\sidecarBootstrap.mjs'))) 'Standalone bundle missing shared/js/sidecarBootstrap.mjs'
        Assert-True ([System.IO.File]::Exists((Join-Path $standaloneDest 'shared\js\fsAtomic.mjs'))) 'Standalone bundle missing shared/js/fsAtomic.mjs'
        Assert-True ([System.IO.File]::Exists((Join-Path $standaloneDest 'shared\js\classicUiBundle.mjs'))) 'Standalone bundle missing shared/js/classicUiBundle.mjs'
        Assert-True ([System.IO.File]::Exists((Join-Path $standaloneDest 'shared\ui\sidecarClient.js'))) 'Standalone bundle missing shared/ui/sidecarClient.js'
        Assert-True ([System.IO.File]::Exists((Join-Path $standaloneDest 'shared\ui\themeSync.js'))) 'Standalone bundle missing shared/ui/themeSync.js'
        Assert-True ([System.IO.File]::Exists((Join-Path $standaloneDest 'shared\ui\themeTokens.css'))) 'Standalone bundle missing shared/ui/themeTokens.css'
        Assert-True ([System.IO.File]::Exists((Join-Path $standaloneDest 'shared\ui\twoClickArm.js'))) 'Standalone bundle missing shared/ui/twoClickArm.js'
        Assert-True ([System.IO.File]::Exists((Join-Path $standaloneDest 'shared\py\antigravity_common\data_dir.py'))) 'Standalone bundle missing shared/py/antigravity_common/data_dir.py'

        $global:LASTEXITCODE = 0
        & $docsCheckScript -RepoRoot $standaloneDest -CheckRelativeLinksOnly -Quiet
        Assert-Equal $LASTEXITCODE 0 'Standalone installed bundle failed relative link check'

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
        $pyExe = Resolve-PythonToolCommand -ExtraEnvVars @('SERIAL_MONITOR_PYTHON') -ExtraCandidates ([string[]]@($pioCandidates.ToArray())) -Optional
        if ($null -ne $pyExe) {
            $probeOut = & $pyExe -B (Join-Path $standaloneDest 'tools\serial_monitor.py') '_probe-pid' $PID
            Assert-Equal $LASTEXITCODE 0 'Standalone installed tools/serial_monitor.py _probe-pid must exit 0'
            $probeJson = ($probeOut | Out-String) | ConvertFrom-Json
            Assert-True ([bool]$probeJson.ok) 'Standalone installed serial_monitor.py _probe-pid must return ok=true'
        }

        $nodeCmd = Resolve-AgyNodeCommand -AllowSystemNodeFallback
        $nodeLaunch = Resolve-NodeLaunchSpec -NodePath $nodeCmd
        $sidecarRoot = Join-Path $standaloneDest 'sidecars\monitor'
        $mainMjsPath = Join-Path $sidecarRoot 'main.mjs'
        $uiApiMjsPath = Join-Path $sidecarRoot 'uiApi.mjs'
        $classicBundlePath = Join-Path $standaloneDest 'shared\js\classicUiBundle.mjs'
        $sharedUiRoot = Join-Path $standaloneDest 'shared\ui'
        $smokeScriptPath = Join-Path $testRoot 'smoke_main.mjs'
        $smokeScript = @'
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const [sidecarRoot, mainPath, uiApiPath, bundlePath, sharedUiRoot, expectedVer] = process.argv.slice(2);
const mainMod = await import(pathToFileURL(mainPath).href);
assert.equal(typeof mainMod.createSidecarApp, 'function', 'main.mjs must export createSidecarApp');
assert.equal(typeof mainMod.startSidecar, 'function', 'main.mjs must export startSidecar');

const uiApiMod = await import(pathToFileURL(uiApiPath).href);
const bundleMod = await import(pathToFileURL(bundlePath).href);
const bundle = bundleMod.buildClassicUiBundle({
  entryPath: join(sidecarRoot, 'app.js'),
  allowedRoots: [sidecarRoot, sharedUiRoot],
});
assert.ok(bundle.code.length > 0 && bundle.hash, 'classicUiBundle must build non-empty code and hash');
new vm.Script(bundle.code, { filename: 'app.js' });

const html = uiApiMod.renderIndexHtml(sidecarRoot);
assert.ok(html.includes(expectedVer), `renderIndexHtml must include ${expectedVer}`);
assert.equal(html.includes('<!--SIDECAR_VERSION-->'), false, 'renderIndexHtml must replace SIDECAR_VERSION');
assert.ok(/src="\/app\.js\?v=[a-z0-9]+"/i.test(html), 'renderIndexHtml must cache-bust /app.js');
'@
        [System.IO.File]::WriteAllText($smokeScriptPath, $smokeScript, $utf8NoBom)

        $nodeArgs = @($smokeScriptPath, $sidecarRoot, $mainMjsPath, $uiApiMjsPath, $classicBundlePath, $sharedUiRoot, $tagVer)
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        if ($nodeLaunch.UseCmd) {
            $psi.FileName = 'cmd.exe'
            $psi.Arguments = '/d /c "' + (Join-NativeCommandArgs -Arguments (@($nodeLaunch.CmdPath) + $nodeArgs)) + '"'
        }
        else {
            $psi.FileName = $nodeLaunch.FilePath
            $psi.Arguments = Join-NativeCommandArgs -Arguments $nodeArgs
        }
        $psi.WorkingDirectory = $standaloneDest
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        foreach ($lk in $nodeLaunch.Env.Keys) {
            $psi.EnvironmentVariables[$lk] = $nodeLaunch.Env[$lk]
        }
        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        try {
            Assert-True ($proc.Start()) 'Failed starting Node for standalone main.mjs smoke check'
            $outTask = $proc.StandardOutput.ReadToEndAsync()
            $errTask = $proc.StandardError.ReadToEndAsync()
            Assert-True ($proc.WaitForExit(30000)) 'Standalone main.mjs smoke check timed out'
            $smokeOut = $outTask.Result
            $smokeErr = $errTask.Result
            Assert-Equal $proc.ExitCode 0 "Standalone unpacked main.mjs + classic-UI bundle smoke check failed: $smokeErr $smokeOut"
        }
        finally {
            try { $proc.Dispose() } catch {}
        }
    }

    Invoke-RegisteredTestCases -Salt 'Test-Registration'
}
finally {
    if (Test-Path -LiteralPath $testRoot) {
        Remove-DirectoryReparseSafe -Path $testRoot
    }
}

Complete-TestSuite -SuiteName 'Registration'
