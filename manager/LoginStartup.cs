using Microsoft.Win32;
using System.IO;

namespace IlsonManager;

// Only manage this executable's Run value. Windows owns the separate startup preference.
internal sealed class LoginStartup
{
    internal const string Argument = "--tray";
    internal const string Entry = "Ilson Manager";
    private readonly string subkey;
    private readonly string approvedKey;
    private readonly string executable;
    private string Command => $"\"{executable}\" {Argument}";

    internal LoginStartup() : this(@"Software\Microsoft\Windows\CurrentVersion\Run",
        Environment.ProcessPath ?? "", @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run") { }

    internal LoginStartup(string subkey, string executable, string? approvedKey = null)
    {
        this.subkey = subkey;
        this.executable = executable;
        this.approvedKey = approvedKey ?? subkey + @"\Approved";
    }

    private bool Read(RegistryKey? key)
    {
        var value = key?.GetValue(Entry, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
        if (value == null) return false;
        if (value is string s && string.Equals(s, Command, StringComparison.OrdinalIgnoreCase)) return true;
        throw new OperatorError("다른 경로의 관리 앱이 시작 프로그램에 등록돼 있습니다. 기존 앱에서 자동 실행을 먼저 해제하세요.",
            "A manager app at another path is registered as a startup program. Turn off its automatic start in that app first.");
    }

    public StartupState Status()
    {
        using var key = Registry.CurrentUser.OpenSubKey(subkey);
        if (!Read(key)) return new(false, false, false);
        using var approval = Registry.CurrentUser.OpenSubKey(approvedKey);
        // Read only known Windows states. Never write or delete StartupApproved.
        return approval?.GetValue(Entry) switch {
            null => new(true, false, false),
            byte[] { Length: > 0 } data when data[0] is 2 or 6 => new(true, false, false),
            byte[] { Length: > 0 } data when data[0] is 3 or 7 => new(true, true, false),
            _ => new(true, false, false, true)
        };
    }

    public void Set(bool enabled)
    {
        using var key = Registry.CurrentUser.CreateSubKey(subkey);
        if (Read(key) == enabled) return;
        if (enabled) {
            if (!Path.IsPathFullyQualified(executable) || !File.Exists(executable) ||
                !Path.GetFileName(executable).Equals("Ilson.exe", StringComparison.OrdinalIgnoreCase) ||
                Command.Length > 260)
                throw new OperatorError("설치된 관리 앱 실행 파일에서 설정하세요. 시작 명령은 260자 이하여야 합니다.",
                    "Set this from the installed manager app. The start command must be 260 characters or fewer.");
            key.SetValue(Entry, Command, RegistryValueKind.String);
        } else {
            key.DeleteValue(Entry);
        }
        if (Read(key) != enabled) throw new OperatorError("자동 실행 변경을 확인하지 못했습니다.", "Could not confirm the change to automatic start.");
    }
}
