// Windows Script Host. Node's statfs on Windows returns zero for the filesystem type.
var drive = new ActiveXObject("Scripting.FileSystemObject").GetDrive(WScript.Arguments(0))
if ((drive.DriveType === 2 || drive.DriveType === 1) && drive.FileSystem === "NTFS") WScript.Echo("local NTFS")
