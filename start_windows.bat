@echo off
chcp 65001 > nul
cd /d "%~dp0"
where node > nul 2>&1
if errorlevel 1 (
  echo Node.js suulgaagui baina. https://nodejs.org haygaas Node.js 20+ suulgana uu.
  pause
  exit /b 1
)
echo NiigemLab server asaj baina...
echo Browser: http://localhost:3000
node server.js
pause
