@echo off
setlocal
call "%~dp0resolve-node.cmd" "%~dp0..\src\cli\cli.js" %*
exit /b %ERRORLEVEL%
