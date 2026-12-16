param(
  [Parameter(Mandatory = $true)]
  [string]$BaseUrl,
  [switch]$CheckOnly,
  [switch]$HoldOpen
)

$ErrorActionPreference = 'Stop'
$root = Join-Path $env:ProgramData 'SessionHubScannerBridge'
$taskName = 'SessionHubScannerBridge'

function Get-ServerUrl([string]$Value) {
  $normalized = $Value.Trim().TrimEnd('/')
  if ($normalized -notmatch '^https://[0-9A-Za-z.-]+(?::[0-9]{1,5})?$') {
    throw 'La direccion tiene que ser una URL HTTPS del servidor.'
  }
  try { $uri = [uri]$normalized } catch { throw 'La direccion del servidor no es valida.' }
  if (-not $uri.Host) { throw 'Falta el nombre del servidor.' }
  return $normalized
}

function Select-Readers($Ports, [switch]$NonInteractive) {
  $candidates = @($Ports | Where-Object {
    $_.path -match '^COM[0-9]+$' -and $_.usb_id -match '^[0-9a-f]{4}:[0-9a-f]{4}$' -and
    ("$($_.pnp_id) $($_.manufacturer) $($_.description)" -notmatch 'Bluetooth|BTHENUM')
  } | Sort-Object { [int]$_.path.Substring(3) })
  if ($candidates.Count -lt 2) {
    throw "Se encontraron $($candidates.Count) lectores USB serie. Conecta los dos y ponelos en modo USB-COM/VCOM."
  }

  if ($candidates.Count -gt 2) {
    if ($NonInteractive) { throw 'Hay mas de dos puertos USB serie. Hace falta elegir los lectores.' }
    Write-Host 'Windows encontro otros dispositivos USB serie. Elegi los dos lectores.'
    for ($i = 0; $i -lt $candidates.Count; $i++) {
      Write-Host ('  {0}. {1} | USB {2} | {3}' -f ($i + 1), $candidates[$i].path, $candidates[$i].usb_id, $candidates[$i].manufacturer)
    }
    $selection = Read-Host 'Numeros de los dos lectores, separados por espacio'
    if ($selection -notmatch '^\s*(\d{1,4})\s+(\d{1,4})\s*$') {
      throw 'Ingresa dos numeros de la lista.'
    }
    $first = [int]$Matches[1]
    $second = [int]$Matches[2]
    if ($first -eq $second -or $first -lt 1 -or $second -lt 1 -or
        $first -gt $candidates.Count -or $second -gt $candidates.Count) {
      throw 'Elegi dos numeros distintos de la lista.'
    }
    $candidates = @($candidates[$first - 1], $candidates[$second - 1])
  }

  $readers = for ($i = 0; $i -lt $candidates.Count; $i++) {
    $device = [string]$candidates[$i].device_id
    if (-not $device -or @($Ports | Where-Object { $_.device_id -eq $device }).Count -ne 1) {
      throw "La identidad de $($candidates[$i].path) no es unica. Comprueba los dos dispositivos USB."
    }
    [ordered]@{
      reader_id = "reader-$($i + 1)"
      scanner_device_id = $device
      serial_baud_rate = 9600
    }
  }
  return $readers
}

function Get-BridgeState {
  $statePath = Join-Path $root 'bridge-state.json'
  try { Get-Content -LiteralPath $statePath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop }
  catch { return $null }
}

function Test-FreshState($State) {
  if (-not $State -or -not $State.pid -or -not $State.updated_at) { return $false }
  $age = ([DateTimeOffset]::UtcNow - [DateTimeOffset]$State.updated_at).TotalSeconds
  $process = Get-Process -Id $State.pid -ErrorAction SilentlyContinue
  return ($age -ge 0 -and $age -lt 20 -and $process.ProcessName -in 'node','session-hub-scanner-bridge')
}

function Wait-Readers($ReaderIds) {
  $deadline = [DateTimeOffset]::UtcNow.AddSeconds(180)
  $notReady = ''
  do {
    $state = Get-BridgeState
    if (Test-FreshState $state) {
      $readers = @($state.readers | Where-Object { $_.reader_id -in $ReaderIds })
      $opened = @($readers | Where-Object { $_.state -eq 'open' -and $_.serial_port -match '^COM[0-9]+$' })
      $distinctPorts = @($opened.serial_port | Sort-Object -Unique)
      $openIds = @($opened.reader_id | Sort-Object -Unique)
      if ($state.ws_ready -eq $true -and $state.host_state -eq 'ok' -and
          $openIds.Count -eq 2 -and $distinctPorts.Count -eq 2) {
        Write-Host ''
        Write-Host "Listos para vincular | Puesto: $($state.host_id) | Servidor registrado" -ForegroundColor Green
        $opened | Select-Object reader_id, serial_port, state | Format-Table -AutoSize | Out-Host
        Write-Host 'Abri el flujo de Pedidos y escanea con cada lector el codigo de vinculo que le corresponde.'
        return
      }
      $notReady = "Registro=$($state.ws_ready) | Puesto=$($state.host_state) | Puertos abiertos=$($opened.Count)/2"
    }
    Start-Sleep -Seconds 2
  } while ([DateTimeOffset]::UtcNow -lt $deadline)
  if ($notReady) { throw "El agente aun no esta listo. $notReady" }
  throw 'La tarea todavia no publico un estado actualizado de los lectores.'
}

