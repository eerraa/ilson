using System.IO;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;

namespace IlsonManager;

// One vocabulary for every screen. See MANAGER.md for the glossary.
internal static class Ui
{
    // Confirmation for immediate actions. Checks replace it to avoid a modal window.
    internal static Func<Window, string, string, string, bool> Confirm = ConfirmDialog.Ask;

    public static string AllWarning => Loc.T("전체 명령은 작업 폴더 밖에서도 임의의 프로그램을 실행할 수 있습니다. 카탈로그 선택은 명령 실행을 제한하지 않습니다.",
        "All commands can run any program, even outside the work folder. Choosing catalogs does not limit commands.");
    public static string NamedWarning => Loc.T("지정한 프로그램과 MCP 도구는 파일 읽기 전용 권한으로도 작업 폴더 밖에 쓰거나 외부와 통신할 수 있습니다.",
        "Named programs and MCP tools can write outside the work folder or reach the network, even with read-only file access.");
    public static string Busy => Loc.T("다른 작업을 처리하는 중입니다.", "Another operation is in progress.");
    public static string Masked => Loc.T("이름이 가려진 작업자는 CLI에서 관리하세요.", "Manage agents with masked names in the CLI.");
    public static string Ended => Loc.T("종료된 권한은 다시 쓸 수 없습니다.", "An ended grant cannot be used again.");
    public static string Inactive => Loc.T("클라이언트 로그인이 끝나지 않은 연결입니다. 로그인 후 F5를 누르세요.",
        "The client has not finished signing in on this connection. Press F5 after it signs in.");
    public static string Revoked => Loc.T("철회된 연결입니다. 조회만 할 수 있습니다.", "This connection was revoked. It can only be viewed.");
    public static string NoFolders => Loc.T("허용 폴더가 없습니다. 허용 범위 탭에서 폴더를 추가하세요.",
        "There are no allowed folders. Add a folder on the Scope tab.");
    public static string NoCommands => Loc.T("이 연결의 허용 범위에서 명령 실행이 꺼져 있습니다.", "Commands are turned off in this connection's scope.");

    public static string Status(string code) => code switch {
        "issued" => Loc.T("사용 중", "In use"), "expired" => Loc.T("만료(재설정 가능)", "Expired (can be reset)"),
        "ended" => Loc.T("종료", "Ended"), "blocked" => Loc.T("차단", "Blocked"),
        _ => throw new System.Text.Json.JsonException()
    };
    public static string Commands(string code) => code switch {
        "none" => Loc.T("명령 없음", "No commands"), "named" => Loc.T("지정 프로그램만", "Named programs only"),
        "all" => Loc.T("전체 명령", "All commands"),
        _ => throw new System.Text.Json.JsonException()
    };
    public static string ConnectionState(string code) => code switch {
        "active" => Loc.T("활성", "Active"), "inactive" => Loc.T("미활성", "Inactive"), "revoked" => Loc.T("철회", "Revoked"),
        _ => throw new System.Text.Json.JsonException()
    };
    public static string Allowed(bool allowed) => allowed ? Loc.T("허용", "allowed") : Loc.T("금지", "not allowed");
    // The preset name for a grant: the risk ladder of section "What a grant allows".
    public static string Rights(bool write, string commands, int named) => commands switch {
        "all" => Loc.T("전체 명령", "All commands"),
        "named" => Loc.T($"지정 프로그램 {named}개", $"{Count(named, "named program", "named programs")}") +
            (write ? Loc.T(" · 쓰기", " · write") : ""),
        _ => write ? Loc.T("읽기·쓰기", "Read and write") : Loc.T("읽기 전용", "Read only")
    };
    public static string Reason(string? code) => code switch {
        null => "", "owner" => Loc.T("직접 회수", "retired by owner"), "expired" => Loc.T("만료", "expired"),
        "ceiling" => Loc.T("허용 범위 밖", "outside scope"), "revoked" => Loc.T("연결 철회", "connection revoked"),
        "program" => Loc.T("지정 프로그램 변경", "named program changed"),
        "folder" => Loc.T("보호 폴더이거나 폴더 없음", "protected or missing folder"), _ => Loc.T("기타", "other")
    };

