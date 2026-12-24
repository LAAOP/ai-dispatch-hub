@echo off
setlocal
set "NODE_BIN="

if defined DISPATCH_HUB_NODE (
  if exist "%DISPATCH_HUB_NODE%" set "NODE_BIN=%DISPATCH_HUB_NODE%"
)

if not defined NODE_BIN (
  if exist "%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" (
    set "NODE_BIN=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
  )
)

if not defined NODE_BIN (
  if exist "%USERPROFILE%\.workbuddy\binaries\node\versions\22.23.4-6\node.exe" (
    set "NODE_BIN=%USERPROFILE%\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
  )
)

if not defined NODE_BIN (
  for /f "delims=" %%i in ('where node 2^>nul') do (
    if not defined NODE_BIN set "NODE_BIN=%%i"
  )
)

if not defined NODE_BIN (
  echo [ai-dispatch-hub] Error: Node.js ^>= 20 not found. Set DISPATCH_HUB_NODE or install Node.js 22+. >&2
  exit /b 1
)

"%NODE_BIN%" %*
exit /b %ERRORLEVEL%
