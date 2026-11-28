@echo off
rem Runs the Home Remote server and restarts it if it ever stops.
rem Started by the "Home Remote" scheduled task; output goes to server.log.
rem The first argument, if given, is the full path to node.exe.
set "NODE=%~1"
if "%NODE%"=="" set "NODE=node"
cd /d "%~dp0.."
:loop
echo [%date% %time%] starting Home Remote>> server.log
"%NODE%" "%CD%\server.js" >> server.log 2>&1
echo [%date% %time%] server stopped, restarting in 5 seconds>> server.log
rem ping is used as a sleep because "timeout" fails without a console
ping -n 6 127.0.0.1 > nul
goto loop
