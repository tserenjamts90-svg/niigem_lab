@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
echo =============================================
echo NiigemLab - Blueprint and Word Export
echo =============================================
where node >nul 2>&1
if errorlevel 1 (
  echo ERROR: Node.js is missing. Install it from https://nodejs.org
  pause
  exit /b 1
)
where railway >nul 2>&1
if errorlevel 1 (
  echo Railway CLI missing. Open CMD and run:
  echo     npm i -g @railway/cli
  echo Then re-open this BAT file.
  pause
  exit /b 1
)
echo IMPORTANT: Back up your EXISTING Railway Volume before updating.
echo Keep your existing /data Volume connected.
echo Choose your existing NiigemLab project, environment and service when prompted.
echo.
choice /C YN /M "Have you created a manual Railway Volume Backup"
if errorlevel 2 exit /b 0
call railway login
if errorlevel 1 (
  echo Login failed.
  pause
  exit /b 1
)
echo Select the existing NiigemLab Railway project...
call railway link
if errorlevel 1 (
  echo Linking project failed.
  pause
  exit /b 1
)
call railway status
if errorlevel 1 exit /b 1
choice /C YN /M "Deploy to the project, environment and service shown above"
if errorlevel 2 exit /b 0
call railway up
if errorlevel 1 (
  echo Deploy failed. Check Railway service logs and configuration.
  pause
  exit /b 1
)
echo.
echo Your existing public domain stays the same. Verify the service in Railway Deployments.
pause