function Start-ExistingTask($Task) {
  $state = Get-BridgeState
  if ((Test-FreshState $state) -or $Task.State -eq 'Running') { return }
  $bridgePath = [regex]::Escape((Join-Path $root 'bridge.js')) + '(?=["\s]|$)'
  $bridgeExe = Join-Path $root 'session-hub-scanner-bridge.exe'
  $active = Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='session-hub-scanner-bridge.exe'" |
    Where-Object { $_.ExecutablePath -eq $bridgeExe -or $_.CommandLine -match $bridgePath }
  if ($active) { return }
  Start-ScheduledTask -TaskName $taskName -TaskPath $Task.TaskPath
}

$delegateExit = $null
try {
  $BaseUrl = Get-ServerUrl $BaseUrl
  if (-not $CheckOnly) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
      $exe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
      $arguments = '-NoLogo -NoProfile -ExecutionPolicy Bypass -File "{0}" -BaseUrl "{1}"' -f $PSCommandPath, $BaseUrl
      if ($HoldOpen) { $arguments += ' -HoldOpen' }
      $child = Start-Process -FilePath $exe -Verb RunAs -ArgumentList $arguments -PassThru -WindowStyle Normal
      $null = $child.Handle
      $child.WaitForExit()
      $delegateExit = if ($null -eq $child.ExitCode) { 1 } else { $child.ExitCode }
      exit $delegateExit
    }
  }

  $configFile = Join-Path $root 'scanner-bridge-config.json'
  if (-not $CheckOnly -and (Test-Path -LiteralPath $configFile -PathType Leaf)) {
    try {
      $installed = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
      $configuredUrl = Get-ServerUrl ([string]$installed.base_url)
      $readers = ConvertFrom-Json -InputObject $installed.readers_json
    } catch { throw 'La instalacion existente no contiene una asignacion dual valida.' }
    if ($configuredUrl -ne $BaseUrl) { throw 'La instalacion existente corresponde a otro servidor.' }
    $ids = @($readers | ForEach-Object { $_.reader_id } | Where-Object { $_ } | Sort-Object -Unique)
    if (@($readers).Count -ne 2 -or $ids.Count -ne 2) { throw 'La instalacion existente no tiene dos lectores con nombres distintos.' }
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task -or $task.State -eq 'Disabled') { throw 'La tarea existente del agente no esta disponible.' }
    Start-ExistingTask $task
    Wait-Readers $ids
  } else {
    $json = & (Join-Path $PSScriptRoot 'discover-session-hub-readers.ps1') -AsJson
    $ports = ($json | ConvertFrom-Json).items
    $readers = @(Select-Readers -Ports $ports -NonInteractive:$CheckOnly)
    $ids = @($readers | ForEach-Object { $_.reader_id })
    $mapping = foreach ($reader in $readers) {
      $port = $ports | Where-Object { $_.device_id -eq $reader.scanner_device_id }
      [pscustomobject]@{ Lector = $reader.reader_id; Puerto = $port.path; USB = $port.usb_id }
    }
    $mapping | Format-Table -AutoSize | Out-Host
    if ($CheckOnly) { return }

    $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existingTask -or (Test-Path -LiteralPath (Join-Path $root 'bridge.js'))) {
      throw 'Hay restos de una instalacion anterior. Hace falta revisar su diagnostico antes de reemplazarla.'
    }

    $secure = Read-Host 'Clave compartida del lector' -AsSecureString
    if ($secure.Length -eq 0) { $secure.Dispose(); throw 'Falta la clave del servidor.' }
    $pointer = [IntPtr]::Zero
    try {
      $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
      $secret = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
      $readersJson = ConvertTo-Json -InputObject $readers -Depth 4 -Compress
      & (Join-Path $PSScriptRoot 'install-session-hub-scanner.ps1') -BaseUrl $BaseUrl -ReadersJson $readersJson -SharedSecret $secret -InstallUpdater false -StartUpdaterTask false
    } finally {
      if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
      Remove-Variable secret -ErrorAction SilentlyContinue
      $secure.Dispose()
    }
    Wait-Readers $ids
  }
} catch {
  Write-Host $_.Exception.Message -ForegroundColor Red
  exit 1
} finally {
  if ($HoldOpen -and $null -eq $delegateExit) { $null = Read-Host 'Presiona Enter para cerrar' }
}
