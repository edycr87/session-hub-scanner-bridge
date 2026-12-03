param(
  [string]$Root = $PSScriptRoot,
  [switch]$AsJson
)

$ErrorActionPreference = 'Stop'

$bridgeRoot = (Resolve-Path -LiteralPath $Root).Path
$node = Join-Path $bridgeRoot 'node.exe'
if (-not (Test-Path -LiteralPath $node -PathType Leaf)) {
  $node = (Get-Command node -CommandType Application -ErrorAction Stop).Source
}

$js = @'
(async () => {
  try {
    const { SerialPort } = require('serialport');
    const { readSerialIdentity } = require('./scanner-reader-identity');
    const ports = await SerialPort.list();
    const items = (ports || []).map((port) => {
      const candidate = port || {};
      const { path, serial, pnp, usb, device } = readSerialIdentity(candidate);

      return {
        path,
        manufacturer: candidate.manufacturer || '',
        serial_number: serial,
        pnp_id: pnp,
        usb_id: usb,
        device_id: device,
        description: candidate.friendlyName || candidate.description || ''
      };
    }).filter((item) => item.path);

    console.log(JSON.stringify({ items }, null, 2));
  } catch (err) {
    console.error(err && err.message ? err.message : String(err));
    process.exit(1);
  }
})();
'@

Push-Location -LiteralPath $bridgeRoot
try {
  $json = $js | & $node '-' | Out-String
  if ($LASTEXITCODE -ne 0) {
    throw "No se pudo obtener items seriales (Node devolvio $LASTEXITCODE)."
  }
} finally {
  Pop-Location
}

$data = $json | ConvertFrom-Json
if ($null -eq $data -or $null -eq $data.items) {
  throw 'No se pudo obtener items seriales.'
}
if ($AsJson) {
  Write-Output $json
  return
}

if ($data.items.Count -eq 0) {
  Write-Host 'No se detectaron puertos seriales.'
  return
}

Write-Host 'Lectores serial detectados:'
$index = 1
foreach ($item in $data.items) {
  $desc = $item.description
  if (-not $desc) { $desc = '(sin descripcion)' }
  Write-Host ("  [{0}] {1}" -f $index, $item.path)
  Write-Host ("      device_id: {0}" -f $item.device_id)
  Write-Host ("      usb_id: {0} | serial_number: {1} | pnp_id: {2}" -f $item.usb_id, $item.serial_number, $item.pnp_id)
  Write-Host ("      description: {0}" -f $desc)
  $index += 1
}
