// Windows Script Host. Node's statfs on Windows returns zero for the filesystem type.
var fs = new ActiveXObject("Scripting.FileSystemObject")
function supported(drive) {
  return (drive.DriveType === 2 || drive.DriveType === 1) && drive.IsReady && drive.FileSystem === "NTFS"
}
if (WScript.Arguments(0) === "list") {
  for (var drives = new Enumerator(fs.Drives); !drives.atEnd(); drives.moveNext()) {
    var item = drives.item()
    try { if (supported(item)) WScript.Echo(item.DriveLetter) } catch (unavailable) {}
  }
} else if (supported(fs.GetDrive(WScript.Arguments(0)))) WScript.Echo("local NTFS")
