# Notes installer for Windows (per user, no admin rights needed).
#
#   Double-click "Install Notes (Windows).cmd", or run:
#   powershell -ExecutionPolicy Bypass -File installer\install.ps1 [-NoStartup] [-NoLaunch] [-Yes] [-Force]
#
# Run from the source folder, this is update.cmd: get, build and install the latest.
# -Force installs even if the installed copy is newer.
#
# Installs to %LOCALAPPDATA%\Programs\notes-app, adds a Start menu entry,
# starts the notes server at login (unless -NoStartup), and registers an
# uninstaller under Settings > Apps. Your notes and settings are never touched.

param(
  [switch]$NoStartup,
  [switch]$NoLaunch,
  [switch]$Yes,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
# Release zip: the app is in "app" beside the installer folder. Source
# checkout: it's the build output in "dist" (run "npm run build" first).
$Source = Join-Path (Split-Path -Parent $Here) 'app'
$FromSource = $false
if (-not (Test-Path (Join-Path $Source 'server.js'))) {
  $Dist = Join-Path (Split-Path -Parent $Here) 'dist'
  if ((Test-Path (Join-Path $Dist 'server.js')) -or (Test-Path (Join-Path (Split-Path -Parent $Here) 'package.json'))) {
    $Source = $Dist
    $FromSource = $true
  }
}
$Dest = Join-Path $env:LOCALAPPDATA 'Programs\notes-app'
$StartMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Notes.lnk'
$StartupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Notes (background).lnk'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\notes-app'

function Say($msg) { Write-Host "  $msg" }
function Ask($question) {
  if ($Yes) { return $true }
  $answer = Read-Host "  $question [Y/n]"
  return ($answer -eq '' -or $answer -match '^[Yy]')
}
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Node-Ok {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return $false }
  $v = (& $cmd.Source --version) -replace '^v', ''
  $parts = $v.Split('.')
  return ([int]$parts[0] -gt 22) -or ([int]$parts[0] -eq 22 -and [int]$parts[1] -ge 13)
}
function Winget-Install($id, $what) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw "$what is missing and winget isn't available. Install $what yourself, then run this again."
  }
  if (-not (Ask "$what is needed. Install it now with winget?")) { throw "$what is required." }
  & winget install --id $id -e --source winget --accept-source-agreements --accept-package-agreements
  if ($LASTEXITCODE -ne 0) { throw "winget couldn't install $what (exit $LASTEXITCODE)." }
  Refresh-Path
}

Write-Host ''
Write-Host 'Installing Notes' -ForegroundColor Cyan

# (From the source folder, unbuilt is fine: it's handed to the updater below, which builds.)
if (-not (Test-Path (Join-Path $Source 'server.js')) -and -not ($FromSource -and -not $env:NOTES_UPDATING)) {
  if ($FromSource) { throw "This is the source folder and the app isn't built yet. Run .\update.cmd in $(Split-Path -Parent $Here) instead: it builds, then installs." }
  throw "Can't find the app files next to the installer ($Source). Extract the whole zip first."
}

# 1. Prerequisites
if (-not (Node-Ok)) { Winget-Install 'OpenJS.NodeJS.LTS' 'Node.js 22 or newer' }
if (-not (Node-Ok)) { throw 'Node.js 22.13 or newer is still not on the PATH. Open a new terminal and run the installer again.' }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Winget-Install 'Git.Git' 'Git' }
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'git is still not on the PATH. Open a new terminal and run the installer again.' }
$Node = (Get-Command node).Source
Say "Node.js: $Node ($(& $Node --version))"
Say "git:     $((Get-Command git).Source)"

# From a source checkout there's one way in: the updater pulls and builds first, then
# runs this again (NOTES_UPDATING set) to install. Installing dist\ as it stands could
# put an old build in place.
$Up = Split-Path -Parent $Here
if (-not $env:NOTES_UPDATING -and (Test-Path (Join-Path $Up 'scripts\update.mjs'))) {
  Say 'This is the source folder, so this gets, builds and installs the latest Notes (the same as update.cmd).'
  $pass = @()
  if ($NoStartup) { $pass += '-NoStartup' }
  if ($NoLaunch) { $pass += '-NoLaunch' }
  if ($Force) { $pass += '--force' }
  & $Node (Join-Path $Up 'scripts\update.mjs') @pass
  exit $LASTEXITCODE
}

