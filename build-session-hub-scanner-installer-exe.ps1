param(
  [string]$SourceRoot = 'C:\gestor_produccion\backend\tools\session-hub-scanner-bridge',
  [string]$OutputDir = 'C:\tmp\SessionHubScannerBridgeInstaller',
  [string]$InstallerExeName = 'SessionHubScannerBridgeInstaller.exe',
  [string]$DeploymentOrigin = '',
  [ValidateSet('UnsignedQA', 'Authenticode')]
  [string]$SigningMode = 'UnsignedQA',
  [string]$SigningThumbprint = '',
  [string]$TimestampUrl = '',
  # Explicit Windows SDK mt.exe, used to embed the UAC manifest before signing.
  # Never resolve it through PATH in an elevated build.
  [string]$MtExePath = '',
  [switch]$Overwrite
)

$ErrorActionPreference = 'Stop'

function ConvertTo-HttpsOrigin {
  param([string]$Value, [string]$Name)
  try {
    $uri = [Uri]$Value
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/') {
      throw 'invalid'
    }
    return $uri.GetLeftPart([UriPartial]::Authority)
  } catch {
    throw "$Name debe ser un origen HTTPS explícito (por ejemplo https://deploy.example)."
  }
}

function ConvertTo-HttpsTimestampUrl {
  param([string]$Value, [string]$Name)
  try {
    $uri = [Uri]$Value
    if (-not $uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or [string]::IsNullOrWhiteSpace($uri.AbsolutePath) -or $uri.AbsolutePath -eq '/') {
      throw 'invalid'
    }
    return $uri.AbsoluteUri
  } catch {
    throw "$Name debe ser una URL HTTPS explícita con path de timestamp (por ejemplo https://timestamp.example/rfc3161)."
  }
}

function Resolve-MtExe {
  param([string]$Value)
  if ([string]::IsNullOrWhiteSpace($Value) -or -not [IO.Path]::IsPathRooted($Value)) {
    throw 'MtExePath debe ser la ruta absoluta de mt.exe del Windows SDK.'
  }
  $resolved = (Resolve-Path -LiteralPath $Value -ErrorAction Stop).Path
  if ([IO.Path]::GetFileName($resolved) -ne 'mt.exe') {
    throw 'MtExePath debe señalar exactamente mt.exe del Windows SDK.'
  }
  return $resolved
}

function Resolve-SigntoolExe {
  param([Parameter(Mandatory = $true)][string]$MtExe)
  $candidate = Join-Path (Split-Path -Parent $MtExe) 'signtool.exe'
  if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
    throw 'No se encontró signtool.exe junto a mt.exe del Windows SDK.'
  }
  return (Resolve-Path -LiteralPath $candidate).Path
}

function Remove-ExistingAuthenticodeSignature {
  param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$SigntoolExe)
  & $SigntoolExe remove /s $Path
  if ($LASTEXITCODE -ne 0) { throw "signtool.exe no pudo quitar la firma existente (exit code $LASTEXITCODE)." }
}

function Embed-RequireAdministratorManifest {
  param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$MtExe)
  $manifestPath = "$Path.manifest"
  $manifest = @'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges><requestedExecutionLevel level="requireAdministrator" uiAccess="false" /></requestedPrivileges></security></trustInfo>
</assembly>
'@
  try {
    [IO.File]::WriteAllText($manifestPath, $manifest, (New-Object System.Text.UTF8Encoding($false)))
    # mt.exe expects the manifest input as its own argument. Keep the resource
    # selector in one quoted argument so its semicolon never becomes a shell
    # command separator when the executable path contains spaces.
    $outputResource = "-outputresource:$Path;#1"
    & $MtExe -nologo -manifest $manifestPath $outputResource
    if ($LASTEXITCODE -ne 0) { throw "mt.exe falló con exit code $LASTEXITCODE." }
  } finally {
    Remove-Item -LiteralPath $manifestPath -Force -ErrorAction SilentlyContinue
  }
}

