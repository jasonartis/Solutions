@echo off
rem Picks up the latest public-website copy from the private Customers folder (docs/35).
rem Double-click it, or run it from a terminal. Optional: pass a different website folder as the first argument.
rem
rem It copies ONLY website\template.html and website\fonts\*.woff2 + README.txt into this repo.
rem It never writes to the Customers folder. It does NOT commit or push; it only shows what changed.

cd /d "%~dp0.."

echo.
echo === Syncing website copy ===
if "%~1"=="" (
  node node_modules\tsx\dist\cli.mjs scripts\site-sync.mts
) else (
  node node_modules\tsx\dist\cli.mjs scripts\site-sync.mts "%~1"
)
if errorlevel 1 (
  echo.
  echo Sync failed - see the message above. Nothing was committed.
  pause
  exit /b 1
)

echo.
echo === What changed in the repo (website files only) ===
git status --short -- apps/web/site-source apps/web/public/site-fonts

echo.
echo Next step: ask Claude to review the diff, commit and push (a push to master deploys the site).
pause
