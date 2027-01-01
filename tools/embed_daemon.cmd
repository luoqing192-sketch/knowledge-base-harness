@echo off
setlocal
"C:\Program Files\nodejs\node.exe" "%~dp0embed_daemon.mjs" --state "%~dp0..\.kb\state\embed-daemon.json" --idle=0
