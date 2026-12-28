@echo off
setlocal
set "APP_DIR=%~dp0.."
"%APP_DIR%\node\node.exe" "%APP_DIR%\server\clients\cli\core-cli.ts" %*
