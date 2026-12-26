' Launches backup-pc-daily.ps1 completely hidden (no flashing console window)
' and propagates its exit code back to Windows Task Scheduler.
Option Explicit

Dim fso, shell, scriptDir, psScript, cmd, exitCode
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = fso.BuildPath(scriptDir, "backup-pc-daily.ps1")
cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & psScript & """"

exitCode = shell.Run(cmd, 0, True)
WScript.Quit exitCode
