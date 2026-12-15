using System.Text.Json;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;

namespace IlsonManager;

public partial class ConnectionDetails : Window
{
    private readonly Clients api;
    private readonly string key;
    private string? revision;
    private string? baseline;
    private string? nameRevision;
    private bool busy;
    private readonly bool revoke;
    private bool finished;

    // Information (rename) and revocation are separate entry points; revocation opens on its review.
    internal ConnectionDetails(Clients api, string key, bool revoke = false)
    {
        this.api = api;
        this.key = key;
        this.revoke = revoke;
        InitializeComponent();
        Ui.Fit(this);
        Title = revoke ? Loc.T("연결 철회", "Revoke connection") : Loc.Key("details.title");
        if (revoke) Dismiss.Content = Loc.Key("common.cancel");
        Loaded += async (_, _) => await Run(revoke ? "preview" : "inspect");
        Closing += (_, e) => e.Cancel = busy;
        PreviewKeyDown += (_, e) => {
            if (e.Key != Key.F5) return;
            e.Handled = true;
            RefreshClick(this, e);
        };
    }

    private void ShowDetails(JsonElement data, bool review)
    {
        var row = data.TryGetProperty("grants", out _) ? AccessConnection.ParseDetails(data) : AccessConnection.ParseRow(data.GetProperty("connection"));
        if (row.Key != key) throw new JsonException();
        var revoked = row.Revoked;
        if (!review && row.Active) {
            baseline = data.GetProperty("baseline").GetString();
            Rename.Visibility = Visibility.Visible;
        }
        Identity.Text = $"{row.Label}   ·   {row.State}   ·   {key}";
        Client.Text = Loc.T($"클라이언트 표시 이름   {data.GetProperty("client").GetString()}   (요청자 제공)",
            $"Client display name   {data.GetProperty("client").GetString()}   (given by the requester)");
        Scope.Text = row.Summary;
        var paths = data.GetProperty("folders").EnumerateArray().Select(p => p.GetString()).ToArray();
        Folders.Text = paths.Length == 0 ? Loc.T("허용 폴더 없음", "No allowed folders") :
            string.Join("\n", paths.Select(p => p + Loc.T("   (하위 폴더 포함)", "   (with subfolders)")));
        static string Names(ToolRegistration[] items) => items.Length == 0 ? Loc.T("없음", "none") : string.Join(", ", items.Select(i => i.Label));
        Programs.Text = Loc.T($"등록 카탈로그   {Names(row.Catalogs)}\n일반 프로그램   {Names(row.Named)}",
            $"Registered catalogs   {Names(row.Catalogs)}\nRegular programs   {Names(row.Named)}");
        var grants = row.Grants.Where(g => g.Code != "ended").ToArray();
        GrantsTitle.Text = revoked ? Loc.T("작업자 권한 종료됨", "Agent grants ended") :
            review ? Loc.T($"종료될 권한   {grants.Length}건", $"Grants to end   {grants.Length:N0}") :
            Loc.T($"작업자 권한   {grants.Length}건", $"Agent grants   {grants.Length:N0}");
        Workers.Text = revoked ? Loc.T("이 연결에서는 권한을 부여하거나 기간을 재설정할 수 없습니다.",
                "On this connection, access cannot be granted and periods cannot be reset.") :
            grants.Length == 0 ? (review ? Loc.T("종료될 권한이 없습니다.", "No grants will end.") :
                Loc.T("사용 중이거나 재설정 가능한 권한이 없습니다.", "No grants are in use or can be reset.")) :
            string.Join("\n", grants.Select(g => $"{g.Agent}   ·   {g.Status}   ·   {g.Rights}" +
                (g.Detailed ? $"   ·   {g.FolderText}" : "") + Loc.T("   ·   만료 ", "   ·   expires ") + g.LocalExpiry));
        var tasks = data.GetProperty("tasks").EnumerateArray().Select(t => {
            var tool = t.GetProperty("tool").GetString() switch {
                "pc_exec" => Loc.T("명령", "command"), "pc_code" => Loc.T("스크립트", "script"), _ => throw new JsonException()
            };
            var status = t.GetProperty("requested").GetBoolean() ? Loc.T("중단 요청 중", "stop requested") : Loc.T("실행 중", "running");
            var time = DateTimeOffset.FromUnixTimeMilliseconds(t.GetProperty("started").GetInt64()).LocalDateTime
                .ToString(Loc.Korean ? "MM.dd HH:mm:ss" : "MMM d HH:mm:ss", Loc.Culture);
            return $"{t.GetProperty("agent").GetString()}   ·   {tool}   ·   {t.GetProperty("ref").GetString()}   ·   {status}   ·   " +
                Loc.T("시작 ", "started ") + time;
        }).ToArray();
        var known = data.GetProperty("available").GetBoolean();
        TasksTitle.Text = known ? Loc.T($"실행 중인 작업   {tasks.Length}건", $"Running tasks   {tasks.Length:N0}") :
            Loc.T("실행 상태 미확인", "Run state unknown");
        Tasks.Text = !known ? Loc.T("서버의 현재 작업 목록을 확인할 수 없습니다.", "The server's current task list cannot be read.") :
            tasks.Length == 0 ? Loc.T("기록된 실행 작업이 없습니다.", "No running tasks are recorded.") : string.Join("\n", tasks);
        Heading.Text = review ? Loc.T("연결 철회 검토", "Review connection revocation") : Loc.Key("details.title");
        Feedback.Text = revoked ? Loc.T("이미 철회된 연결입니다.", "This connection is already revoked.") :
            review ? Loc.T($"검토만 했습니다. 종료될 권한 {grants.Length}건   ·   {TasksTitle.Text}",
                $"Reviewed only. Grants to end: {grants.Length:N0}   ·   {TasksTitle.Text}") :
            Loc.T("한 작업자만 종료하려면 작업자 권한의 ‘회수…’를 쓰세요.", "To end a single agent, use “Retire…” in Agent grants.");
        if (review) {
            CompletedTarget.Text = $"{row.Label}   ·   {key}";
            revision = data.GetProperty("revision").GetString() ?? throw new JsonException();
            Warning.Visibility = Confirm.Visibility = Apply.Visibility = Visibility.Visible;
            Apply.Content = grants.Length == 0 ? Loc.Key("details.revoke") :
                Loc.T($"연결 철회 · 권한 {grants.Length}건 종료", $"Revoke connection · end {Ui.Count(grants.Length, "grant", "grants")}");
        }
        Body.Visibility = Visibility.Visible;
        Scroll.ScrollToTop();
    }