function Get-Sha256Hex {
  param([Parameter(Mandatory = $true)][string]$LiteralPath)
  $stream = $null
  $sha256 = $null
  try {
    # ComputeHash(Stream) reads incrementally and avoids an unavailable
    # shell cmdlet in the constrained CI environment.
    $stream = [IO.File]::Open($LiteralPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $sha256 = [Security.Cryptography.SHA256]::Create()
    $hash = $sha256.ComputeHash($stream)
    return -join ($hash | ForEach-Object { $_.ToString('x2') })
  } finally {
    if ($sha256) { $sha256.Dispose() }
    if ($stream) { $stream.Dispose() }
  }
}

function Get-PayloadManifest {
  param([Parameter(Mandatory = $true)][string]$PayloadRoot, [Parameter(Mandatory = $true)][string]$Origin)
  $rootWithSeparator = $PayloadRoot.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
  $files = @(Get-ChildItem -LiteralPath $PayloadRoot -File -Recurse | ForEach-Object {
    $relative = $_.FullName.Substring($rootWithSeparator.Length).Replace('\', '/')
    [ordered]@{
      path = $relative
      sha256 = Get-Sha256Hex -LiteralPath $_.FullName
      size = [int64]$_.Length
    }
  } | Sort-Object path)
  if (-not $files.Count) { throw 'El payload quedó vacío; no se genera ejecutable.' }
  return [ordered]@{
    schema = 'session-hub-scanner-installer-payload/v1'
    deployment_origin = $Origin
    files = $files
  }
}

function Sign-AndVerifyInstaller {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Thumbprint,
    [Parameter(Mandatory = $true)][string]$TimestampUrl
  )
  $normalizedThumbprint = ($Thumbprint -replace '\s', '').ToUpperInvariant()
  if ($normalizedThumbprint -notmatch '^[0-9A-F]{40,64}$') {
    throw 'SigningThumbprint debe ser el thumbprint explícito del certificado de firma.'
  }
  $timestamp = ConvertTo-HttpsTimestampUrl -Value $TimestampUrl -Name 'TimestampUrl'
  $certificates = @(Get-ChildItem -Path Cert:\CurrentUser\My, Cert:\LocalMachine\My -ErrorAction SilentlyContinue | Where-Object { $_.Thumbprint -and $_.Thumbprint.Replace(' ', '').ToUpperInvariant() -eq $normalizedThumbprint })
  if ($certificates.Count -ne 1) {
    throw 'No se encontró exactamente un certificado local que coincida con SigningThumbprint.'
  }
  $signature = Set-AuthenticodeSignature -FilePath $Path -Certificate $certificates[0] -TimestampServer $timestamp -HashAlgorithm SHA256
  if ($signature.Status -ne 'Valid') { throw "La firma del instalador no fue válida: $($signature.Status)" }
  $verified = Get-AuthenticodeSignature -FilePath $Path
  if ($verified.Status -ne 'Valid' -or -not $verified.SignerCertificate -or $verified.SignerCertificate.Thumbprint.Replace(' ', '').ToUpperInvariant() -ne $normalizedThumbprint) {
    throw 'La verificación Authenticode no coincide con el thumbprint solicitado.'
  }
  if (-not $verified.TimeStamperCertificate) { throw 'La firma Authenticode no contiene timestamp verificable.' }
  return $verified
}

$deploymentOrigin = ConvertTo-HttpsOrigin -Value $DeploymentOrigin -Name 'DeploymentOrigin'
if ($SigningMode -eq 'Authenticode') {
  [void](ConvertTo-HttpsTimestampUrl -Value $TimestampUrl -Name 'TimestampUrl')
  if ([string]::IsNullOrWhiteSpace($SigningThumbprint)) { throw 'SigningThumbprint es obligatorio para SigningMode Authenticode.' }
}

if (-not (Test-Path $SourceRoot)) {
  throw "No existe SourceRoot: $SourceRoot"
}

$source = (Resolve-Path $SourceRoot).Path
$nodePath = (Get-Command node -ErrorAction Stop).Source
$nodeVersion = (& $nodePath --version | Select-Object -First 1).Trim()
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v22\.') {
  throw 'El instalador SEA requiere Node.js 22 para generar e inyectar el mismo runtime portable.'
}
$mtExe = Resolve-MtExe -Value $MtExePath
$signtoolExe = Resolve-SigntoolExe -MtExe $mtExe
$root = New-Item -ItemType Directory -Path $OutputDir -Force | Select-Object -ExpandProperty FullName
$payload = Join-Path $root 'payload'
if (Test-Path $payload) {
  Remove-Item $payload -Recurse -Force
}
New-Item -ItemType Directory -Path $payload | Out-Null

$installerExe = Join-Path $root $InstallerExeName

if (Test-Path $installerExe) {
  if (-not $Overwrite) {
    throw "El archivo destino ya existe: $installerExe. Use -Overwrite."
  }
  Remove-Item $installerExe -Force
}

Copy-Item -Path (Join-Path $source 'install-session-hub-scanner.ps1') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'run-session-hub-bridge.ps1') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'update-session-hub-scanner.ps1') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'discover-session-hub-readers.ps1') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'README.md') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'tray-session-hub-bridge.ps1') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'package.json') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'package-lock.json') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'bridge.js') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'scanner-reader-identity.js') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'scanner-enrollment-client.js') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'diagnose-session-hub-scanner.ps1') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'diagnose-session-hub-scanner.js') -Destination $payload -Force
Copy-Item -Path (Join-Path $source 'migrate-legacy-session-hub-scanner.ps1') -Destination $payload -Force
Copy-Item -Path $nodePath -Destination (Join-Path $payload 'node.exe') -Force

