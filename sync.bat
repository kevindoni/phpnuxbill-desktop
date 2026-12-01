@echo off
title Sinkronisasi Data PhpNuxBill Desktop
cd /d "%~dp0"
node sync-from-web.mjs
echo.
pause
