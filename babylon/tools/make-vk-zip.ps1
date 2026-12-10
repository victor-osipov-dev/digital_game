# ZIP for VK Games + OK Games: index.html at the archive root.
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression

$project = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $project 'dist-vk'
$zipPath = Join-Path $dist 'index.zip'

if (-not (Test-Path (Join-Path $dist 'index.html'))) {
  throw "No $dist\index.html - run: npm run build:vk"
}

if (Test-Path $zipPath) { Remove-Item $zipPath }
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, 'Create')
Get-ChildItem $dist -Recurse -File | ForEach-Object {
  $rel = $_.FullName.Substring($dist.Length + 1).Replace('\', '/')
  # Playgama config is not needed in the VK build.
  if ($rel -eq 'playgama-bridge-config.json') { return }
  # Do not put the archive inside itself.
  if ($rel -eq 'index.zip') { return }
  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel) | Out-Null
}
$zip.Dispose()
Write-Output ('zip: ' + $zipPath + ', size: ' + (Get-Item $zipPath).Length)
