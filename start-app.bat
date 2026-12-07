@echo off
setlocal EnableExtensions
title Openscreen (dev)
cd /d "%~dp0"

rem Dev port, assigned by the local port registry (ports.mjs claim openscreen).
set "PORT=8242"
set "STAMP=node_modules\.openscreen-lock.sha256"

rem --- 1. Runtime check ----------------------------------------------------
where node >nul 2>&1 || (
	echo [Openscreen] Node.js was not found on PATH. Install Node.js 22 or newer, then run this again.
	goto :fail
)
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set "NODE_MAJOR=%%v"
if %NODE_MAJOR% LSS 22 (
	echo [Openscreen] Node.js 22 or newer is required. Found:
	node -v
	goto :fail
)

rem --- 2. Already running? -------------------------------------------------
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if not errorlevel 1 (
	echo [Openscreen] Already running: port %PORT% is in use, so its window should already be open.
	echo [Openscreen] Close the other Openscreen console window to stop it.
	timeout /t 8 >nul
	exit /b 0
)

rem --- 3. Dependencies: npm ci only when package-lock.json changed -----------
set "LOCK_HASH="
for /f "skip=1 delims=" %%h in ('certutil -hashfile package-lock.json SHA256') do if not defined LOCK_HASH set "LOCK_HASH=%%h"
if defined LOCK_HASH set "LOCK_HASH=%LOCK_HASH: =%"
set "OLD_HASH="
if exist "%STAMP%" set /p OLD_HASH=<"%STAMP%"
if not exist "node_modules" set "OLD_HASH="
rem An unreadable hash counts as changed, so a broken check never skips the install.
if not defined LOCK_HASH set "OLD_HASH=unknown"
if /i not "%LOCK_HASH%"=="%OLD_HASH%" (
	echo [Openscreen] Installing dependencies from package-lock.json. This takes a few minutes...
	call npm ci || (
		echo [Openscreen] npm ci failed. See the messages above.
		goto :fail
	)
	> "%STAMP%" echo %LOCK_HASH%
)

rem Newer npm versions may skip Electron's postinstall step; fetch the binary if it is missing.
if not exist "node_modules\electron\path.txt" (
	echo [Openscreen] Downloading the Electron runtime...
	node node_modules\electron\install.js || (
		echo [Openscreen] Electron download failed.
		goto :fail
	)
)

rem --- 4. Start (Vite dev server + Electron window) ------------------------
echo [Openscreen] Starting on port %PORT%. The app window opens when the build is ready.
echo [Openscreen] Keep this window open; close it to stop Openscreen.
call npx vite --port %PORT% --strictPort
if errorlevel 1 (
	echo [Openscreen] The app stopped with an error. See the messages above.
	goto :fail
)
exit /b 0

:fail
echo.
pause
exit /b 1
