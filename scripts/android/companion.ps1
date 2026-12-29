# Only audited source files. No checkout, build tree or user config in the archive.
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$release = Join-Path $root 'release'
New-Item -Path $release -ItemType Directory -Force | Out-Null
$path = Join-Path $release 'Savalet-Mobile-Peer-alpha.zip'
$files = @('LICENSE', 'NOTICE', 'scripts/artifacts.mjs', 'scripts/pair-mobile.mjs',
           'apps/mobile-peer/server.ts', 'apps/mobile-peer/library.ts',
           'apps/mobile-peer/http.ts', 'apps/mobile-peer/secure.ts', 'scripts/android/README.txt')
$buffer = [IO.MemoryStream]::new()
try {
  $zip = [IO.Compression.ZipArchive]::new($buffer, [IO.Compression.ZipArchiveMode]::Create, $true)
  try {
    foreach ($file in $files) {
      $item = Get-Item -LiteralPath (Join-Path $root $file)
      if ($item.LinkType -or $item.PSIsContainer) { throw "Expected regular file $file" }
      $name = if ($file -eq 'scripts/android/README.txt') { 'README.txt' } else { $file }
      [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $item.FullName, $name) | Out-Null
    }
  } finally { $zip.Dispose() }
  [IO.File]::WriteAllBytes($path, $buffer.ToArray())
} finally { $buffer.Dispose() }
Get-FileHash -LiteralPath $path -Algorithm SHA256
