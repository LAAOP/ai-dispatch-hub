@echo off
setlocal
call "%~dp0resolve-node.cmd" "%~dp0..\src\index.js" %*
exit /b %ERRORLEVEL%
