@echo off
setlocal
set "SAVALET_HOME=%~dp0.."
node "%SAVALET_HOME%\apps\cli\src\main.ts" %*
