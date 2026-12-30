# Windows, PowerShell 7. Use a fresh process. Signing belongs to this user's
# local alpha channel only. No release secrets are read from the desktop.
[CmdletBinding()]
param([switch] $CompileOnly)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$build = Join-Path $root 'artifacts/build/android'
$env:TEMP = $env:TMP = $env:TMPDIR = Join-Path $root 'artifacts/tmp'
$env:GRADLE_USER_HOME = "$build/g"
# Tauri also builds the Kotlin code bundled inside the Cargo registry.
# Keep generated files on the same volume as the Android project.
$env:CARGO_HOME = "$build/c"
if (Test-Path -LiteralPath "$build/r/settings.toml") { $env:RUSTUP_HOME = "$build/r" }
$env:ANDROID_USER_HOME = "$build/u"
$env:CARGO_TARGET_DIR = "$build/t"
$env:JAVA_TOOL_OPTIONS = "-Djava.io.tmpdir=""$env:TEMP"" -Duser.home=""$build/u"" -Dkotlin.project.persistent.dir=""$build/kt"""
$env:GRADLE_OPTS = '-Dorg.gradle.daemon=false -Dorg.gradle.workers.max=4'
if (!$env:CARGO_BUILD_JOBS) { $env:CARGO_BUILD_JOBS = '4' }
if (!$env:NDK_HOME) { $env:NDK_HOME = "$build/android-ndk-r27d" }
$tools = Join-Path $env:ANDROID_HOME 'build-tools/36.0.0'
$cli = Join-Path $root 'scripts/desktop/node_modules/@tauri-apps/cli/tauri.js'
$secret = "$build/signing"
$release = Join-Path $root 'release'
New-Item -ItemType Directory -Force -Path $env:TEMP, $secret, $release, $env:ANDROID_USER_HOME | Out-Null
$store = "$secret/alpha.p12"
$pw = "$secret/alpha.dpapi"
$previous = @(Get-ChildItem -LiteralPath $release -Filter 'Savalet-Mobile-*.apk' -File -Force)
if (!$CompileOnly -and ((Test-Path -LiteralPath $pw) -ne (Test-Path -LiteralPath $store) -or
    ($previous.Count -and !(Test-Path -LiteralPath $store)))) {
  throw 'Missing test signing identity. Restore both signing files before continuing.'
}
foreach ($path in @($cli, "$env:JAVA_HOME/bin/keytool.exe", "$env:NDK_HOME/source.properties",
                     "$env:ANDROID_HOME/platforms/android-36/android.jar", "$tools/apksigner.bat")) {
  if (!(Test-Path -LiteralPath $path)) { throw "Missing $path. See docs/mobile-android.md." }
}
$env:PATH = "$env:JAVA_HOME/bin;$env:PATH"
Set-Location -LiteralPath (Join-Path $root 'apps/mobile')
$generated = 'src-tauri/gen/android'
if (!(Test-Path -LiteralPath "$generated/gradlew.bat")) {
  node $cli android init --ci --skip-targets-install
  if ($LASTEXITCODE) { throw 'Android project generation failed' }
}

# Keep the generator outputs and all local SDK paths out of version control.
# Pin the SDK to the Tauri runtime target installed on this build host.
$app = "$generated/app"
$manifest = "$app/src/main/AndroidManifest.xml"
$xml = Get-Content -Raw -LiteralPath $manifest
if (!$xml.Contains('android:allowBackup=')) {
  $xml = $xml.Replace('<application', '<application android:allowBackup="false" android:fullBackupContent="false"')
}
if (!$xml.Contains('android:allowBackup="false"')) { throw 'Android backups must be disabled' }
if (!$xml.Contains('android.intent.action.SEND')) {
  $filter = @'
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="text/plain" />
            </intent-filter>
'@
  $xml = $xml.Replace('        </activity>', "$filter`n        </activity>")
}
if (!$xml.Contains('android.intent.action.SEND')) { throw 'Cannot register text sharing' }
$xml.TrimEnd() | Set-Content -Encoding utf8NoBOM -LiteralPath $manifest
$gradle = "$app/build.gradle.kts"
$settings = (Get-Content -Raw -LiteralPath $gradle).Replace('Sdk = 37','Sdk = 36')
if (!$settings.Contains('targetSdk = 36')) { throw 'Review the Tauri Android target SDK' }
# The AAR declares CAMERA and optional camera hardware. Decoding stays on the
# device and has no Play Services dependency. Pin the core decoder explicitly.
foreach ($dependency in @('com.journeyapps:zxing-android-embedded:4.3.0', 'com.google.zxing:core:3.5.4',
                         'com.squareup.okhttp3:okhttp:5.3.2')) {
  $line = 'implementation("' + $dependency + '")'
  if (!$settings.Contains($line)) {
    $settings = $settings.Replace('dependencies {', "dependencies {`n    $line")
    if (!$settings.Contains($line)) { throw 'Review the Tauri Android dependency block' }
  }
}
# Android's JVM test stubs do not implement JSONObject. Use a test-only JSON
# implementation for parsing the same NDJSON frames as the Android client.
$testJson = 'testImplementation("org.json:json:20250517")'
if (!$settings.Contains($testJson)) {
  $settings = $settings.Replace('dependencies {', "dependencies {`n    $testJson")
}
$settings.TrimEnd() | Set-Content -Encoding utf8NoBOM -LiteralPath $gradle
$licenses = "$app/src/main/assets/licenses"
New-Item -ItemType Directory -Force -Path $licenses | Out-Null
Copy-Item -LiteralPath "$root/LICENSE", "src-tauri/android/ZXing-NOTICE.txt", "src-tauri/android/OkHttp-NOTICE.txt" -Destination $licenses -Force
$src = "$app/src/main/java/site/infinitescope/savalet/alpha"
Copy-Item -Path 'src-tauri/android/*.kt' -Destination $src -Force
$tests = $src.Replace('/main/', '/test/')
New-Item -ItemType Directory -Force -Path $tests | Out-Null
Copy-Item -Path 'src-tauri/android/test/*.kt' -Destination $tests -Force
node $cli icon -o "$build/icons" "$root/assets/brand/savalet-icon-light.svg"
if ($LASTEXITCODE) { throw 'Cannot generate Android icons' }
Copy-Item -Path "$build/icons/android/*" -Destination "$app/src/main/res/" -Recurse -Force

