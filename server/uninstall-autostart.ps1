# Stop starting the Dumbo Notes server at sign-in (the running server keeps running until sign-out).
$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'Dumbo Notes 서버.lnk'
if (Test-Path $link) { Remove-Item $link; Write-Host "자동 시작 해제: $link" } else { Write-Host '등록되어 있지 않아요.' }
