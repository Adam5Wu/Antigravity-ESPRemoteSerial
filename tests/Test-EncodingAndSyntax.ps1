#Requires -Version 5.1
<#
.SYNOPSIS
    Verifies UTF-8 BOM/no-BOM rules, PowerShell 5.1 syntax, JSON/manifest parity,
    Node/Python syntax checks, and DOCS_STYLE.md hygiene via shared Invoke-RepoEncodingAndDocsCheck.ps1.
#>
[CmdletBinding(PositionalBinding = $false)]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Split-Path -Parent $PSScriptRoot).TrimEnd('\', '/')
$sharedCheck = Join-Path $repoRoot 'shared\test\Invoke-RepoEncodingAndDocsCheck.ps1'
if (-not [System.IO.File]::Exists($sharedCheck)) {
    throw "Missing shared Invoke-RepoEncodingAndDocsCheck.ps1 at '$sharedCheck'. Run git submodule update --init --recursive."
}

$global:LASTEXITCODE = 0
& $sharedCheck `
    -RepoRoot $repoRoot `
    -ExpectedPluginId 'serial-monitor' `
    -RequirePluginManifest `
    -RequireReadmeSkeleton

$ec = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
exit $ec