node $cli android build --target aarch64 x86_64 --apk
if ($LASTEXITCODE) { throw 'Android build failed' }
$unsigned = "$app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk"
if (!(Test-Path -LiteralPath $unsigned)) { throw 'Missing unsigned APK' }
Push-Location -LiteralPath $generated
try {
  # Pure JVM checks use the same Kotlin validators and offline QR decoder
  # without launching an emulator or starting a second Tauri toolchain.
  & .\gradlew.bat :app:testUniversalDebugUnitTest -x :app:rustBuildUniversalDebug
  if ($LASTEXITCODE) { throw 'Android native pairing tests failed' }
} finally { Pop-Location }
if ($CompileOnly) { return }
$config = Get-Content -Raw 'src-tauri/tauri.conf.json' | ConvertFrom-Json
$version = $config.version
$dest = "$release/Savalet-Mobile-$version.apk"
try {
  if (!(Test-Path -LiteralPath $pw)) {
    $bytes = [byte[]]::new(32)
    [Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    $env:SAVALET_APK_SIGN = [Convert]::ToBase64String($bytes)
    $env:SAVALET_APK_SIGN | ConvertTo-SecureString -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -LiteralPath $pw
    & "$env:JAVA_HOME/bin/keytool.exe" -genkeypair -keystore $store -alias alpha -storetype PKCS12 -keyalg RSA -keysize 3072 -validity 3650 -dname 'CN=Savalet Android Alpha Test' -storepass:env SAVALET_APK_SIGN
    if ($LASTEXITCODE) { throw 'Could not create test signing key' }
  } else {
    $password = Get-Content -LiteralPath $pw | ConvertTo-SecureString
    $env:SAVALET_APK_SIGN = [Net.NetworkCredential]::new('', $password).Password
  }
  & "$tools/zipalign.exe" -f -P 16 4 $unsigned "$build/aligned.apk"
  if ($LASTEXITCODE) { throw 'APK alignment failed' }
  & "$tools/apksigner.bat" sign --ks $store --ks-key-alias alpha --ks-pass env:SAVALET_APK_SIGN --v4-signing-enabled false --out "$build/signed.apk" "$build/aligned.apk"
  if ($LASTEXITCODE) { throw 'APK signing failed' }
} finally {
  $env:SAVALET_APK_SIGN = $null
}
function Get-SavaletSigner([string] $Path) {
  $report = & "$tools/apksigner.bat" verify --print-certs --verbose $Path
  if ($LASTEXITCODE) { throw "APK signature verification failed for $Path" }
  $digest = @($report | Select-String '^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})$')
  if ($digest.Count -ne 1) { throw "Expected one certificate for $Path" }
  return $digest[0].Matches[0].Groups[1].Value
}
$signer = Get-SavaletSigner "$build/signed.apk"
Write-Output "Signing certificate SHA-256 $signer"
foreach ($old in (Get-ChildItem -LiteralPath $release -Filter 'Savalet-Mobile-*.apk' -File -Force)) {
  if ((Get-SavaletSigner $old.FullName) -ne $signer) {
    throw "Signing identity changed. Kept the previous APK at $($old.FullName)."
  }
}
& "$tools/zipalign.exe" -c -P 16 4 "$build/signed.apk"
if ($LASTEXITCODE) { throw 'APK alignment verification failed' }
$readElf = "$env:NDK_HOME/toolchains/llvm/prebuilt/windows-x86_64/bin/llvm-readelf.exe"
$archive = [IO.Compression.ZipFile]::OpenRead("$build/signed.apk")
try {
  foreach ($entry in $archive.Entries) {
    if ($entry.FullName -notmatch '^lib/[^/]+/[^/]+\.so$') { continue }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, "$build/verify.so", $true)
    $loads = & $readElf --program-headers --wide "$build/verify.so" | Select-String '^\s*LOAD\s+'
    if ($LASTEXITCODE -or !$loads) { throw "No load segments in $($entry.FullName)" }
    foreach ($row in $loads) {
      $alignment = [Convert]::ToInt32(($row.Line.Trim() -split '\s+')[-1], 16)
      if ($alignment -lt 16384) { throw "Invalid ELF alignment in $($entry.FullName)" }
    }
  }
} finally { $archive.Dispose() }
$meta = & "$tools/aapt.exe" dump badging "$build/signed.apk"
$expected = "package: name='$($config.identifier)' versionCode='$($config.bundle.android.versionCode)' versionName='$version'"
if ($LASTEXITCODE -or !($meta -match ([regex]::Escape($expected))) -or
    !($meta -match "uses-permission: name='android.permission.CAMERA'") -or
    !($meta -match "uses-feature-not-required: name='android.hardware.camera'") -or
    !($meta -match "native-code: .*'arm64-v8a'") -or !($meta -match "native-code: .*'x86_64'") -or
    ($meta -match 'application-debuggable')) {
  throw 'Unexpected APK identity, version, camera requirements, build type or ABIs'
}
Copy-Item -LiteralPath "$build/signed.apk" -Destination $dest
Get-FileHash -Algorithm SHA256 -LiteralPath $dest
