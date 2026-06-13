@echo off
title Elle - Building Windows App
echo ============================================
echo  Elle - Gemma 4 Desktop Builder
echo  Apache 2.0 - Google DeepMind Gemma 4
echo ============================================
echo.

REM Check Node.js
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js not found. Download from https://nodejs.org
    pause
    exit /b 1
)

echo [1/4] Installing dependencies...
call npm install
if errorlevel 1 goto :error

echo [2/4] Building Windows installer...
call npx electron-builder --win --x64
if errorlevel 1 goto :error

echo.
echo ============================================
echo  BUILD COMPLETE!
echo  Find Elle-Setup.exe in the dist/ folder
echo ============================================
explorer dist
goto :end

:error
echo.
echo [ERROR] Build failed. Check the output above.
pause
exit /b 1

:end
pause