# Never replace a newer copy with an older one. Each build says what it is in
# build.json: version, then commits since that release. (Copies from before
# build.json existed have none, and are replaced.)
$HaveFile = Join-Path $Dest 'build.json'
$NextFile = Join-Path $Source 'build.json'
if (-not $Force -and (Test-Path $HaveFile) -and (Test-Path $NextFile)) {
  try {
    $have = Get-Content -Raw $HaveFile | ConvertFrom-Json
    $next = Get-Content -Raw $NextFile | ConvertFrom-Json
    function Build-Key($b) { @(([string]$b.version).Split('.') | ForEach-Object { [int]$_ }) + @([int]$b.ahead) }
    function Build-Label($b) { $l = [string]$b.version; if ([int]$b.ahead) { $l += "+$($b.ahead)" }; if ($b.commit -and $b.commit -ne 'unknown') { $l += " $($b.commit)" }; $l }
    $a = Build-Key $have; $b = Build-Key $next; $older = $false
    for ($i = 0; $i -lt [Math]::Max($a.Count, $b.Count); $i++) {
      $d = [int]$b[$i] - [int]$a[$i]
      if ($d -gt 0) { break }
      if ($d -lt 0) { $older = $true; break }
    }
  } catch { $older = $false }
  if ($older) {
    throw "Notes $(Build-Label $have) is installed, which is newer than this one ($(Build-Label $next)), so nothing was changed. To get the latest, run update.cmd in your Notes source folder (or use the newest release). To install this older one anyway, run this again with -Force."
  }
}

