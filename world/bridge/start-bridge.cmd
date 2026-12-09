@echo off
setlocal
set "NODE=node"
set "LIB=%~dp0..\..\profiles\test-home-core"
if not exist "%LIB%" mkdir "%LIB%"
start "CoNest Home Bridge" "%NODE%" "%~dp0home-core-bridge.mjs" --library "%LIB%" --ensure-role "测试角色" --port 8765 --token local-home-token
