using Microsoft.Win32;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace IlsonManager;

public partial class CatalogManager : Window
{
    private readonly Clients api;
    private readonly AccessConnection connection;
    private Dictionary<string, string>? reviewed;
    private bool busy, done;
    private readonly int index;
    private string Operation => index switch {
        0 => Loc.T("등록", "Register"), 1 => Loc.T("수정본 등록", "Register revision"), _ => Loc.T("등록 해제", "Unregister")
    };
    // Set when the owner chooses "Grant to an agent…" after a registration.
    internal string? GrantLabel { get; private set; }

    // One fixed operation per entry point: "add", "replace" or "remove".
    internal CatalogManager(Clients api, AccessConnection connection, string mode, string? label = null, string? file = null,
        string? digest = null)
    {
        if (!connection.CanPrepare) throw new OperatorError("활성 연결과 명령 범위를 확인하세요.", "Check that the connection is active and allows commands.");
        this.api = api;
        this.connection = connection;
        index = mode switch { "add" => 0, "replace" => 1, "remove" => 2, _ => throw new ArgumentException(null, nameof(mode)) };
        InitializeComponent();
        Ui.Fit(this);
        Title = Heading.Text = index switch {
            0 => Loc.Key("cat.add.title"), 1 => Loc.T("수정본 등록", "Register revision"), _ => Loc.T("카탈로그 등록 해제", "Unregister catalog")
        };
        ActionName.Text = Operation;
        Target.Text = $"{connection.Label}   ·   {connection.Key}";
        Existing.ItemsSource = connection.Catalogs.Select(x => x.Label).Where(x => x != "—").ToArray();
        if (label != null) Existing.SelectedItem = label;
        if (index == 0) NewName.Text = label;
        if (file != null) {
            FilePath.Text = file;
            Digest.Text = digest;
        }
        Closing += (_, e) => e.Cancel = busy;
        ShowMode();
    }

    private void ShowMode()
    {
        NewName.Visibility = index == 0 ? Visibility.Visible : Visibility.Collapsed;
        Existing.Visibility = index == 0 ? Visibility.Collapsed : Visibility.Visible;
        FileFields.Visibility = index == 2 ? Visibility.Collapsed : Visibility.Visible;
        Instructions.Text = index switch {
            0 => Loc.T("‘준비’ 마법사에서 저장한 파일과 SHA-256을 입력하세요. 등록 후에도 파일을 같은 위치에 보관하세요.",
                "Enter the file and SHA-256 saved by the ‘Prepare’ wizard. Keep the file in the same place after registering."),
            1 => Loc.T("‘수정본 준비…’에서 새 파일을 만드세요. 같은 이름의 등록이 새 파일을 가리키게 됩니다.",
                "Make the new file with ‘Prepare revision…’. The registration with the same name then points to the new file."),
            _ => Loc.T("이 연결에서 등록만 해제합니다. 원본 매니페스트와 스킬 폴더는 그대로 둡니다.",
                "Only removes the registration from this connection. The original manifest and skill folders stay.")
        };
        Ui.Say(Feedback, Loc.T("검토 단계에서는 등록이 바뀌지 않습니다.", "Reviewing does not change the registration."));
    }

    private void ChooseFile(object sender, RoutedEventArgs e)
    {
        var dialog = new OpenFileDialog { Filter = Loc.T("매니페스트 (*.json)|*.json", "Manifest (*.json)|*.json"), CheckFileExists = true };
        if (dialog.ShowDialog(this) == true) { FilePath.Text = dialog.FileName; Digest.Clear(); }
    }

    private void DismissClick(object sender, RoutedEventArgs e) => Close();

    private void ResetReview()
    {
        reviewed = null;
        Changes.ItemsSource = null;
        Confirmed.IsChecked = false;
        Fields.IsEnabled = true;
        Back.Visibility = Review.Visibility = Visibility.Collapsed;
        Guide.Visibility = Visibility.Visible;
        Next.Content = Loc.Key("cat.review");
        Next.Style = (Style)FindResource("Primary");
    }

