@echo off
rem One-click launcher for Novel Agent. All logic lives in scripts/launch.mjs.
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH. Install Node.js 20.18+ from https://nodejs.org/
  pause
  exit /b 1
)
node scripts\launch.mjs %*
if errorlevel 1 pause