    // Numbers and units in the display language. Korean counts take a counter word, English counts a plural.
    public static string Count(int n, string one, string many) => $"{n.ToString("N0", Loc.Culture)} {(n == 1 ? one : many)}";
    public static string Items(int n) => Loc.T($"{n.ToString("N0", Loc.Culture)}건", Count(n, "item", "items"));
    public static string Ms(long ms) => ms.ToString("N0", Loc.Culture) + " ms";
    public static string Clock(DateTimeOffset at) => at.LocalDateTime.ToString(Loc.Korean ? "MM.dd HH:mm" : "MMM d HH:mm", Loc.Culture);
    public static string Stamp(DateTimeOffset at) => at.LocalDateTime.ToString(Loc.Korean ? "MM.dd  HH:mm:ss" : "MMM d  HH:mm:ss", Loc.Culture);
    public static string Full(DateTimeOffset at) => at.LocalDateTime.ToString(Loc.Korean ? "yyyy.MM.dd  HH:mm" : "MMM d, yyyy  HH:mm", Loc.Culture);
    public static string Time(DateTimeOffset at) => at.LocalDateTime.ToString("HH:mm:ss", Loc.Culture);
    public static string Left(DateTimeOffset expires, DateTimeOffset now)
    {
        var span = expires - now;
        if (span <= TimeSpan.Zero) return Loc.T("만료됨", "expired");
        if (span.TotalHours >= 48) return Unit(Math.Floor(span.TotalDays), "일", "day", "days");
        if (span.TotalMinutes >= 90) return Unit(Math.Floor(span.TotalHours), "시간", "hour", "hours");
        return Unit(Math.Max(1, Math.Ceiling(span.TotalMinutes)), "분", "min", "min"); // grid cells stay narrow
    }
    public static string Hours(double hours) => hours >= 24 && hours % 24 == 0 ? Unit(hours / 24, "일", "day", "days") :
        hours < 1 ? Unit(hours * 60, "분", "minute", "minutes", "0.#") : Unit(hours, "시간", "hour", "hours", "0.##");
    private static string Unit(double value, string ko, string one, string many, string format = "0")
    {
        var text = value.ToString(format, Loc.Culture);
        return Loc.Korean ? text + ko : text + " " + (text == "1" ? one : many);
    }

    // App-side preflight only. The server checks canonical identities again.
    public static bool Within(string parent, string path)
    {
        string Norm(string p) => Path.TrimEndingDirectorySeparator(Path.GetFullPath(p).Replace('/', '\\'));
        try {
            var a = Norm(parent);
            var b = Norm(path);
            return string.Equals(a, b, StringComparison.OrdinalIgnoreCase) ||
                b.StartsWith(a + "\\", StringComparison.OrdinalIgnoreCase);
        } catch { return false; }
    }
    public static string? CommonParent(IReadOnlyList<string> paths)
    {
        if (paths.Count == 0) return null;
        var parts = paths.Select(p => Path.TrimEndingDirectorySeparator(Path.GetFullPath(p)).Split('\\')).ToArray();
        int n = 0;
        while (parts.All(x => x.Length > n && string.Equals(x[n], parts[0][n], StringComparison.OrdinalIgnoreCase))) n++;
        if (n == 0) return null;
        var common = string.Join('\\', parts[0].Take(n));
        return common.EndsWith(':') ? common + "\\" : common;
    }
    // The next unused id: agent-2, agent-3, ... within 40 characters.
    public static string NextId(string agent, ICollection<string> used)
    {
        var stem = System.Text.RegularExpressions.Regex.Replace(agent, @"-\d+\z", "");
        for (int i = 2; ; i++) {
            var suffix = "-" + i;
            var candidate = stem[..Math.Min(stem.Length, 40 - suffix.Length)].TrimEnd('-') + suffix;
            if (!used.Contains(candidate)) return candidate;
        }
    }

    // Keep the button row on screen: at most 90% of the work area, min height at most 560 DIP.
    public static void Fit(Window window) => Fit(window, SystemParameters.WorkArea);
    internal static void Fit(Window window, Rect area)
    {
        double width = Math.Floor(area.Width * .9), height = Math.Floor(area.Height * .9);
        window.MinHeight = Math.Min(Math.Min(window.MinHeight, 560), height);
        window.MinWidth = Math.Min(window.MinWidth, width);
        if (window.Width > width) window.Width = width;
        if (window.Height > height) window.Height = height;
    }

    // Disabled controls keep an explanation for mouse, keyboard and screen readers.
    public static void Reason(Control control, bool enabled, string? why)
    {
        control.IsEnabled = enabled;
        ToolTipService.SetShowOnDisabled(control, true);
        var text = enabled ? control.Tag as string : why;
        control.ToolTip = string.IsNullOrEmpty(text) ? null : text;
        AutomationProperties.SetHelpText(control, enabled ? "" : why ?? "");
    }

    public static string ErrorPrefix => Loc.T("오류: ", "Error: ");
    public static void Say(TextBlock target, string text, bool error = false)
    {
        target.Foreground = error ? Brushes.Firebrick : Brushes.DarkSlateGray;
        target.Text = error && !text.StartsWith(ErrorPrefix) ? ErrorPrefix + text : text;
        AutomationProperties.SetLiveSetting(target, error ? AutomationLiveSetting.Assertive : AutomationLiveSetting.Polite);
        if (System.Windows.Automation.Peers.UIElementAutomationPeer.FromElement(target) is { } peer)
            peer.RaiseAutomationEvent(System.Windows.Automation.Peers.AutomationEvents.LiveRegionChanged);
    }
}
