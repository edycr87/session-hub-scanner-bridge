param(
  [string]$Root = $PSScriptRoot,
  [switch]$AsJson
)

$ErrorActionPreference = 'Stop'

$bridgeRoot = (Resolve-Path $Root).Path
$portableNode = Join-Path $bridgeRoot 'node.exe'
if (Test-Path -LiteralPath $portableNode -PathType Leaf) {
  $node = $portableNode
} else {
  $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
}

$js = @'
const serial = require('serialport');
const portApi = serial.SerialPort || serial;

(async () => {
  try {
    const ports = await portApi.list();
    const items = (ports || []).map((port) => {
      const candidate = port || {};
      const path = candidate.path || candidate.comName || candidate.name || '';
      const manufacturer = candidate.manufacturer || '';
      const serialNumber = candidate.serialNumber || '';
      const pnpId = candidate.pnpId || '';
      const vendorId = candidate.vendorId || '';
      const productId = candidate.productId || '';
      const usbId = `${vendorId}:${productId}`.replace(/^:|:$/g, '');
      const deviceId = String(serialNumber).trim() || String(pnpId).trim() || usbId || path.toLowerCase();

      return {
        path,
        manufacturer,
        serial_number: serialNumber,
        pnp_id: pnpId,
        usb_id: usbId,
        device_id: deviceId,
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
  $json = $js | & $node - | Out-String
  if ($LASTEXITCODE -ne 0) { throw "No se pudieron listar los puertos serie. Node: $LASTEXITCODE" }
} finally {
  Pop-Location
}

$data = $json | ConvertFrom-Json
if ($null -eq $data -or -not $data.PSObject.Properties['items']) { throw 'La lista de puertos serie es invalida.' }
if ($AsJson) {
  $json.Trim()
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
