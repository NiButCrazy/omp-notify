Option Explicit

Dim uri, shell, scriptPath, command
If WScript.Arguments.Count <> 1 Then WScript.Quit 2
uri = LCase(WScript.Arguments(0))
With New RegExp
  .Pattern = "^omp-notify://focus/[a-f0-9]{16}/?$"
  .IgnoreCase = False
  If Not .Test(uri) Then WScript.Quit 2
End With

scriptPath = CreateObject("Scripting.FileSystemObject").BuildPath(CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName), "activate.ps1")
command = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & Replace(scriptPath, """", "") & """ """ & uri & """"
Set shell = CreateObject("WScript.Shell")
WScript.Quit shell.Run(command, 0, True)
