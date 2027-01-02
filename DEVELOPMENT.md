# Development Guide (`Antigravity-ESPRemoteSerial`)

Developer setup, registration, verification, and documentation workflows for source checkouts of **Antigravity-ESPRemoteSerial** (`serial-monitor`). This file stays in the Git repository and is omitted from release archives and installed plugin bundles.

## Setup & Dev Registration

Clone recursively so the `shared/` submodule (`Antigravity-PluginCommon`) is populated before running tests or registering from source:

```powershell
git clone --recurse-submodules -b dev https://github.com/Adam5Wu/Antigravity-ESPRemoteSerial.git
cd Antigravity-ESPRemoteSerial
powershell -NoProfile -ExecutionPolicy Bypass -File .\Register-Plugin.ps1 -LinkSource
```

If an existing checkout reports missing `shared/` helpers during registration or testing, run `git submodule update --init --recursive`.

- Pass `-LinkSource` during active worktree development to mount `tools/` via an NTFS directory junction and point `sidecar.json` directly at your checkout's sidecar entrypoint.
- Omit `-LinkSource` for a copy-mode installation into `$HOME\.gemini\config\plugins\serial-monitor` (or specify `-PluginRoot <path>` and optional `-Force` to overwrite a non-empty target).
- When uninstalling a `-LinkSource` checkout, switch back to copy mode first or unlink the `tools` directory junction before removing the plugin folder so PowerShell does not traverse into your working copy.

## Testing

Follow [shared/TESTING_STANDARDS.md](shared/TESTING_STANDARDS.md) for the shared runner architecture, randomized test ordering, RAMDisk scratch retention, slowest-first performance budgets, and verification policy.

- **Targeted local runs**: For routine edits touching at most half of repository modules without changes to the shared submodule, test runner, registration, or release packaging, run targeted suites via `-Only` covering the affected areas plus `EncodingAndSyntax` (relying on GitHub Actions CI for full `-CiOnly` and lint coverage).
- **Mandatory full runs**: Run the full parallel shuffled matrix whenever more than half of modules change, when updating the shared submodule, `Register-Plugin.ps1`, or test runner infrastructure, or before cutting a release.

```powershell
# Targeted example (sidecar UI/API + encoding/docs checks)
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\Run-ProgrammaticChecks.ps1 -Only Sidecar,EncodingAndSyntax

# Full parallel shuffled verification matrix
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\Run-ProgrammaticChecks.ps1
```

Available suites and aliases in [tests/Run-ProgrammaticChecks.ps1](tests/Run-ProgrammaticChecks.ps1) (all suites are CI-safe):

| Suite | Group / Alias | Scope |
| :--- | :--- | :--- |
| `EncodingAndSyntax` | `Static` | Encoding, BOM, PowerShell AST, JS/Python syntax, manifest parity, and docs hygiene |
| `Registration` | `Packaging` | Copy-mode and `-LinkSource` registration plus standalone release zip verification |
| `PythonCore`, `PythonIpcCli`, `PythonRamdisk` | `Python` | Cooperative broker core, CLI/IPC protocol, and RAMDisk failover suites |
| `SidecarApi`, `StreamManager`, `UiApp` | `Sidecar` | Node sidecar HTTP API, stream session manager, and fake-DOM UI checks |
| `BrowserUi`, `ScreenshotCheck` | `Sidecar` | Headless Chromium UI verification and zero-mutation dark/light screenshot dry-run |

Common runner flags: `-Only <suites>`, `-Order <shuffle|reverse|canonical>`, `-OrderSeed <int>`, `-NoRamTemp`, `-AlwaysClean`, `-MaxWorkers <int>` (or `AGY_TEST_MAX_WORKERS`), `-QuietPass`, `-JsonReport <path>`, `-Sequential` (failure triage only), and `-CiOnly` (reserved for GitHub Actions). Test-only environment overrides include `ORIG_ESPTOOL_PATH` (fallback path for standalone esptool wrapper tests when PlatformIO packages are absent), `CACHED_RAM_BUILD_DATA_DIR` (redirects Cached RAM Build state lookups during RAMDisk tests), and `ANTIGRAVITY_TEST_BROWSER` (Chromium or Edge binary override). Run linters locally when needed via `shared/test/Invoke-PluginLint.ps1 -HasPython`.

## Screenshots & Docs Hygiene

- Follow [shared/DOCS_STYLE.md](shared/DOCS_STYLE.md) when updating repository documentation: keep end-user installation and usage in [README.md](README.md), keep contributor workflows in this file, and avoid relative links from shipped docs to files omitted from release archives.
- Regenerate or dry-run deterministic panel screenshots following [scripts/screenshots/README.md](scripts/screenshots/README.md).
- Refresh the root SLoC summary (`SLoC.md`, configured by `sloc.config.json`) via `shared/test/Update-RepoSlocDoc.ps1` before cutting a release.
