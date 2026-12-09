@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_DEBUG="
set "NODE_DEBUG_NATIVE="
set "NODE_CHANNEL_FD="
set "NODE_CHANNEL_SERIALIZATION_MODE="
set "NODE_REDIRECT_WARNINGS="
set "NODE_EXTRA_CA_CERTS="
set "NODE_V8_COVERAGE="
set "NODE_COMPILE_CACHE="
set "NODE_DISABLE_COMPILE_CACHE=1"
if not exist "%~dp0resources\runtime\node\node.exe" goto missing
if not exist "%~dp0resources\app\local-ipc\friend-share-cli.mjs" goto missing
"%~dp0resources\runtime\node\node.exe" --no-global-search-paths "%~dp0resources\app\local-ipc\friend-share-cli.mjs" %*
exit /b %errorlevel%
:missing
echo {"id":null,"ok":false,"error":{"code":"SHARE_RUNTIME_MISSING","message":"Extract the complete CoNest folder before running this command."}}
exit /b 1
