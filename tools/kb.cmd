@echo off
setlocal
set "KB_CONFIG=%~dp0..\kb.config.json"
set "KB_ROOT=%~dp0..\knowledge"
set "KB_DATA_DIR=%~dp0..\.kb"
node "%~dp0..\dist\cli.js" %*
