param(
  [Parameter(Mandatory = $true)][string]$RuntimeRoot,
  [Parameter(Mandatory = $true)][string]$StagingRoot,
  [Parameter(Mandatory = $true)][string]$DestinationPath,
  [Parameter(Mandatory = $true)][string]$BaseUrl
)

$ErrorActionPreference = 'Stop'
$base = $BaseUrl.Trim().TrimEnd('/')
if ($base -notmatch '^https://[0-9A-Za-z.-]+(?::[0-9]{1,5})?$') {
  throw 'BaseUrl tiene que ser una URL HTTPS sin credenciales.'
}
$stage = [IO.Path]::GetFullPath($StagingRoot)
$destination = [IO.Path]::GetFullPath($DestinationPath)
if (Test-Path -LiteralPath $stage) { throw 'La carpeta de armado ya existe.' }
if (Test-Path -LiteralPath $destination) { throw 'El ZIP de destino ya existe.' }

$runtime = (Resolve-Path -LiteralPath $RuntimeRoot).Path
$node = Join-Path $runtime 'node.exe'
$modules = Join-Path $runtime 'node_modules'
if (-not (Test-Path -LiteralPath $node -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $modules 'serialport') -PathType Container) -or
    -not (Test-Path -LiteralPath (Join-Path $modules 'ws') -PathType Container)) {
  throw 'RuntimeRoot debe apuntar a un paquete Windows con Node portable, serialport y ws.'
}
if (Get-ChildItem -LiteralPath $modules -Recurse -Force -Attributes ReparsePoint | Select-Object -First 1) {
  throw 'El runtime contiene enlaces. Usa el runtime portable descomprimido.'
}

$files = @(
  'bridge.js', 'package.json', 'package-lock.json',
  'install-session-hub-scanner.ps1', 'install-session-hub-scanner-auto.ps1',
  'run-session-hub-bridge.ps1', 'tray-session-hub-bridge.ps1',
  'update-session-hub-scanner.ps1', 'discover-session-hub-readers.ps1',
  'diagnose-session-hub-scanner.ps1', 'diagnose-session-hub-scanner.js'
)
$payload = Join-Path $stage 'payload'
New-Item -ItemType Directory -Path $payload | Out-Null
foreach ($name in $files) {
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $payload
}
Copy-Item -LiteralPath $node -Destination $payload
Copy-Item -LiteralPath $modules -Destination $payload -Recurse
$version = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw | ConvertFrom-Json).version
Set-Content -LiteralPath (Join-Path $payload 'package-version.txt') -Value $version -Encoding Ascii

@(
  '@echo off',
  'setlocal',
  'if not exist "%~dp0payload\install-session-hub-scanner-auto.ps1" (',
  '  echo Extrae todo el ZIP antes de ejecutar el instalador.',
  '  pause',
  '  exit /b 1',
  ')',
  ('powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0payload\install-session-hub-scanner-auto.ps1" -BaseUrl "' + $base + '" -HoldOpen'),
  'exit /b %ERRORLEVEL%'
) | Set-Content -LiteralPath (Join-Path $stage 'Instalar SessionHub.cmd') -Encoding Ascii

@(
  'Instalacion de SessionHub en Windows x64',
  '',
  '1. Extrae todo el ZIP en una carpeta local.',
  '2. Conecta dos lectores en modo USB serie (USB-COM/VCOM).',
  '3. Abri Instalar SessionHub.cmd y acepta el aviso de administrador.',
  '4. Ingresa la clave compartida que te entrega el administrador de SessionHub.',
  '5. Espera a Listos para vincular y vincula cada lector en Pedidos.',
  '',
  'La deteccion solo abre la lista de puertos. El instalador usa los dos dispositivos USB serie identificados.',
  'Si hay mas de dos candidatos, el instalador pide elegir los dos lectores.',
  'Una instalacion existente con dos lectores conserva su asignacion.',
  ('Servidor de este paquete: ' + $base)
) | Set-Content -LiteralPath (Join-Path $stage 'LEEME.txt') -Encoding Ascii

Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($stage, $destination, [IO.Compression.CompressionLevel]::Optimal, $false)
Get-Item -LiteralPath $destination | Select-Object FullName, Length
