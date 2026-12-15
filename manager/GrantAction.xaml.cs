using System.Globalization;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;

namespace IlsonManager;

// One small window each for retiring a grant and for resetting its period. No editable rights.
public partial class GrantAction : Window
{
    private readonly Clients api;
    private readonly AccessConnection connection;
    private readonly AccessGrant grant;
    private readonly string action;
    private string? revision;
    private double? reviewedHours;
    // The running tasks the retirement review showed. They go back with the apply step.
    private string[]? reviewedTasks;
    private readonly string currentText;
    private bool busy;
    internal bool Applied { get; private set; }

    internal GrantAction(Clients api, AccessConnection connection, AccessGrant grant, string action)
    {
        if (action is not ("renew" or "end") || !connection.Active || grant.Masked || grant.Code == "ended" ||
            !connection.Grants.Contains(grant)) throw new ArgumentException();
        this.api = api;
        this.connection = connection;
        this.grant = grant;
        this.action = action;
        InitializeComponent();
        Ui.Fit(this);
        Target.Text = $"{connection.Label}   ·   {connection.Key}";
        Heading.Text = $"{grant.Agent}   ·   {connection.Label} ({connection.Key})";
        Current.Text = $"{grant.Rights}   ·   {grant.FolderText}" + (grant.Detailed ? Loc.T("  (하위 폴더 포함)", "  (with subfolders)") : "") +
            $"\n{grant.Status}   ·   " + Loc.T($"만료 {grant.LocalExpiry}", $"expires {grant.LocalExpiry}") +
            (grant.Code == "issued" ? Loc.T($" ({grant.Left} 남음)", $" ({grant.Left} left)") : "") +
            Loc.T($"   ·   실행 중 작업 {grant.RunningText}", $"   ·   running tasks {grant.RunningText}");
        currentText = Current.Text;
        Closing += (_, e) => e.Cancel = busy;
        if (action == "end") {
            Title = Loc.Key("action.end");
            Apply.Style = (Style)FindResource("DangerFilled");
            Apply.Content = Loc.Key("action.end");
            Warning.Text = Loc.T("회수하면 새 호출은 거부되고 실행 중 작업은 중단될 수 있습니다. 이미 바뀐 파일은 되돌리지 않습니다. " +
                    $"이 연결에서 {grant.Agent} ID는 다시 쓸 수 없습니다. 다른 작업자, 허용 범위와 등록은 그대로입니다.",
                "After retiring, new calls are refused and running tasks may stop. Files already changed are not restored. " +
                    $"The ID {grant.Agent} cannot be used again on this connection. Other agents, the scope and registrations stay as they are.");
            Confirmed.Content = Loc.T($"확인했습니다. {grant.Agent} 권한을 영구 종료합니다.", $"I understand. This ends the {grant.Agent} grant for good.");
            Loaded += async (_, _) => { Dismiss.Focus(); await Review(null); };
        } else {
            Title = Loc.T("기간 재설정", "Reset period");
            Apply.Style = (Style)FindResource("Primary");
            Apply.Content = Loc.T("기간 검토", "Review period");
            Apply.IsDefault = true;
            Apply.IsEnabled = true;
            RenewFields.Visibility = Visibility.Visible;
            Dismiss.Content = Loc.Key("common.close");
            var longest = grant.Write || grant.CommandsCode != "none" ? 72 : 8760;
            H720.Visibility = H8760.Visibility = longest > 72 ? Visibility.Visible : Visibility.Collapsed;
            Warning.Text = Loc.T("같은 ID와 같은 권한을 유지하고 만료 시각만 적용 시점부터 다시 계산합니다. 남은 시간이 줄 수 있습니다. " +
                    $"작업 프로세스와 실행 중 작업은 중단되지 않습니다. 최대 {longest.ToString("N0", Loc.Culture)}시간입니다. 권한 내용을 바꾸려면 권한 변경을 쓰세요.",
                "Keeps the same ID and the same access, and only recalculates the expiry from when it applies. The time left can get shorter. " +
                    $"The agent process and running tasks do not stop. The longest period is {longest.ToString("N0", Loc.Culture)} hours. To change the access itself, use Change grant.");
            Confirmed.Content = Loc.T("기존 만료와 새 만료를 비교했으며 기간 재설정에 동의합니다.",
                "I have compared the current and new expiry and agree to reset the period.");
            Loaded += (_, _) => DurationChanged(this, new RoutedEventArgs());
        }
    }

