@echo off
setlocal
if not defined GODOT (
  for /f "delims=" %%G in ('where Godot_v4.7.2-stable_win64.exe 2^>nul') do if not defined GODOT set "GODOT=%%G"
)
if not defined GODOT (
  for /f "delims=" %%G in ('where godot.exe 2^>nul') do if not defined GODOT set "GODOT=%%G"
)
if not defined NODE (
  for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined NODE set "NODE=%%N"
)
if not defined NODE (
  echo 未找到 Node.js，请设置 NODE 环境变量或将 Node.js 加入 PATH。
  pause
  exit /b 1
)
set "ROOT=%~dp0"
set "LIB=%ROOT%..\profiles\test-home-core"

if not exist "%LIB%" mkdir "%LIB%"
if not exist "%GODOT%" (
  echo 未找到 Godot 4.7.2，请设置 GODOT 环境变量或将 Godot 加入 PATH。
  pause
  exit /b 1
)

echo 启动家庭核心桥……
start "CoNest Home Bridge" "%NODE%" "%ROOT%bridge\home-core-bridge.mjs" --library "%LIB%" --ensure-role "测试角色" --port 8766 --token test-token --config "%ROOT%data\home-bridge.json"
timeout /t 3 /nobreak >nul

echo 启动小屋……
start "" "%GODOT%" --path "%ROOT%"
