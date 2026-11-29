# Архив standalone-сборки для сайта fimdi.ru: index.html в корне архива.
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression

# Пути считаем от каталога проекта, а не от машины разработчика.
$project = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $project 'dist-site'
$zipPath = Join-Path $dist 'index.zip'

if (-not (Test-Path (Join-Path $dist 'index.html'))) {
  throw "Нет $dist\index.html — сначала выполните: npm run build:site"
}

if (Test-Path $zipPath) { Remove-Item $zipPath }
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, 'Create')
Get-ChildItem $dist -Recurse -File | ForEach-Object {
  $rel = $_.FullName.Substring($dist.Length + 1).Replace('\', '/')
  # Конфиг Playgama Bridge не нужен standalone-сборке (лежит в public/).
  if ($rel -eq 'playgama-bridge-config.json') { return }
  # Сам архив в архив не кладём.
  if ($rel -eq 'index.zip') { return }
  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel) | Out-Null
}
$zip.Dispose()
Write-Output ('zip: ' + $zipPath + ', size: ' + (Get-Item $zipPath).Length)
