@echo off
setlocal
for %%I in ("%~dp0..\..") do set "CONEST_ROOT=%%~fI"
cd /d "%CONEST_ROOT%"
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
set "NODE_PATH="
set "COHABIT_DATA_DIR="
set "TEMP=%CONEST_ROOT%\profiles\.temp"
set "TMP=%TEMP%"
if not exist "%TEMP%" mkdir "%TEMP%"
start "" "%CONEST_ROOT%\runtime\CohabitStudio.exe" "%CONEST_ROOT%\app" --conest-profile=daily-candidate
exit /b %errorlevel%
