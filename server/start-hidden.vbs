' Starts the Dumbo Notes laptop server without a window (used at Windows sign-in).
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.Run "node main.ts", 0, False
