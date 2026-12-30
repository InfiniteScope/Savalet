#Requires -Version 7.4
<#
.SYNOPSIS
  Use an isolated Savalet Android 16 test phone. The AVD survives stop/start.
.EXAMPLE
  pwsh -File scripts/android/emulator.ps1 start -Visible
  pwsh -File scripts/android/emulator.ps1 install
  pwsh -File scripts/android/emulator.ps1 launch
  pwsh -File scripts/android/emulator.ps1 screenshot
  pwsh -File scripts/android/emulator.ps1 stop
.DESCRIPTION
  Requires Android SDK emulator, platform-tools and system-images;android-36;default;x86_64.
  Uses only a named project AVD on loopback. Never selects a connected USB phone.
  -Target emulator-5698 is the default. Use the same target on each invocation.
  Set -CameraImage to a test PNG in artifacts/tests when starting the emulator.
  Use -TunnelPort with reverse to expose a local synthetic test server to this AVD.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position=0)]
    [ValidateSet('start','status','install','launch','screenshot','tap','swipe','key','reverse','unreverse','stop')]
    [string] $Action,
    [ValidatePattern('^emulator-[0-9]{4}$')][string] $Target = 'emulator-5698',
    [string] $SdkRoot,
    [switch] $Visible,
    [string] $CameraImage,
    [string] $Apk,
    [ValidateRange(0,65535)][int] $TunnelPort,
    [ValidateRange(0,8192)][int] $X,
    [ValidateRange(0,8192)][int] $Y,
    [ValidateRange(0,8192)][int] $ToX,
    [ValidateRange(0,8192)][int] $ToY,
    [ValidateSet('BACK','HOME','ENTER','DEL','WAKEUP','APP_SWITCH')][string] $Key = 'BACK'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$port = [int]$Target.Substring(9)
if ($port -lt 5554 -or $port -gt 5710 -or $port % 2) { throw 'Expected an even emulator port between 5554 and 5710.' }
$serial = '127.0.0.1:' + ($port + 1)
$adbPort = 19089 + $port - 5698
$name = "SavaletLab$port"
$lab = Join-Path $root "artifacts/build/android/lab/$name"
$images = Join-Path $root "artifacts/tests/android/$name"
$logs = Join-Path $root "artifacts/logs/android/$name"
$tmp = Join-Path $root 'artifacts/tmp'
$package = 'site.infinitescope.savalet.alpha'
if (!$SdkRoot) {
    $SdkRoot = Join-Path $root 'artifacts/build/android/sdk'
    if (!(Test-Path -LiteralPath "$SdkRoot/emulator/emulator.exe")) { $SdkRoot = $env:ANDROID_HOME }
}
if (!$SdkRoot) { throw 'Specify -SdkRoot with a complete Android SDK.' }
$SdkRoot = (Resolve-Path -LiteralPath $SdkRoot).Path
$adb = Join-Path $SdkRoot 'platform-tools/adb.exe'
$emulator = Join-Path $SdkRoot 'emulator/emulator.exe'
$sysdir = 'system-images/android-36/default/x86_64'
foreach ($path in @($adb,$emulator,"$SdkRoot/$sysdir/system.img")) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Missing $path" }
}
New-Item -ItemType Directory -Force -Path $lab,$images,$logs,$tmp,"$lab/avd","$lab/local","$lab/roam" | Out-Null

function Invoke-SavaletLabDevice {
    & $adb -P $adbPort -s $serial @args
    if ($LASTEXITCODE) { throw "ADB failed on $Target." }
}