    private void BackClick(object sender, RoutedEventArgs e)
    {
        ResetReview();
        Ui.Say(Feedback, Loc.T("입력을 고친 뒤 다시 검토하세요.", "Correct the input and review again."));
    }

    private async Task Preview()
    {
        var label = index == 0 ? NewName.Text.Trim() : Existing.SelectedItem as string;
        if (label == null || !Regex.IsMatch(label, @"\A[a-z][a-z0-9-]{0,39}\z"))
            throw new OperatorError("카탈로그 이름을 확인하세요. 영문 소문자로 시작하고 소문자·숫자·하이픈을 사용합니다.",
                "Check the catalog name. It starts with a lowercase letter and uses lowercase letters, digits and hyphens.");
        var request = new Dictionary<string, string> {
            ["key"] = connection.Key, ["label"] = label,
            ["action"] = index switch { 0 => "add", 1 => "replace", _ => "remove" }
        };
        if (index != 2) {
            var digest = Digest.Text.Trim().ToLowerInvariant();
            if (!Regex.IsMatch(digest, @"\A[0-9a-f]{64}\z") || string.IsNullOrWhiteSpace(FilePath.Text))
                throw new OperatorError("검토한 매니페스트와 64자리 SHA-256을 입력하세요.",
                    "Enter the reviewed manifest and its 64-character SHA-256.");
            request["file"] = FilePath.Text.Trim();
            request["digest"] = digest;
        }
        var reply = await api.ManageCatalog("preview", request);
        request["revision"] = reply.GetProperty("revision").GetString()!;
        var changes = reply.GetProperty("changes").EnumerateArray().Select(CatalogChange.Parse).ToArray();
        Summary.Text = $"catalog-{label}   ·   {Operation}   ·   " +
            string.Join("   ", changes.GroupBy(c => c.Change).Select(g => $"{g.Key} {g.Count().ToString("N0", Loc.Culture)}"));
        Previous.Text = reply.TryGetProperty("previous", out var previous) ? Loc.T("기존 SHA-256  ", "Current SHA-256  ") + previous.GetString() : "";
        Changes.ItemsSource = changes;
        var missing = reply.GetProperty("unavailable").GetBoolean();
        Ui.Say(Feedback, missing ? Loc.T("기존 파일을 확인할 수 없어 항목 비교가 불가능합니다.", "The current file cannot be read, so entries cannot be compared.") :
            index == 2 ? Loc.T("검토만 했습니다. 파일은 그대로 두고 등록만 해제합니다.", "Reviewed only. The files stay; only the registration is removed.") :
            Loc.T("검토만 했습니다. 작업자 권한은 바뀌지 않습니다.", "Reviewed only. Agent grants do not change."), missing);
        Confirmed.Content = missing ? Loc.T("기존 파일을 확인할 수 없음을 이해하고 등록을 해제합니다.",
                "I understand the current file cannot be read, and I unregister it.") :
            Loc.T($"대상 연결과 변경점을 확인했으며 {Operation}에 동의합니다.",
                $"I have checked the connection and the changes, and I agree to: {Operation}.");
        Confirmed.IsChecked = false;
        Fields.IsEnabled = false;
        Guide.Visibility = Visibility.Collapsed;
        Back.Visibility = Review.Visibility = Visibility.Visible;
        Next.Content = Operation;
        Next.Style = (Style)FindResource(index == 2 ? "DangerFilled" : "Primary");
        reviewed = request;
    }

