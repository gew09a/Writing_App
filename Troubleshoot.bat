@echo off
rem Starts Writing App with its messages shown in this window, for when
rem something is not working. Normally use "Writing App.bat".
setlocal
cd /d "%~dp0"
if not exist "runtime\electron.exe" (
  echo The app shell is not installed yet. Run Setup.bat first.
  pause
  exit /b 1
)
echo Starting Writing App. Its messages appear below. Close the app window to finish.
echo.
"runtime\electron.exe" . --enable-logging
echo.
echo The app has closed. Its recent messages are also kept in data\app.log
pause
