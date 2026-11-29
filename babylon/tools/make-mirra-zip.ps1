# Архив сборки для Mirra Games: index.html в корне dist-mirra.
# Внутри обязательно MirraWeb SDK (mirra-sdk.js) и его настройки
# (mirra-config.js): без них игра не создаст SDK и не запросит рекламу.
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression

# Пути считаем от каталога проекта, а не от машины разработчика.
$project = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $project 'dist-mirra'
$zipPath = Join-Path $dist 'index.zip'

if (-not (Test-Path (Join-Path $dist 'index.html'))) {
  throw "Нет $dist\index.html — сначала выполните: npm run build:mirra"
}

foreach ($required in 'mirra-sdk.js', 'mirra-config.js') {
  if (-not (Test-Path (Join-Path $dist $required))) {
    throw "В $dist нет $required — SDK не попадёт в архив и игра останется без рекламы"
  }
}

if (Test-Path $zipPath) { Remove-Item $zipPath }
$zip = [System.IO.Compression.ZipFile]::Open($zipPath, 'Create')
Get-ChildItem $dist -Recurse -File | ForEach-Object {
  $rel = $_.FullName.Substring($dist.Length + 1).Replace('\', '/')
  # Конфиг Playgama Bridge не нужен Mirra-сборке (лежит в public/).
  if ($rel -eq 'playgama-bridge-config.json') { return }
  # Сам архив в архив не кладём.
  if ($rel -eq 'index.zip') { return }
  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel) | Out-Null
}
$zip.Dispose()
Write-Output ('zip: ' + $zipPath + ', size: ' + (Get-Item $zipPath).Length)
