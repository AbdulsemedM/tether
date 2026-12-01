@echo off
rem Runs the bridge and restarts it if it ever stops. Started hidden by run-hidden.vbs at logon.
cd /d "%~dp0"
if not exist data mkdir data
:loop
rem Keep the log small: start a new one past 5 MB.
for %%F in (data\bridge.log) do if %%~zF GTR 5000000 move /y data\bridge.log data\bridge.old.log >nul
echo %date% %time% starting bridge >> data\bridge.log
rem Run the built bundle with plain node (lightest). Without a build, fall back to tsx, which
rem sits at the monorepo root (npm workspaces) or here in a standalone install.
if exist dist\bridge.js (
  node dist\bridge.js >> data\bridge.log 2>&1
) else (
  set TSX=..\node_modules\tsx\dist\cli.mjs
  if exist node_modules\tsx\dist\cli.mjs set TSX=node_modules\tsx\dist\cli.mjs
  node %TSX% src\bridge.ts >> data\bridge.log 2>&1
)
rem Exit code 3 = another bridge already owns the port; leave it running and quit.
if %errorlevel%==3 exit /b 3
timeout /t 10 /nobreak >nul
goto loop
