# Codebase SLoC Summary (Antigravity-ESPRemoteSerial)

Measured directly from repository source, test, and documentation files via Update-RepoSlocDoc.ps1.

## Measurement Scope

- Included code languages: PowerShell (ps1, psm1, psd1), JavaScript/ESM (js, mjs), Python (py), C# (cs), HTML (html), CSS (css), and YAML (yml, yaml).
- Excluded paths and non-code assets: .git, dist, node_modules, Python caches, shared submodule when includeShared is false, configured excludePaths, SLoC.md itself, and non-code config/data/binary assets (json, toml, svg, png, LICENSE, .gitignore, .gitmodules).
- Comment stripping: PowerShell uses the PowerShell AST Parser tokenizer, Python uses stdlib tokenize.generate_tokens with a state-machine fallback, and JavaScript/ESM, C#, CSS, HTML, and YAML use deterministic character-level state machines (preserving string literals, template interpolations, regex literals, and YAML block scalars).
- Documentation metrics: physical lines and full-text word tokens across included Markdown files (excluding SLoC.md).

## Overview

| Category | Files | SLoC (with comments) | SLoC (without comments) | Lines | Words |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Implementation | 27 | 7937 | 7755 | — | — |
| Tests | 11 | 7081 | 6957 | — | — |
| Documentation | 8 | — | — | 509 | 5184 |

## Per-Feature Breakdown

| Feature / Module | Implementation Files | Implementation SLoC (with comments) | Tests Files | Tests SLoC (with comments) |
| :--- | ---: | ---: | ---: | ---: |
| Python Serial Broker, CLI & RFC2217 Flasher | 9 | 2521 | 1 | 2159 |
| Node.js Sidecar Monitor & Stream Manager | 8 | 2350 | 3 | 2423 |
| Sidecar Web UI & Screenshots | 6 | 2901 | 4 | 1813 |
| Registration, Lint, CI & Test Orchestration | 4 | 165 | 3 | 686 |
