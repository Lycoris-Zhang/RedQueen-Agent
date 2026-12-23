' RedQueen launcher for Windows Task Scheduler (ASCII only: WSH reads scripts as ANSI).
' Runs node without a console window, restarts it 10s after an abnormal exit,
' and waits so Task Scheduler keeps the task in Running state.
' Args: [runtimeDir] [nodeDir]   (either may be an empty string)
'
' The file name and the entry point (bin\redqueen.js) are deliberately different from
' WhiteQueen's run-hidden.vbs / src\index.js, so the two agents' stop scripts never kill each other.
Option Explicit

Dim fso, shell, env, here, root, nodeExe, nodeDir, cmd, code
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
Set env = shell.Environment("PROCESS")

here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
shell.CurrentDirectory = root

If WScript.Arguments.Count > 0 Then
  If Len(WScript.Arguments(0)) > 0 Then env("REDQUEEN_RUNTIME_DIR") = WScript.Arguments(0)
End If

nodeExe = "node"
If WScript.Arguments.Count > 1 Then
  nodeDir = WScript.Arguments(1)
  If Len(nodeDir) > 0 Then
    ' Put RedQueen's own Node first on PATH so npm / npx / node in child processes use it too.
    env("PATH") = nodeDir & ";" & env("PATH")
    nodeExe = nodeDir & "\node.exe"
  End If
End If

Do
  cmd = """" & nodeExe & """ ""bin\redqueen.js"""
  code = shell.Run(cmd, 0, True)
  If code = 0 Then Exit Do
  WScript.Sleep 10000
Loop

WScript.Quit code
