<# :
@echo off
set "FRIDAY_SELF=%~f0"
powershell -NoProfile -ExecutionPolicy Bypass -Command "iex ([IO.File]::ReadAllText($env:FRIDAY_SELF))"
echo.
pause
exit /b
#>
# Friday vult deze regel in bij het downloaden. Leeg = testmodus.
$LoginUrl = ''

$ErrorActionPreference = 'Stop'
$testMode = -not $LoginUrl
if ($testMode) {
  # Willekeurige challenge zonder bekende verifier: de code is onbruikbaar.
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $challenge = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  $LoginUrl = 'https://accounts.magister.net/connect/authorize?client_id=M6LOAPP&redirect_uri=m6loapp%3A%2F%2Foauth2redirect%2F&scope=openid%20profile%20offline_access%20magister.mobile%20magister.ecs&response_type=code%20id_token&state=fridaytest&nonce=fridaytestnonce000&code_challenge=' + $challenge + '&code_challenge_method=S256'
  Write-Host 'TESTMODUS: de code hieronder kan niet gebruikt worden om in te loggen.' -ForegroundColor Yellow
}

$dir = Join-Path $env:TEMP 'friday-sso'
$key = 'HKCU:\Software\Classes\m6loapp'
$regKey = 'HKCU\Software\Classes\m6loapp'
$backup = Join-Path $dir 'backup.reg'
$result = Join-Path $dir 'result.txt'
$handler = Join-Path $dir 'handler.ps1'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Remove-Item -LiteralPath $result -ErrorAction SilentlyContinue

# Restant van een eerder afgebroken keer opruimen.
$old = (Get-ItemProperty -Path "$key\shell\open\command" -ErrorAction SilentlyContinue).'(default)'
if ($old -like '*friday-sso*') {
  Remove-Item -Path $key -Recurse -Force
  if (Test-Path -LiteralPath $backup) { $ErrorActionPreference = 'Continue'; reg.exe import $backup 2>$null; $ErrorActionPreference = 'Stop' }
}
Remove-Item -LiteralPath $backup -ErrorAction SilentlyContinue
if (Test-Path -Path $key) { reg.exe export $regKey $backup /y | Out-Null }

Set-Content -LiteralPath $handler -Encoding UTF8 -Value @'
param([string]$Url)
$tmp = Join-Path $PSScriptRoot 'result.tmp'
Set-Content -LiteralPath $tmp -Value $Url -Encoding UTF8
Move-Item -LiteralPath $tmp -Destination (Join-Path $PSScriptRoot 'result.txt') -Force
'@

try {
  $ps = Join-Path $PSHOME 'powershell.exe'
  $command = '"{0}" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{1}" "%1"' -f $ps, $handler
  New-Item -Path "$key\shell\open\command" -Force | Out-Null
  Set-Item -Path $key -Value 'URL:Friday login'
  New-ItemProperty -Path $key -Name 'URL Protocol' -Value '' -Force | Out-Null
  Set-Item -Path "$key\shell\open\command" -Value $command

  Write-Host 'Je browser gaat open. Log in met je schoolaccount.'
  Write-Host 'Vraagt de browser of PowerShell geopend mag worden? Kies Openen.'
  Start-Process $LoginUrl

  $deadline = (Get-Date).AddMinutes(5)
  while (-not (Test-Path -LiteralPath $result) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }

  if (Test-Path -LiteralPath $result) {
    $link = (Get-Content -LiteralPath $result -Raw).Trim()
    Write-Host ''
    Write-Host '================ JOUW FRIDAY-CODE ================' -ForegroundColor Green
    Write-Host $link
    Write-Host '==================================================' -ForegroundColor Green
    try { Set-Clipboard -Value $link; Write-Host 'Al gekopieerd: ga terug naar Friday en druk op Ctrl+V.' }
    catch { Write-Host 'Kopieer de hele regel hierboven en plak hem in Friday.' }
    Write-Host 'Deel deze code met niemand.'
    Write-Host ('Lengte: ' + $link.Length + ' tekens')
  } else {
    Write-Host 'Geen code ontvangen. Probeer het opnieuw of gebruik de consolemethode in Friday.' -ForegroundColor Red
  }
}
finally {
  $ErrorActionPreference = 'Continue'
  Remove-Item -Path $key -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $backup) { reg.exe import $backup 2>$null }
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
}
