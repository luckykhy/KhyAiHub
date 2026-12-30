$repoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$exe = Join-Path $repoRoot 'desktop\dist\win-unpacked\KhyOS Desktop.exe'
$ico = Join-Path $repoRoot 'core\works\brand\icon\khy-os.ico'
$appId = 'KhyOS Desktop.exe'

# 1. Register under Applications so it appears in "Open with"
$base = "HKCU:\Software\Classes\Applications\$appId"
New-Item -Path "$base\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path "$base\shell\open\command" -Name '(default)' -Value "`"$exe`" `"%1`""
New-Item -Path "$base\DefaultIcon" -Force | Out-Null
Set-ItemProperty -Path "$base\DefaultIcon" -Name '(default)' -Value $ico
Set-ItemProperty -Path $base -Name 'FriendlyAppName' -Value 'KhyOS Desktop'

# 2. Register ProgID
$prog = 'HKCU:\Software\Classes\KhyJsonFile'
New-Item -Path "$prog\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path "$prog\shell\open\command" -Name '(default)' -Value "`"$exe`" `"%1`""
New-Item -Path "$prog\DefaultIcon" -Force | Out-Null
Set-ItemProperty -Path "$prog\DefaultIcon" -Name '(default)' -Value $ico

# 3. Add to .json OpenWithProgids
$owp = 'HKCU:\Software\Classes\.json\OpenWithProgids'
New-Item -Path $owp -Force | Out-Null
New-ItemProperty -Path $owp -Name 'KhyJsonFile' -PropertyType None -Value ([byte[]]@()) -Force | Out-Null

# 4. Add to .json OpenWithList (exe name)
$owl = 'HKCU:\Software\Classes\.json\OpenWithList'
New-Item -Path $owl -Force | Out-Null
Set-ItemProperty -Path $owl -Name 'KhyOS Desktop.exe' -Value '' -ErrorAction SilentlyContinue

Write-Host 'registered'