    private void Say(string text, bool error = false) => Ui.Say(Feedback, text, error);

    private double? SelectedHours()
    {
        if (Durations.Children.OfType<RadioButton>().FirstOrDefault(x => x.IsChecked == true) is not { } chip) return null;
        if (chip != HCustom) return double.Parse((string)chip.Tag, CultureInfo.InvariantCulture);
        return double.TryParse(Hours.Text.Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var h)
            && double.IsFinite(h) && h * 3600000 >= 1 ? h : null;
    }

    private void Invalidate()
    {
        revision = null;
        reviewedHours = null;
        Confirmed.IsChecked = false;
        Confirmed.Visibility = Visibility.Collapsed;
        Apply.Content = Loc.T("기간 검토", "Review period");
        Apply.IsDefault = true;
        Apply.IsEnabled = !busy;
    }

    private void DurationChanged(object sender, RoutedEventArgs e)
    {
        if (!IsLoaded || action != "renew") return;
        Hours.Visibility = HCustom.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        Invalidate();
        var hours = SelectedHours();
        var limit = grant.Write || grant.CommandsCode != "none" ? 72 : 8760;
        if (hours is not double h || h > limit) {
            Apply.IsEnabled = false;
            Compare.Text = Loc.T($"기간은 0보다 크고 {limit.ToString("N0", Loc.Culture)}시간 이하여야 합니다.",
                $"The period must be above 0 and at most {limit.ToString("N0", Loc.Culture)} hours.");
            Shrink.Visibility = Visibility.Collapsed;
            return;
        }
        ShowCompare(DateTimeOffset.Now.AddHours(h));
    }
    private void HoursChanged(object sender, TextChangedEventArgs e) => DurationChanged(sender, e);

    private void ShowCompare(DateTimeOffset? next)
    {
        if (next is not { } at) { Compare.Text = Loc.T("0보다 큰 시간을 입력하세요.", "Enter a number of hours above 0."); Shrink.Visibility = Visibility.Collapsed; return; }
        Compare.Text = Loc.T($"기존 만료 {Ui.Clock(grant.Expires)}   →   {(revision == null ? "예상" : "검토한")} 만료 {Ui.Clock(at)}",
            $"Current expiry {Ui.Clock(grant.Expires)}   →   {(revision == null ? "expected" : "reviewed")} expiry {Ui.Clock(at)}");
        var lost = grant.Expires - at;
        Shrink.Visibility = lost > TimeSpan.FromMinutes(1) && grant.Code == "issued" ? Visibility.Visible : Visibility.Collapsed;
        Shrink.Text = Loc.T($"남은 시간이 {Ui.Hours(Math.Round(lost.TotalHours, 2))} 줄어듭니다.",
            $"The time left gets {Ui.Hours(Math.Round(lost.TotalHours, 2))} shorter.");
    }

    private async Task Review(double? hours)
    {
        busy = true;
        RenewFields.IsEnabled = Apply.IsEnabled = false;
        Say(Loc.T("검토하는 중…", "Reviewing…"));
        try {
            var request = new Dictionary<string, object> { ["key"] = connection.Key, ["agent"] = grant.Agent, ["action"] = action };
            if (hours is double h) request["hours"] = h;
            var result = await api.ManageGrant("preview", request);
            revision = result.GetProperty("revision").GetString();
            reviewedHours = hours;
            if (action == "end") {
                var running = result.GetProperty("running");
                reviewedTasks = result.GetProperty("tasks") is { ValueKind: JsonValueKind.Array } tasks ?
                    tasks.EnumerateArray().Select(x => x.GetString()!).ToArray() : null;
                Current.Text = currentText + (running.ValueKind == JsonValueKind.Number ?
                    Loc.T($"\n서버 확인: 실행 중 작업 {running.GetInt32()}건이 중단될 수 있습니다. 작업 기록은 약 1초 간격으로 갱신됩니다.",
                        $"\nServer check: {Ui.Count(running.GetInt32(), "running task", "running tasks")} may stop. Task records update about once a second.") :
                    Loc.T("\n서버 확인: 실행 중 작업 미확인(서버 꺼짐 또는 확인 불가).", "\nServer check: running tasks unknown (server off or not readable)."));
            } else {
                ShowCompare(DateTimeOffset.FromUnixTimeMilliseconds(result.GetProperty("expires").GetInt64()));
                Apply.Content = Loc.T("기간 재설정", "Reset period");
                Apply.IsDefault = false;
            }
            Confirmed.IsChecked = false;
            Confirmed.Visibility = Visibility.Visible;
            Say(Loc.T("아직 적용되지 않았습니다. 확인란을 선택하세요.", "Nothing has been applied yet. Select the check box."));
        } catch (Exception e) {
            revision = null;
            Say(e is OperatorError ? e.Message : Loc.T("권한 상태를 확인할 수 없습니다. 목록을 새로고침하세요.",
                "The grant state cannot be read. Refresh the list."), true);
        } finally {
            busy = false;
            RenewFields.IsEnabled = true;
            Apply.IsEnabled = action == "renew" ? revision == null || Confirmed.IsChecked == true : false;
        }
    }