    private void RenameClick(object sender, RoutedEventArgs e)
    {
        if (busy || baseline == null || revision != null) return;
        Rename.Visibility = Visibility.Collapsed;
        NamePanel.Visibility = Visibility.Visible;
        Heading.Text = Loc.T("연결 이름 변경", "Rename connection");
        GrantsTitle.Text = Loc.T("유지되는 작업자 권한", "Agent grants that stay");
        NameHint.Text = Loc.T("새 이름은 문자, 숫자, 하이픈, 밑줄로 1~40자까지 입력하세요. 비밀 정보는 넣지 마세요.",
            "Enter a new name of 1–40 letters, digits, hyphens or underscores. Do not include secrets.");
        Feedback.Text = Loc.T("권한, 로그인과 실행 중인 작업은 유지됩니다.", "Grants, the sign-in and running tasks are kept.");
        NewLabel.Focus();
    }

    private async void NameClick(object sender, RoutedEventArgs e)
    {
        if (busy || baseline == null || !NamePanel.IsVisible) return;
        busy = true;
        NamePanel.IsEnabled = Reload.IsEnabled = Dismiss.IsEnabled = false;
        Feedback.Foreground = Brushes.DarkSlateGray;
        var label = NewLabel.Text.Trim();
        var applied = false;
        try {
            if (nameRevision == null) {
                var plan = await api.Connection("preview", new { action = "relabel", key, baseline, label });
                nameRevision = plan.GetProperty("revision").GetString()!;
                NewLabel.Text = plan.GetProperty("label").GetString()!;
                NewLabel.IsReadOnly = true;
                NameHint.Text = $"{plan.GetProperty("previous")}   →   {NewLabel.Text}";
                NameSave.Content = Loc.T("이름 변경", "Rename");
                Feedback.Text = Loc.T("검토만 했습니다. CLI에서 기존 이름을 쓰고 있으면 새 이름으로 바꾸세요. 연결 키는 유지됩니다.",
                    "Reviewed only. If the CLI uses the old name, switch to the new one. The connection key stays the same.");
            } else {
                var result = await api.Connection("apply", new { action = "relabel", key, baseline, label, revision = nameRevision });
                applied = result.GetProperty("applied").GetBoolean();
            }
        } catch (Exception ex) {
            nameRevision = null;
            NewLabel.IsReadOnly = false;
            NameSave.Content = Loc.Key("details.name.review");
            NameHint.Text = Loc.T("새 이름을 입력하거나 새로고침하세요.", "Enter a new name or refresh.");
            Ui.Say(Feedback, ex is OperatorError ? ex.Message : Loc.T("이름 변경 결과를 확인할 수 없습니다. 새로고침하세요.",
                "The result of the rename cannot be confirmed. Refresh."), true);
        } finally {
            busy = false;
            NamePanel.IsEnabled = Reload.IsEnabled = Dismiss.IsEnabled = true;
        }
        if (applied) {
            await Run("inspect");
            if (Body.IsVisible) Ui.Say(Feedback, Loc.T("✓ 연결 이름을 변경했습니다.", "✓ The connection was renamed."));
        }
    }

