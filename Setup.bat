@echo off
rem One-time setup on each computer. Fetches the app shell (Electron), the
rem program that draws the Writing App window. It is not kept in the GitHub
rem repository because it is too large and differs per kind of computer.
setlocal
cd /d "%~dp0"
set "VER=45.7.0"
if not defined RUNTIME_DIR set "RUNTIME_DIR=%~dp0runtime"
if exist "%RUNTIME_DIR%\electron.exe" (
  echo The app shell is already installed. Start the app with "Writing App.bat".
  if "%~1"=="" pause
  exit /b 0
)
set "ARCH=x64"
set "SHA=911cf1d9f6f0af55971f53a3e316b5c22706eaba6c54095f976446932c3cfd82"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "ARCH=arm64"
if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "SHA=b4756526bc623e05e30449d5b514f7bd80e4b0c9179bffd0ef3898d88b6f3c4f"
set "ZIP=electron-v%VER%-win32-%ARCH%.zip"
set "URL=https://github.com/electron/electron/releases/download/v%VER%/%ZIP%"
set "TMPZIP=%TEMP%\%ZIP%"
echo.
echo Writing App needs its app shell, Electron %VER%. This is a one-time download
echo of about 160 MB from the official Electron releases on GitHub:
echo.
echo   %URL%
echo.
choice /c YN /m "Download it now"
if errorlevel 2 exit /b 1
echo.
curl.exe -L --fail --progress-bar -o "%TMPZIP%" "%URL%"
if errorlevel 1 powershell -NoProfile -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri $env:URL -OutFile $env:TMPZIP"
if not exist "%TMPZIP%" goto failed
echo Checking the download...
powershell -NoProfile -Command "if ((Get-FileHash -Algorithm SHA256 -LiteralPath $env:TMPZIP).Hash -ne $env:SHA) { exit 1 }"
if errorlevel 1 goto badsum
echo Unpacking...
if not exist "%RUNTIME_DIR%" mkdir "%RUNTIME_DIR%"
tar.exe -xf "%TMPZIP%" -C "%RUNTIME_DIR%"
if errorlevel 1 powershell -NoProfile -Command "Expand-Archive -LiteralPath $env:TMPZIP -DestinationPath $env:RUNTIME_DIR -Force"
del "%TMPZIP%"
if not exist "%RUNTIME_DIR%\electron.exe" goto failed
echo.
echo Done. Start the app with "Writing App.bat".
if "%~1"=="" pause
exit /b 0

:badsum
echo The download does not match its expected checksum, so it was not installed.
del "%TMPZIP%"

:failed
echo.
echo Setup did not finish. To do it by hand: download
echo   %URL%
echo and unzip its contents into this folder, so that it holds electron.exe:
echo   %RUNTIME_DIR%
pause
exit /b 1
