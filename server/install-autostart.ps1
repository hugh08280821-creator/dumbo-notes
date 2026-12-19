# Start the Dumbo Notes server at every Windows sign-in (a shortcut in the Startup folder),
# and start it now. Undo with uninstall-autostart.ps1.
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$startup = [Environment]::GetFolderPath('Startup')
$link = Join-Path $startup 'Dumbo Notes 서버.lnk'
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($link)
$s.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
$s.Arguments = '"' + (Join-Path $here 'start-hidden.vbs') + '"'
$s.WorkingDirectory = $here
$s.Description = 'Dumbo Notes 노트북 서버 (동기화)'
$s.Save()
Write-Host "자동 시작 등록: $link"
Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('"' + (Join-Path $here 'start-hidden.vbs') + '"')
Write-Host '서버를 켰어요. 브라우저에서 http://localhost:8764 를 열어 확인하세요.'