    private async Task Run(string step)
    {
        if (busy || (step == "preview" && NamePanel.IsVisible) || (step != "inspect" && !revoke)) return;
        var reviewed = revision;
        if (step == "apply" && (reviewed == null || Confirm.IsChecked != true)) return;
        busy = true;
        nameRevision = baseline = null;
        Rename.Visibility = NamePanel.Visibility = Visibility.Collapsed;
        NewLabel.Clear();
        NewLabel.IsReadOnly = false;
        NameSave.Content = Loc.Key("details.name.review");
        revision = null;
        Confirm.IsChecked = false;
        Reload.IsEnabled = Dismiss.IsEnabled = Apply.IsEnabled = false;
        Done.Visibility = Body.Visibility = Warning.Visibility = Confirm.Visibility = Apply.Visibility = Visibility.Collapsed;
        Heading.Text = Title;
        Feedback.Foreground = Brushes.DarkSlateGray;
        Feedback.Text = step == "apply" ? Loc.T("연결을 철회하고 있습니다.", "Revoking the connection.") :
            Loc.T("연결을 확인하고 있습니다.", "Checking the connection.");
        try {
            if (step == "apply") {
                var result = await api.Connection(step, new { action = "revoke", key, revision = reviewed });
                if (!result.GetProperty("applied").GetBoolean()) throw new JsonException();
                finished = true;
                Heading.Text = Loc.T("연결 철회 완료", "Connection revoked");
                Done.Visibility = Visibility.Visible;
                Dismiss.Content = Loc.Key("common.close");
                Ui.Say(Feedback, Loc.T("✓ 철회했습니다. 새로고침하면 철회된 연결의 정보를 확인할 수 있습니다.",
                    "✓ Revoked. Refresh to see the revoked connection's information."));
            } else {
                var review = step == "preview";
                ShowDetails(await api.Connection(step, new { action = review ? "revoke" : "details", key }), review);
            }
        } catch (Exception e) {
            Ui.Say(Feedback, (e is OperatorError ? e.Message : Loc.T("연결 상태를 확인할 수 없습니다. 새로고침 후 확인하세요.",
                "The connection state cannot be read. Refresh and check.")) +
                (step == "apply" ? Loc.T(" 철회되지 않았을 수 있습니다.", " It may not have been revoked.") : ""), true);
        } finally {
            busy = false;
            Dismiss.IsEnabled = Reload.IsEnabled = true;
        }
    }

    private async void RefreshClick(object sender, RoutedEventArgs e) => await Run(revoke && !finished ? "preview" : "inspect");
    private async void ApplyClick(object sender, RoutedEventArgs e) => await Run("apply");
    private void Consent(object sender, RoutedEventArgs e) => Apply.IsEnabled = !busy && revision != null && Confirm.IsChecked == true;
    private void DismissClick(object sender, RoutedEventArgs e) => Close();
}
