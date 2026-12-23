param(
    [switch]$InitSigning,
    [switch]$Beta,
    [string]$Notes = "Savalet for Windows x64"
)
$ErrorActionPreference = "Stop"
$env:PSModulePath = "$PSHOME\Modules;" + $env:PSModulePath
$root = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
Set-Location -LiteralPath $root
$utf8 = [Text.UTF8Encoding]::new($false)
$tools = Join-Path $root "scripts/desktop"
$cli = Join-Path $tools "node_modules/@tauri-apps/cli/tauri.js"
$desktop = Join-Path $root "apps/desktop"
$config = Get-Content -LiteralPath "$desktop/src-tauri/tauri.conf.json" -Encoding UTF8 -Raw | ConvertFrom-Json
$version = $config.version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw "Windows releases require a stable numeric version" }
$channel = "https://github.com/InfiniteScope/Savalet/releases"
$feeds = @("$channel/latest/download/latest.json")
# GitHub excludes prereleases from /latest. Preview builds use a separate
# signed manifest and retain the stable endpoint as a network fallback.
if ($Beta) {
    $feeds = @("https://raw.githubusercontent.com/InfiniteScope/Savalet/main/updates/windows-beta.json") + $feeds
}
$env:CARGO_TARGET_DIR = Join-Path $root "artifacts/build/native/desktop"
$engineTarget = Join-Path $root "artifacts/build/native/desktop-engine"
$env:TEMP = $env:TMP = $env:TMPDIR = Join-Path $root "artifacts/tmp"
New-Item -ItemType Directory -Force -Path $env:TEMP | Out-Null
$public = Join-Path $desktop "src-tauri/updater.pub"
$secret = Join-Path $env:LOCALAPPDATA "InfiniteScope/SavaletSigning/updater.dpapi"
$work = Join-Path $root ("artifacts/build/windows-stage/" + [Guid]::NewGuid().ToString("N"))
$runtime = Join-Path $work "runtime"
$release = Join-Path $root "release"
if (!(Test-Path -LiteralPath $cli)) {
    npm.cmd ci --prefix $tools --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE) { throw "Cannot install Windows build tools" }
}
# Key generation is explicit. Never replace an existing trust root on another machine.
if ($InitSigning) {
    if ((Test-Path -LiteralPath $secret) -or (Test-Path -LiteralPath $public)) {
        throw "Signing key already exists. Use the original signing account."
    }
    $keys = @(node $cli signer generate --ci | Where-Object { $_ -match '^dW50cnVzdGVk[A-Za-z0-9+/=]+$' })
    if ($LASTEXITCODE -or $keys.Count -ne 2) { throw "Key generation failed" }
    $encrypted = ConvertTo-SecureString $keys[0] -AsPlainText -Force | ConvertFrom-SecureString
    New-Item -ItemType Directory -Force -Path (Split-Path $secret) | Out-Null
    [IO.File]::WriteAllText($secret, $encrypted, $utf8)
    [IO.File]::WriteAllText($public, $keys[1] + [Environment]::NewLine, $utf8)
    $keys = $null
}
if (!(Test-Path -LiteralPath $public) -or !(Test-Path -LiteralPath $secret)) {
    throw "Use the original Windows signing account. First release only: -InitSigning"
}
$pubkey = [IO.File]::ReadAllText($public).Trim()
pnpm.cmd build:web
if ($LASTEXITCODE) { throw "Web build failed" }
cargo build --locked --release -p savaletd --target-dir $engineTarget
if ($LASTEXITCODE) { throw "Core build failed" }
node "$tools/stage.mjs" $runtime $config.identifier (Join-Path $engineTarget "release/savaletd.exe")
if ($LASTEXITCODE) { throw "Runtime staging failed" }
$resources = @{}
$resources[$runtime.Replace('\', '/') + '/'] = "runtime/"
$override = @{
    mainBinaryName = "Savalet"
    bundle = @{
        resources = $resources
        createUpdaterArtifacts = $true
        windows = @{
            allowDowngrades = $false
            webviewInstallMode = @{ type = "embedBootstrapper" }
            nsis = @{ installMode = "currentUser"; languages = @("SimpChinese", "English") }
        }
    }
    plugins = @{
        updater = @{
            pubkey = $pubkey
            endpoints = $feeds
            requireSignedVersion = $true
            windows = @{ installMode = "passive" }
        }
    }
}
$overlay = Join-Path $work "bundle.json"
[IO.File]::WriteAllText($overlay, ($override | ConvertTo-Json -Depth 10), $utf8)
Push-Location -LiteralPath $desktop
try {
    $secure = ConvertTo-SecureString ([IO.File]::ReadAllText($secret))
    $env:TAURI_SIGNING_PRIVATE_KEY = [Net.NetworkCredential]::new("", $secure).Password
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ""
    node $cli build --ci --features packaged --bundles nsis --config $overlay -- --locked
    if ($LASTEXITCODE) { throw "Installer build failed" }
} finally {
    $env:TAURI_SIGNING_PRIVATE_KEY = $null
    Pop-Location
}
$asset = "Savalet_" + $version + "_x64-setup.exe"
$installer = Join-Path $env:CARGO_TARGET_DIR "release/bundle/nsis/$asset"
node "$PSScriptRoot/verify-release.mjs" $installer $public $version
if ($LASTEXITCODE) { throw "Installer is not signed for this app and version" }
$signature = [IO.File]::ReadAllText("$installer.sig").Trim()
$manifest = [ordered]@{
    version = $version
    notes = $Notes
    pub_date = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
    platforms = @{ "windows-x86_64" = @{ signature = $signature; url = "$channel/download/v$version/$asset" } }
}
New-Item -ItemType Directory -Force -Path $release | Out-Null
Copy-Item -LiteralPath $installer, "$installer.sig" -Destination $release -Force
if ((Get-FileHash -LiteralPath "$release/$asset").Hash -ne (Get-FileHash -LiteralPath $installer).Hash) {
    throw "Installer copy failed integrity check"
}
[IO.File]::WriteAllText("$release/latest.json", ($manifest | ConvertTo-Json -Depth 6), $utf8)
$sha = (Get-FileHash -Algorithm SHA256 -LiteralPath $installer).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$release/SHA256SUMS", "$sha  $asset" + [Environment]::NewLine, $utf8)
# Extract this local copy outside the checkout if it inherits a low integrity label.
# The updater still uses the original signed executable.
$zip = Join-Path $release ([IO.Path]::ChangeExtension($asset, ".zip"))
Compress-Archive -LiteralPath "$release/$asset" -DestinationPath $zip -CompressionLevel NoCompression -Force
Write-Host "Release files ready in $release"
