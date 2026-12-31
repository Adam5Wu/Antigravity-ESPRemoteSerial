# Codebase SLoC Summary (Antigravity-ESPRemoteSerial)

Measured directly from repository source, test, and documentation files via shared/test/Update-RepoSlocDoc.ps1 (or test/Update-RepoSlocDoc.ps1 in PluginCommon).

## Measurement Scope

- Included code languages: PowerShell (ps1, psm1, psd1), JavaScript/ESM (js, mjs), Python (py), C# (cs), HTML (html), CSS (css), and YAML (yml, yaml).
- Excluded paths and non-code assets: .git, dist, node_modules, Python caches, shared submodule in consumer repositories, SLoC.md itself, and non-code config/data/binary assets (json, toml, svg, png, LICENSE, .gitignore, .gitmodules).
- Comment stripping: PowerShell uses the PowerShell AST Parser tokenizer, Python uses stdlib tokenize.generate_tokens with a state-machine fallback, and JavaScript/ESM, C#, CSS, HTML, and YAML use deterministic character-level state machines (preserving string literals, template interpolations, regex literals, and YAML block scalars).
- Documentation metrics: physical lines and full-text word tokens across included Markdown files (excluding SLoC.md).

## Overview

| Category | Files | SLoC (with comments) | SLoC (without comments) | Lines | Words |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Implementation | 29 | 8405 | 8223 | — | — |
| Tests | 11 | 7374 | 7251 | — | — |
| Documentation | 7 | — | — | 500 | 5165 |

## Per-Feature Breakdown

| Feature / Module | Implementation Files | Implementation SLoC (with comments) | Tests Files | Tests SLoC (with comments) |
| :--- | ---: | ---: | ---: | ---: |
| Python Serial Broker, CLI & RFC2217 Flasher | 9 | 2511 | 1 | 2142 |
| Node.js Sidecar Monitor & Stream Manager | 8 | 2416 | 3 | 2122 |
| Sidecar Web UI & Screenshots | 8 | 3231 | 4 | 2387 |
| Registration, Lint, CI & Test Orchestration | 4 | 247 | 3 | 723 |
