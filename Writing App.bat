@echo off
rem Opens Writing App in its own window. Closing the window quits the app
rem (and KoboldCpp, if the app started it). Nothing else needs to be installed.
setlocal
cd /d "%~dp0"
if not exist "runtime\electron.exe" (
  call "%~dp0Setup.bat" auto
  if errorlevel 1 exit /b 1
)
start "" "runtime\electron.exe" .
