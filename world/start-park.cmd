@echo off
setlocal
if not defined GODOT (
  for /f "delims=" %%G in ('where Godot_v4.7.2-stable_win64.exe 2^>nul') do if not defined GODOT set "GODOT=%%G"
)
if not defined GODOT (
  for /f "delims=" %%G in ('where godot.exe 2^>nul') do if not defined GODOT set "GODOT=%%G"
)
if not exist "%GODOT%" (
  echo 未找到 Godot 4.7.2，请设置 GODOT 环境变量或将 Godot 加入 PATH。
  pause
  exit /b 1
)
start "" "%GODOT%" --path "%~dp0" res://scenes/park_visual.tscn
