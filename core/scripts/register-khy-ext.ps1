param([string[]]$Exts = @('.json','.yaml','.yml','.toml'))
$prog = 'KhyJsonFile'
foreach ($ext in $Exts) {
  $owp = "HKCU:\Software\Classes\$ext\OpenWithProgids"
  New-Item -Path $owp -Force | Out-Null
  New-ItemProperty -Path $owp -Name $prog -PropertyType None -Value ([byte[]]@()) -Force | Out-Null
  # set default ProgID
  Set-ItemProperty -Path "HKCU:\Software\Classes\$ext" -Name '(default)' -Value $prog -ErrorAction SilentlyContinue
  Write-Host "registered $ext"
}