    private void Consent(object sender, RoutedEventArgs e) => Apply.IsEnabled = !busy && revision != null && Confirmed.IsChecked == true;
    private void DismissClick(object sender, RoutedEventArgs e) => Close();

    private async void ApplyClick(object sender, RoutedEventArgs e)
    {
        if (busy || Applied) return;
        if (revision == null) {
            if (action == "end") return;
            if (SelectedHours() is not double h) { Say(Loc.T("기간을 정하세요.", "Choose a period."), true); return; }
            await Review(h);
            return;
        }
        if (Confirmed.IsChecked != true) { Say(Loc.T("확인란을 선택해야 적용됩니다.", "Select the check box to apply."), true); return; }
        busy = true;
        RenewFields.IsEnabled = Apply.IsEnabled = Dismiss.IsEnabled = false;
        Say(action == "end" ? Loc.T($"{grant.Agent} 권한을 회수하는 중…", $"Retiring {grant.Agent}…") :
            Loc.T($"{grant.Agent} 기간을 재설정하는 중…", $"Resetting the period of {grant.Agent}…"));
        try {
            var request = new Dictionary<string, object> {
                ["key"] = connection.Key, ["agent"] = grant.Agent, ["action"] = action, ["revision"] = revision };
            if (reviewedHours is double h) request["hours"] = h;
            if (action == "end") request["tasks"] = reviewedTasks!;
            var result = await api.ManageGrant("apply", request);
            Applied = true;
            Apply.Visibility = Confirmed.Visibility = Visibility.Collapsed;
            Dismiss.Content = Loc.Key("common.close");
            var expires = action == "end" ? "" : Ui.Clock(DateTimeOffset.FromUnixTimeMilliseconds(result.GetProperty("expires").GetInt64()));
            Say(action == "end" ? Loc.T($"✓ {grant.Agent} 권한을 회수했습니다. 이 ID는 다시 쓸 수 없습니다.",
                    $"✓ {grant.Agent} retired. This ID cannot be used again.") :
                Loc.T($"✓ 새 만료 {expires}. 작업은 계속 실행됩니다.", $"✓ New expiry {expires}. Tasks keep running."));
        } catch (Exception ex) {
            if (action == "renew") Invalidate();
            else { revision = null; reviewedTasks = null; Confirmed.IsChecked = false; }
            Say(ex is OperatorError ? ex.Message : Loc.T("결과를 확인할 수 없습니다. 목록을 새로고침하세요.",
                "The result cannot be confirmed. Refresh the list."), true);
            // A retirement refused because its running tasks or the server changed is reviewed again at once,
            // so an urgent retirement needs only a fresh consent. Nothing is applied by this.
            if (action == "end" && ex is OperatorError { Code: "stale" } stale) {
                busy = false;
                await Review(null);
                if (revision != null) Say(stale.Message + Loc.T(" 새 검토 결과를 확인하고 다시 확인란을 선택하세요.",
                    " Check the new review and select the check box again."), true);
            }
        } finally {
            busy = false;
            Dismiss.IsEnabled = true;
            if (action == "renew" && !Applied) RenewFields.IsEnabled = Apply.IsEnabled = true;
        }
    }
}
