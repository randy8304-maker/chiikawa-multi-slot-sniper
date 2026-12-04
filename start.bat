@echo off
setlocal
set "APP_DIR=%~dp0"
pushd "%APP_DIR%" >nul 2>&1
if errorlevel 1 (
  echo ERROR: Cannot open the application folder:
  echo %APP_DIR%
  pause
  exit /b 1
)

set "APP_MAIN=%APP_DIR%main.js"
set "APP_EXE=%APP_DIR%runtime\electron\electron.exe"
if not exist "%APP_EXE%" set "APP_EXE=%APP_DIR%node_modules\electron\dist\electron.exe"

if not exist "%APP_MAIN%" (
  echo ERROR: main.js is missing. Keep all application files together.
  popd
  pause
  exit /b 1
)

if not exist "%APP_EXE%" (
  echo ERROR: Electron runtime was not found.
  echo Portable install: copy the complete Windows x64 Electron dist folder to:
  echo   %APP_DIR%runtime\electron\
  echo Development install: run npm install in this folder first.
  popd
  pause
  exit /b 1
)

echo Starting Hakelong Shopping Helper...
if not exist "%APP_DIR%logs" mkdir "%APP_DIR%logs" >nul 2>&1
"%APP_EXE%" "%APP_MAIN%" > "%APP_DIR%logs\latest-startup.txt" 2>&1
set "APP_EXIT=%ERRORLEVEL%"
>> "%APP_DIR%logs\latest-startup.txt" echo.
>> "%APP_DIR%logs\latest-startup.txt" echo Launcher exit code: %APP_EXIT%
popd

if not "%APP_EXIT%"=="0" (
  echo.
  echo ERROR: The app closed with exit code %APP_EXIT%.
  echo Check that the Electron runtime folder is complete and try again.
  pause
  exit /b %APP_EXIT%
)

exit /b 0
