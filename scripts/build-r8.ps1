param([switch]$FrontendOnly)

$ErrorActionPreference = 'Stop'
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    & pnpm typeCheck
    if ($LASTEXITCODE) { throw 'TypeScript check failed' }
    foreach ($script in @('hpoi-qa/check-settings-search.cjs', 'hpoi-qa/check-help.cjs', 'build-navigation.cjs')) {
        & node $script
        if ($LASTEXITCODE) { throw "Failed: $script" }
    }
    if ($FrontendOnly) { return }

    Push-Location src-tauri
    try {
        & cargo build --release --locked --features custom-protocol --bin p-spider
        if ($LASTEXITCODE) { throw 'Rust build failed' }
        $target = (& cargo metadata --locked --no-deps --format-version 1 | ConvertFrom-Json).target_directory
        if ($LASTEXITCODE -or !$target) { throw 'Missing Cargo target directory' }
    } finally {
        Pop-Location
    }

    $config = Get-Content -LiteralPath 'src-tauri/tauri.conf.json' -Encoding UTF8 -Raw | ConvertFrom-Json
    $name = if ($config.tauri.bundle.identifier -eq 'p-spider') {
        'P-Spider-2.0-Upgrade-Check-r8'
    } else {
        'P-Spider-2.0-Navigation-Test-r8'
    }
    $out = Join-Path $PWD.Path "p-spider-packed/$name-$(Get-Date -Format yyyyMMdd-HHmmss)"
    New-Item -Path "$out/resources" -ItemType Directory | Out-Null
    Copy-Item -LiteralPath "$target/release/p-spider.exe" -Destination "$out/$name.exe"
    Copy-Item -LiteralPath 'src-tauri/binaries/aria2c-x86_64-pc-windows-msvc.exe' -Destination "$out/aria2c.exe"
    Copy-Item -LiteralPath 'src-tauri/resources/hpoi-index' -Recurse -Destination "$out/resources"
    Copy-Item -LiteralPath 'LICENSE','docs/navigation-guide.md' -Destination $out
    Compress-Archive -Path "$out/*" -DestinationPath "$out.zip"
    Get-FileHash -Algorithm SHA256 -LiteralPath "$out.zip"
} finally {
    Pop-Location
}
