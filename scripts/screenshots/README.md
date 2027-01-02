# Serial Monitor Screenshots

Deterministic dark and light panel screenshots for the Serial Monitor side pane are captured headlessly from a local mock sidecar session with isolated temporary storage.

## Regenerating Screenshots

Run the capture script from the repository root using the shared mock sidecar loader to regenerate both PNG assets at 2x scale:

```powershell
node --import=./shared/test/mockSidecarLoader.mjs scripts/screenshots/capture-screenshots.mjs
```

Pass `--theme dark` or `--theme light` to render a single theme, `--scale` to override device pixel ratio, or `--out-dir` to write into another directory.

## Dry-Run Verification

Use check mode (wired into the `ScreenshotCheck` test suite) during automated testing to launch the panel, attach to the seeded stream, apply the filter query, validate DOM assertions, and verify PNG buffers in memory without writing files:

```powershell
node --import=./shared/test/mockSidecarLoader.mjs scripts/screenshots/capture-screenshots.mjs --check
```

## Editing Fixtures

Update `scripts/screenshots/mock-data.json` to adjust the displayed target chips, active broker telemetry, filter expression, or 74880-baud ESP8266 boot log lines before recapturing. Keep all hostnames, ports, and log paths generic so screenshots remain free of machine-specific identifiers.
