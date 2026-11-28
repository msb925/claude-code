@echo off
rem Double-click to stop Home Remote and remove it from Windows startup.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall-startup.ps1"