$nodeModules = Join-Path $source 'node_modules'
if (-not (Test-Path $nodeModules)) {
  throw "Falta node_modules en $nodeModules. Ejecuta npm ci antes de construir el instalador."
}
Copy-Item -Path $nodeModules -Destination $payload -Recurse -Force

$packageVersion = (Get-Content -Path (Join-Path $source 'package.json') -Raw | ConvertFrom-Json).version
Set-Content -Path (Join-Path $payload 'package-version.txt') -Value $packageVersion -Encoding ASCII

$launcher = Join-Path $source 'installer-launcher.js'

$payloadManifest = Get-PayloadManifest -PayloadRoot $payload -Origin $deploymentOrigin
$manifestJson = $payloadManifest | ConvertTo-Json -Depth 6 -Compress
$launcherTemplate = Get-Content -LiteralPath $launcher -Raw
$marker = '/*__SESSION_HUB_PAYLOAD_MANIFEST__*/ null'
$markerFirst = $launcherTemplate.IndexOf($marker, [StringComparison]::Ordinal)
$markerLast = $launcherTemplate.LastIndexOf($marker, [StringComparison]::Ordinal)
if ($markerFirst -lt 0 -or $markerFirst -ne $markerLast) {
  throw 'installer-launcher.js no contiene exactamente un marcador de manifiesto embebido.'
}
$embeddedLauncher = Join-Path $root 'installer-launcher.embedded.js'
[IO.File]::WriteAllText($embeddedLauncher, $launcherTemplate.Replace($marker, $manifestJson), (New-Object System.Text.UTF8Encoding($false)))
$seaBlob = Join-Path $root 'installer.sea.blob'
$seaConfigPath = Join-Path $root 'installer.sea-config.json'
$seaConfig = [ordered]@{
  main = $embeddedLauncher
  output = $seaBlob
  disableExperimentalSEAWarning = $true
  useCodeCache = $false
  execArgvExtension = 'none'
}
[IO.File]::WriteAllText($seaConfigPath, ($seaConfig | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))

Write-Host "Preparando blob SEA de Node.js $nodeVersion..."
& $nodePath --experimental-sea-config $seaConfigPath
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $seaBlob -PathType Leaf)) { throw 'No se pudo generar el blob SEA.' }

# Generate and inject with the exact same Node 22 binary. mt.exe runs before
# postject because pkg overlays are not stable after PE resource rewrites.
Copy-Item -LiteralPath $nodePath -Destination $installerExe -Force
Remove-ExistingAuthenticodeSignature -Path $installerExe -SigntoolExe $signtoolExe
Embed-RequireAdministratorManifest -Path $installerExe -MtExe $mtExe
Write-Host 'Inyectando launcher SEA...'
npx --yes postject@1.0.0-alpha.6 $installerExe NODE_SEA_BLOB $seaBlob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
if ($LASTEXITCODE -ne 0) { throw "postject no pudo inyectar el blob SEA (exit code $LASTEXITCODE)." }

if ($SigningMode -eq 'Authenticode') {
  $verified = Sign-AndVerifyInstaller -Path $installerExe -Thumbprint $SigningThumbprint -TimestampUrl $TimestampUrl
  Write-Host "Authenticode válido: thumbprint $($verified.SignerCertificate.Thumbprint) con timestamp."
} else {
  Write-Warning 'UNSIGNED_QA: ejecutable generado sin Authenticode; no es apto para despliegue.'
}

Write-Host "Instalador generado:"
Write-Host ("  Ejecutable: {0}" -f $installerExe)
Write-Host ("  Payload  : {0}" -f $payload)
Write-Host ("  Version  : {0}" -f $packageVersion)
Write-Host "Build QA sin firma: -DeploymentOrigin https://deploy.example -MtExePath C:\SDK\bin\x64\mt.exe -SigningMode UnsignedQA"
Write-Host "Build release: -DeploymentOrigin https://deploy.example -MtExePath C:\SDK\bin\x64\mt.exe -SigningMode Authenticode -SigningThumbprint <thumbprint> -TimestampUrl https://timestamp.example/rfc3161"
Write-Host "Uso del EXE firmado: ejecútelo sin argumentos; el origin y -Enroll están embebidos."
Write-Host "Opcionales permitidos: --install-root <ruta> y --auto-reader-usb-ids <vid:pid,...>."
Write-Host "El EXE firmado rechaza --base-url, --manifest-url y cualquier otro override operativo."
