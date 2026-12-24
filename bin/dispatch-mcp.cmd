@echo off
setlocal
call "%~dp0resolve-node.cmd" "%~dp0..\src\mcp\mcp-server.js" %*
exit /b %ERRORLEVEL%
