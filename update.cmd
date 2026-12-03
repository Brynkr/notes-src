@echo off
rem Install or update Notes (the one way in, first time or any time): double-click, or run .\update.cmd
rem Pulls, builds, installs for this Windows user and opens Notes.
rem See scripts\update.mjs for what it does and its options.
rem The block is read in full before it runs: "git pull" may replace this file.
(
  where node >nul 2>nul
  if errorlevel 1 (
    echo Node.js 22.13 or newer is needed. Install it with:  winget install OpenJS.NodeJS.LTS
    echo Then run this again.
    pause
    exit /b 1
  )
  node "%~dp0scripts\update.mjs" %*
  if errorlevel 1 (
    echo.
    echo The update did not finish. See the message above.
    pause
    exit /b 1
  )
  exit /b 0
)