# 2. Stop a running copy (it syncs first), then copy the app
if (Test-Path (Join-Path $Dest 'server.js')) {
  $old = Join-Path $Dest 'server.js'
  & $Node $old stop | Out-Null
  # Wait until it has really exited (final sync, up to ~10 s): older versions
  # free the port before they finish, so look for the process too. If it won't
  # stop, say so rather than install a version that isn't the one running.
  $deadline = (Get-Date).AddSeconds(20)
  do {
    Start-Sleep -Milliseconds 500
    & $Node $old running | Out-Null
    $answering = $LASTEXITCODE -eq 0
    $left = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($old, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
  } while (($answering -or $left.Count) -and (Get-Date) -lt $deadline)
  if ($answering -or $left.Count) {
    $how = 'Sign out and back in'
    if ($left.Count) { $how = "End it with:  Stop-Process -Id $(($left | ForEach-Object { $_.ProcessId }) -join ',')   (your saved notes are safe), or sign out and back in" }
    throw "Notes is still running and did not stop when asked. $how, then run the installer again."
  }
}
# An open Notes window closes now (it saves first) and reopens with the new version.
$WindowExe = Join-Path $Dest 'window\Notes.exe'
function Get-NotesWindow { @(Get-Process -Name Notes -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $WindowExe }) }
Get-NotesWindow | ForEach-Object { [void]$_.CloseMainWindow() }
$deadline = (Get-Date).AddSeconds(10)
while (@(Get-NotesWindow).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
if (@(Get-NotesWindow).Count) { throw 'The Notes window is still open. Close it, then run the installer again.' }
# The server's helpers (terminal, system-wide music keys) end with it; a running .exe can't be replaced,
# so give them a moment, then end any left over (they hold nothing of yours).
function Get-NotesHelpers { @(Get-Process -Name notes-hotkeys, notes-volume, notes-pty -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($Dest, [StringComparison]::OrdinalIgnoreCase) }) }
$deadline = (Get-Date).AddSeconds(5)
while (@(Get-NotesHelpers).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
Get-NotesHelpers | Stop-Process -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
Get-ChildItem $Dest -Exclude 'uninstall.ps1' | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
Copy-Item -Recurse -Force (Join-Path $Source '*') $Dest
# From a source checkout, dist\ also holds source maps; the release zip leaves them out.
if ($FromSource) { Get-ChildItem $Dest -Recurse -Filter '*.map' | Remove-Item -Force }
Copy-Item -Force (Join-Path $Here 'uninstall.ps1') $Dest
Copy-Item -Force (Join-Path $Here 'assets\icon.ico') $Dest
# Windows caches icons by path, through restarts and reinstalls, so shortcuts point
# at a copy named after the picture: a new icon is a new path. (icon.ico stays for
# anything still pointing at it.)
$IconHash = (Get-FileHash (Join-Path $Dest 'icon.ico') -Algorithm SHA256).Hash.Substring(0, 8).ToLower()
$Icon = Join-Path $Dest "icon-$IconHash.ico"
Copy-Item -Force (Join-Path $Dest 'icon.ico') $Icon
Say "Installed to $Dest"

# The window is its own program: it needs to be told how to start the server.
$HasWindow = $false
if (Test-Path $WindowExe) {
  [IO.File]::WriteAllLines((Join-Path $Dest 'window\window.cfg'), [string[]]@("program=$Node", "arguments=`"$Dest\server.js`" launch --no-window"))
  $HasWindow = (Start-Process -FilePath $WindowExe -ArgumentList '--check' -Wait -PassThru).ExitCode -eq 0
  if (-not $HasWindow) { Say 'Notes will open in a browser: install the "Microsoft Edge WebView2 Runtime" for its own window.' }
}

# 3. Shortcuts. The Start menu opens Notes' own window, which starts the server
#    if needed. Otherwise "launch" does both; WindowStyle 7 keeps its brief
#    console minimised.
$shell = New-Object -ComObject WScript.Shell
function Make-Shortcut($path, $arguments) {
  $lnk = $shell.CreateShortcut($path)
  $lnk.TargetPath = $Node
  $lnk.Arguments = "`"$Dest\server.js`" $arguments"
  $lnk.WorkingDirectory = $Dest
  $lnk.IconLocation = $Icon
  $lnk.WindowStyle = 7
  $lnk.Description = 'Git-backed Markdown notes'
  $lnk.Save()
}
if ($HasWindow) {
  $lnk = $shell.CreateShortcut($StartMenu)
  $lnk.TargetPath = $WindowExe
  $lnk.Arguments = ''
  $lnk.WorkingDirectory = Split-Path -Parent $WindowExe
  $lnk.IconLocation = $Icon
  $lnk.WindowStyle = 1
  $lnk.Description = 'Git-backed Markdown notes'
  $lnk.Save()
} else {
  Make-Shortcut $StartMenu 'launch'
}
Say 'Added "Notes" to the Start menu (right-click it to pin to the taskbar).'
# Installed from the source folder: one desktop shortcut that pulls, builds,
# installs and launches the newest version.
$Update = Join-Path (Split-Path -Parent $Here) 'update.cmd'
if ($FromSource -and (Test-Path $Update)) {
  $lnk = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Update Notes.lnk'))
  $lnk.TargetPath = $Update
  $lnk.WorkingDirectory = Split-Path -Parent $Update
  $lnk.IconLocation = $Icon
  $lnk.Description = 'Install and launch the latest version of Notes'
  $lnk.Save()
  Say 'Added "Update Notes" to the desktop: double-click it to get and open the latest version.'
}
if ($NoStartup) {
  if (Test-Path $StartupLnk) { Remove-Item $StartupLnk -Force }
} else {
  Make-Shortcut $StartupLnk 'launch --no-window'
  Say 'Notes will sync in the background from login.'
}

# A pinned taskbar button is a copy of a shortcut, made when it was pinned.
$Pinned = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
Get-ChildItem $Pinned -Filter '*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {
  $lnk = $shell.CreateShortcut($_.FullName)
  if ($lnk.IconLocation.StartsWith("$Dest\icon", [StringComparison]::OrdinalIgnoreCase)) {
    $lnk.IconLocation = $Icon
    $lnk.Save()
  }
}

# 4. Settings > Apps entry
New-Item -Path $UninstallKey -Force | Out-Null
$version = (& $Node (Join-Path $Dest 'server.js') version)
Set-ItemProperty $UninstallKey -Name DisplayName -Value 'Notes'
Set-ItemProperty $UninstallKey -Name DisplayVersion -Value $version
Set-ItemProperty $UninstallKey -Name Publisher -Value 'notes-app'
Set-ItemProperty $UninstallKey -Name DisplayIcon -Value $Icon
Set-ItemProperty $UninstallKey -Name InstallLocation -Value $Dest
Set-ItemProperty $UninstallKey -Name UninstallString -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$Dest\uninstall.ps1`""
Set-ItemProperty $UninstallKey -Name NoModify -Value 1 -Type DWord
Set-ItemProperty $UninstallKey -Name NoRepair -Value 1 -Type DWord

Write-Host ''
Write-Host "Done. Notes $version is installed." -ForegroundColor Green
if (-not $NoLaunch) {
  & $Node (Join-Path $Dest 'server.js') launch
  Say 'Opening Notes. The first time, it asks where to keep your notes.'
}