function Test-SavaletLabPort([int] $Number) {
    return [bool]([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
        Where-Object { $_.Port -eq $Number })
}

$stateFile = "$lab/session.json"
function Test-SavaletLabSession {
    if (!(Test-Path -LiteralPath $stateFile)) { return $false }
    $session = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    $process = Get-Process -Id $session.id -ErrorAction SilentlyContinue
    return $process -and $process.Path -eq $emulator -and ($process.StartTime.Ticks -eq $session.ticks)
}

function Stop-SavaletLabAdb {
    # Closing the visible emulator by hand leaves its private ADB server behind.
    # Quit only the matching SDK process born for this lab session.
    if (!(Test-Path -LiteralPath $stateFile) -or !(Test-SavaletLabPort $adbPort)) { return }
    $session = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    if (!$session.adbId) { return }
    $process = Get-Process -Id $session.adbId -ErrorAction SilentlyContinue
    if (!$process -or $process.Path -ne [IO.Path]::GetFullPath($adb) -or $process.StartTime.Ticks -ne $session.adbTicks) { return }
    $listener = Get-NetTCPConnection -State Listen -LocalPort $adbPort -OwningProcess $process.Id -ErrorAction SilentlyContinue
    if (!$listener) { return }
    & $adb -P $adbPort kill-server
}

function Start-SavaletLab {
    foreach ($p in @($port,($port+1),$adbPort)) {
        if (Test-SavaletLabPort $p) { throw "Port $p is busy. Select a different -Target." }
    }
    $camera = 'emulated'
    if ($CameraImage) {
        $file = (Resolve-Path -LiteralPath $CameraImage).Path
        $allowed = (Resolve-Path -LiteralPath (Join-Path $root 'artifacts/tests')).Path
        if (!$file.StartsWith($allowed + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -or
            [IO.Path]::GetExtension($file) -ne '.png') { throw 'Select a test PNG inside artifacts/tests.' }
        $camera = '"imagefile:' + $file + '"'
    }
    $disk = Join-Path $env:ANDROID_AVD_HOME "$name.avd"
    New-Item -ItemType Directory -Force -Path $disk | Out-Null
    @('avd.ini.encoding=UTF-8',"path=$disk",'target=android-36') |
        Set-Content -LiteralPath "$env:ANDROID_AVD_HOME/$name.ini" -Encoding utf8NoBOM
    if (!(Test-Path -LiteralPath "$disk/config.ini")) {
        @("AvdId=$name","avd.ini.displayname=$name",'abi.type=x86_64','hw.cpu.arch=x86_64',
          'hw.cpu.ncore=2','hw.ramSize=2560','disk.dataPartition.size=3072M','hw.lcd.width=900',
          'hw.lcd.height=1800','hw.lcd.density=360','hw.gpu.enabled=yes','hw.gpu.mode=swiftshader',
          'hw.camera.back=emulated','hw.camera.front=none','hw.keyboard=yes','hw.dPad=no',
          'hw.mainKeys=no','hw.accelerometer=yes','hw.audioInput=no',"image.sysdir.1=$sysdir/",
          'tag.id=default','tag.display=Default','vm.heapSize=256') |
            Set-Content -LiteralPath "$disk/config.ini" -Encoding utf8NoBOM
    }
    $arguments = @('-avd',$name,'-port',"$port",'-no-audio','-no-boot-anim','-no-snapshot',
                   '-gpu','swiftshader','-camera-back',$camera,'-camera-front','none','-no-metrics')
    if (!$Visible) { $arguments += '-no-window' }
    & $adb -P $adbPort start-server
    if ($LASTEXITCODE) { throw 'Cannot start the isolated ADB server.' }
    try {
        $listener = Get-NetTCPConnection -State Listen -LocalPort $adbPort | Select-Object -First 1
        $server = Get-Process -Id $listener.OwningProcess
        if ($server.Path -ne [IO.Path]::GetFullPath($adb)) { throw 'Unexpected ADB process.' }
        $window = if ($Visible) { 'Normal' } else { 'Hidden' }
        $process = Start-Process -FilePath $emulator -WindowStyle $window -ArgumentList $arguments -PassThru `
            -RedirectStandardOutput "$logs/emulator.log" -RedirectStandardError "$logs/emulator-error.log"
        @{id=$process.Id;ticks=$process.StartTime.Ticks;visible=[bool]$Visible
          adbId=$server.Id;adbTicks=$server.StartTime.Ticks} | ConvertTo-Json | Set-Content -LiteralPath $stateFile
    } catch {
        & $adb -P $adbPort kill-server
        throw
    }
}

$profileVars = @{
    TEMP=$tmp; TMP=$tmp; TMPDIR=$tmp; USERPROFILE=$lab; HOME=$lab; APPDATA="$lab/roam"; LOCALAPPDATA="$lab/local"
    ANDROID_SDK_HOME=$lab; ANDROID_USER_HOME=$lab; ANDROID_AVD_HOME="$lab/avd"; ANDROID_EMULATOR_HOME=$lab
    ANDROID_HOME=$SdkRoot; ANDROID_SDK_ROOT=$SdkRoot; ANDROID_ADB_SERVER_PORT="$adbPort"
}
$prior = @{}
# Even a read-only 'adb status' can start an ADB server. Serialize commands
# against this specific AVD so a poll during shutdown cannot orphan a server.
$gate = [Threading.Mutex]::new($false, "Local\SavaletLab-$port")
$entered = $false
try {
    try { $entered = $gate.WaitOne([TimeSpan]::FromSeconds(210)) }
    catch [Threading.AbandonedMutexException] { $entered = $true }
    if (!$entered) { throw "Timed out waiting for a previous command on $Target." }
    foreach ($keyName in $profileVars.Keys) {
        $prior[$keyName] = [Environment]::GetEnvironmentVariable($keyName)
        [Environment]::SetEnvironmentVariable($keyName, $profileVars[$keyName])
    }
    if (!(Test-SavaletLabSession)) {
        if ($Action -in 'start','stop') { Stop-SavaletLabAdb }
        if ($Action -in 'status','stop') { Write-Output "$Target stopped"; return }
        if ($Action -ne 'start') { throw "Start $Target first." }
        Start-SavaletLab
    } elseif ($Action -eq 'start' -and $Visible -and !(Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json).visible) {
        throw "$Target is already running headlessly. Stop it first, then start with -Visible."
    }
    $deadline = [DateTime]::UtcNow.AddSeconds($(if ($Action -eq 'start') { 180 } else { 15 }))
    while ($true) {
        if (!(Test-SavaletLabSession)) { throw "Emulator exited. Inspect $logs." }
        if (Test-SavaletLabPort ($port + 1)) {
            & $adb -P $adbPort connect $serial *> $null
            $id = & $adb -P $adbPort -s $serial shell getprop ro.boot.qemu.avd_name 2>$null
            if ($id -and $id.Trim() -ne $name) { throw 'Unexpected AVD identity. Refusing to use this device.' }
            if ($id -and (Invoke-SavaletLabDevice shell getprop sys.boot_completed) -eq '1') { break }
        }
        if ([DateTime]::UtcNow -gt $deadline) { throw "Timed out waiting for $Target. Inspect $logs." }
        Start-Sleep -Seconds 2
    }
    switch ($Action) {
        'start' { Invoke-SavaletLabDevice shell input keyevent 82; Write-Output "$Target ready ($name)" }
        'status' {
            Write-Output "$Target ready ($name)"
            Invoke-SavaletLabDevice shell dumpsys package $package | Select-String 'versionCode=|versionName='
        }
        'install' {
            if (!$Apk) {
                $version = (Get-Content "$root/apps/mobile/src-tauri/tauri.conf.json" -Raw | ConvertFrom-Json).version
                $Apk = "$root/release/Savalet-Mobile-$version.apk"
            }
            $file = (Resolve-Path -LiteralPath $Apk).Path
            if ([IO.Path]::GetExtension($file) -ne '.apk') { throw 'Select a local Android APK.' }
            Invoke-SavaletLabDevice install -r $file
        }
        'launch' { Invoke-SavaletLabDevice shell am start -W -n "$package/.MainActivity" }
        'screenshot' {
            $file = Join-Path $images ((Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.png')
            & $adb -P $adbPort -s $serial exec-out screencap -p > $file
            if ($LASTEXITCODE -or (Get-Item -LiteralPath $file).Length -lt 16) { throw 'Screenshot failed.' }
            Write-Output $file
        }
        'tap' { Invoke-SavaletLabDevice shell input tap $X $Y }
        'swipe' { Invoke-SavaletLabDevice shell input swipe $X $Y $ToX $ToY 300 }
        'key' { Invoke-SavaletLabDevice shell input keyevent $Key }
        { $_ -in 'reverse','unreverse' } {
            if ($TunnelPort -lt 1024) { throw 'Pass -TunnelPort with the local test service port above 1023.' }
            if ($Action -eq 'reverse') { Invoke-SavaletLabDevice reverse "tcp:$TunnelPort" "tcp:$TunnelPort" }
            else { Invoke-SavaletLabDevice reverse --remove "tcp:$TunnelPort" }
        }
        'stop' {
            Invoke-SavaletLabDevice shell reboot -p
            $deadline = [DateTime]::UtcNow.AddSeconds(40)
            while (Test-SavaletLabSession) {
                if ([DateTime]::UtcNow -gt $deadline) { throw 'Emulator is still shutting down.' }
                Start-Sleep -Seconds 1
            }
            Stop-SavaletLabAdb
            Write-Output "$Target stopped. Test data retained in $lab"
        }
    }
} finally {
    if ($entered) { $gate.ReleaseMutex() }
    $gate.Dispose()
    foreach ($keyName in $prior.Keys) { [Environment]::SetEnvironmentVariable($keyName, $prior[$keyName]) }
}