    private async void NextClick(object sender, RoutedEventArgs e)
    {
        if (busy || done) return;
        if (reviewed != null && Confirmed.IsChecked != true) {
            Ui.Say(Feedback, Loc.T("대상 연결과 변경점을 확인하고 동의하세요.", "Check the connection and the changes, and agree."), true);
            return;
        }
        busy = true;
        Pages.IsEnabled = Next.IsEnabled = Back.IsEnabled = Dismiss.IsEnabled = false;
        Ui.Say(Feedback, Loc.T("확인 중…", "Checking…"));
        try {
            if (reviewed == null) await Preview();
            else {
                await api.ManageCatalog("apply", reviewed);
                done = true;
                Next.Visibility = Back.Visibility = Confirmed.Visibility = Visibility.Collapsed;
                Summary.Text = $"catalog-{reviewed["label"]}   ·   " + Loc.T($"{Operation} 완료", $"{Operation}: done");
                Ui.Say(Feedback, index == 2 ? Loc.T("✓ 등록을 해제했습니다. 원본 파일은 그대로입니다. 닫으면 목록을 갱신합니다.",
                        "✓ Unregistered. The original files stay. Closing refreshes the list.") :
                    Loc.T("✓ 등록했습니다. 아직 어떤 작업자도 쓸 수 없습니다. 작업자에게 부여하거나 닫으세요.",
                        "✓ Registered. No agent can use it yet. Grant it to an agent or close."));
                Dismiss.Content = Loc.Key("common.close");
                if (index != 2 && connection.HasFolders) {
                    GrantNext.Visibility = Visibility.Visible;
                    GrantNext.Focus();
                }
            }
        } catch (Exception ex) {
            ResetReview();
            Ui.Say(Feedback, ex is OperatorError ? ex.Message : Loc.T("결과를 확인할 수 없습니다. 창을 닫고 등록 상태를 확인하세요.",
                "The result cannot be confirmed. Close this window and check the registration."), true);
        } finally {
            busy = false;
            Pages.IsEnabled = Next.IsEnabled = Back.IsEnabled = Dismiss.IsEnabled = true;
        }
    }

    private void GrantClick(object sender, RoutedEventArgs e)
    {
        if (!done || reviewed == null || index == 2) return;
        GrantLabel = reviewed["label"];
        Close();
    }
}

// One reviewed catalog entry. The server sends Korean text for the CLI and codes for this app;
// the codes decide what is shown, and the Korean text is used only if a code is unknown.
internal sealed record CatalogChange(string Name, string Change, string Kind)
{
    private static readonly Dictionary<string, string> Reasons = new() {
        ["server"] = "server settings", ["declaration"] = "tool declaration", ["input"] = "input rules",
        ["folder"] = "folder", ["document"] = "document", ["data"] = "data", ["dependency"] = "dependencies",
    };

    private static string? KindText(JsonElement kind) => kind.GetProperty("code").GetString() switch {
        "mcp-general" => Loc.T("MCP · 일반 입력", "MCP · free input"),
        "mcp-fixed" => Loc.T("MCP · 고정 입력", "MCP · fixed input"),
        "skill-live" => Loc.T("스킬 · 실시간 자료", "Skill · live data"),
        "skill-fixed" when kind.TryGetProperty("files", out var files) && files.TryGetInt32(out var n) =>
            Loc.T($"스킬 · 자료 {n}개 고정", $"Skill · {Ui.Count(n, "file", "files")} fixed"),
        _ => null,
    };

    internal static CatalogChange Parse(JsonElement item)
    {
        var name = item.GetProperty("name").GetString() ?? "—";
        var change = item.GetProperty("change").GetString() ?? "—";
        var kind = item.GetProperty("kind").GetString() ?? "—";
        if (Loc.Korean || !item.TryGetProperty("changeCode", out var code)) return new(name, change, kind);
        var shown = code.GetString() switch {
            "added" => "Added", "removed" => "Removed", "changed" => "Changed", "kept" => "Kept", _ => null
        };
        var kinds = item.GetProperty("kinds").EnumerateArray().Select(KindText).ToArray();
        var reasons = item.GetProperty("reasons").EnumerateArray()
            .Select(r => Reasons.TryGetValue(r.GetString() ?? "", out var t) ? t : null).ToArray();
        if (shown == null || kinds.Length == 0 || kinds.Any(k => k == null) || reasons.Any(r => r == null)) return new(name, change, kind);
        var scope = string.Join(" → ", kinds);
        return new(name, shown, reasons.Length == 0 ? scope : $"{scope}  ·  changed: {string.Join(", ", reasons)}");
    }
}
