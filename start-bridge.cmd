@echo off
rem Runs the bridge and restarts it if it ever stops. Started hidden by run-hidden.vbs at logon.
cd /d "%~dp0"
if not exist data mkdir data
:loop
rem Keep the log small: start a new one past 5 MB.
for %%F in (data\bridge.log) do if %%~zF GTR 5000000 move /y data\bridge.log data\bridge.old.log >nul
echo %date% %time% starting bridge >> data\bridge.log
node node_modules\tsx\dist\cli.mjs src\bridge.ts >> data\bridge.log 2>&1
rem Exit code 3 = another bridge already owns the port; leave it running and quit.
if %errorlevel%==3 exit /b 3
timeout /t 10 /nobreak >nul
goto loop
