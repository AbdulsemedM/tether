' Starts the bridge (with auto-restart) without a console window. Used by the logon task.
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
sh.Run "cmd /c """ & dir & "\start-bridge.cmd""", 0, False
