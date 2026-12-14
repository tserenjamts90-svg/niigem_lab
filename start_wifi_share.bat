@echo off
chcp 65001 > nul
setlocal
cd /d "%~dp0"
where node > nul 2>&1
if errorlevel 1 (
  echo Node.js suulgana uu: https://nodejs.org
  pause
  exit /b 1
)
set HOST=0.0.0.0
set PORT=3000
echo ================================
echo NiigemLab - neg Wi-Fi deer huvaaltsah
echo ================================
echo Tanii computer: http://localhost:3000
echo Busad device-d: http://TANII_IPV4_HAYAG:3000
echo IPv4 haygaa dooroos harna uu:
ipconfig
echo ================================
echo Zovhon itgedeg private Wi-Fi deer turshina uu.
echo ================================
node server.js
pause
