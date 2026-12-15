using System.Windows;
using System.Windows.Controls;

namespace IlsonManager;

internal record AuditReport(AuditRow[] Rows, AuditRow[] Tasks, bool Available, int Skipped);
internal record AuditRow(DateTimeOffset Time, string Connection, string Agent, string Source, string Event,
    string Result, long? Ms, string? Target, string? Ref, string? Key, bool Requested)
{
    public string LocalTime => Ui.Stamp(Time);
    public string Delay => Ms.HasValue ? Ui.Ms(Ms.Value) : "—";
    public string Tool => string.IsNullOrEmpty(Target) ? Event : Target;
    // Filters compare these codes; Kind and Category are their display texts.
    public string SourceCode => Source is "inner" or "task" ? Source : "direct";
    public string Kind => SourceCode switch {
        "inner" => Loc.T("내부 호출", "Inner call"), "task" => Loc.T("작업 결과", "Task result"), _ => Loc.T("직접 호출", "Direct call")
    };
    public string CategoryCode => Result switch {
        "ok" => "ok", "denied" or "withheld" => "denied", "cancelled" => "cancelled",
        "unknown" or "unknown_outcome" or "worker_lost" => "unknown", _ => "failed"
    };
    public string Category => CategoryCode switch {
        "ok" => Loc.T("성공", "Succeeded"), "denied" => Loc.T("권한 거부", "Access denied"), "cancelled" => Loc.T("취소", "Cancelled"),
        "unknown" => Loc.T("미확인", "Unknown"), _ => Loc.T("실패", "Failed")
    };
    public string Summary => Result switch {
        "running" => Loc.T("실행 중", "Running"), "requested" => Loc.T("중단 요청 중", "Stop requested"),
        "withheld" => Loc.T("거부 · 변경 가능", "Denied · can be changed"),
        "ok" when Event == "pc_exec" && Source != "task" => Loc.T("호출 성공", "Call succeeded"),
        "timed_out" or "deadline" => Loc.T("시간 초과", "Timed out"), "failed_to_start" => Loc.T("시작 실패", "Failed to start"),
        "busy" => Loc.T("사용 중", "Busy"), "not_found" => Loc.T("찾을 수 없음", "Not found"),
        "script_error" => Loc.T("스크립트 오류", "Script error"),
        "invalid" => Loc.T("입력 오류", "Invalid input"), "refused_path" => Loc.T("경로 거부", "Path refused"), _ => Category
    };
    public string Detail => $"{Connection}  ·  {Agent}  ·  {Tool}\n{Summary} ({Result})" +
        (Requested ? Loc.T("\n관리 앱에서 중단을 요청했습니다.", "\nA stop was requested from the manager.") : "");
}

public partial class MainWindow
{
    private AuditRow[] history = [];
    private AuditReport? lastAudit;
    private bool updatingFilters;
    private int missingRows;
    private async void ShowAudit(object sender, RoutedEventArgs e) => await Navigate(Section.Audit);

    private static string AllConnections => Loc.T("전체 연결", "All connections");
    private static string AllAgents => Loc.T("전체 작업자", "All agents");
    private static string AllTools => Loc.T("전체 도구", "All tools");

    private async Task ReadAudit()
    {
        DisplayAudit(await api.InspectActivity());
        Note(() => Loc.T("활성 창에서 5초마다 갱신됩니다. pc_exec 호출이 성공해도 명령은 실패할 수 있습니다. 작업 결과를 확인하세요.",
            "Refreshes every 5 seconds while the window is active. A pc_exec call can succeed while its command fails. Check the task result."));
    }

    private static void Choices(ComboBox box, string all, IEnumerable<string> values)
    {
        // Index 0 is always "all"; real values are compared by text and never by a translated label.
        var selected = box.SelectedIndex > 0 ? box.SelectedItem as string : null;
        var choices = values.Distinct().Order().Prepend(all).ToArray();
        if (box.Items.Cast<string>().SequenceEqual(choices)) return;
        box.ItemsSource = choices;
        box.SelectedIndex = selected == null ? 0 : Math.Max(0, Array.IndexOf(choices, selected, 1));
    }

    private void DisplayAudit(AuditReport report)
    {
        lastAudit = report;
        var key = (RunningTasks.SelectedItem as AuditRow)?.Key;
        var running = report.Tasks.Where(x => x.Key != null).ToArray();
        if (RunningTasks.ItemsSource is not AuditRow[] old || !old.SequenceEqual(running)) {
            RunningTasks.ItemsSource = running;
            RunningTasks.SelectedItem = running.FirstOrDefault(x => x.Key == key);
        }
        TaskActions();
        RunningCount.Text = report.Available ? Ui.Items(running.Length) : Loc.T("실행 상태 미확인", "Run state unknown");
        NoTasks.Text = !report.Available ? Loc.T("서버 실행 상태와 활동 관리 지원 여부를 확인하세요.",
                "Check whether the server is running and supports activity management.") :
            running.Length == 0 ? Loc.T("실행 중인 명령이나 스크립트가 없습니다.", "No commands or scripts are running.") : "";
        missingRows = report.Skipped;
        history = report.Rows.Concat(report.Tasks.Where(x => x.Key == null)).OrderByDescending(x => x.Time).ToArray();
        updatingFilters = true;
        try {
            Choices(ByConnection, AllConnections, history.Select(x => x.Connection));
            Choices(ByAgent, AllAgents, history.Select(x => x.Agent));
            Choices(ByTool, AllTools, history.Select(x => x.Tool));
            // "View activity" from a grant narrows the lists once to that connection and agent.
            if (auditFilter is var (connection, agent)) {
                auditFilter = null;
                Choices(ByConnection, AllConnections, history.Select(x => x.Connection).Append(connection));
                Choices(ByAgent, AllAgents, history.Select(x => x.Agent).Append(agent));
                ByConnection.SelectedItem = connection;
                ByAgent.SelectedItem = agent;
            }
        } finally { updatingFilters = false; }
        ShowHistory();
    }

    private void FilterAudit(object sender, SelectionChangedEventArgs e)
    {
        if (ready && !updatingFilters) ShowHistory();
    }
    private void ShowHistory(bool redraw = false)
    {
        static bool Match(ComboBox box, string value) => box.SelectedIndex <= 0 ||
            (box.SelectedItem is ComboBoxItem item ? item.Tag : box.SelectedItem) as string == value;
        var shown = history.Where(x => Match(ByConnection, x.Connection) && Match(ByAgent, x.Agent) &&
            Match(ByTool, x.Tool) && Match(BySource, x.SourceCode) && Match(ByResult, x.CategoryCode)).ToArray();
        if (redraw || AuditHistory.ItemsSource is not AuditRow[] previous || !previous.SequenceEqual(shown))
            AuditHistory.ItemsSource = shown;
        AuditCount.Text = Loc.T($"{shown.Length}건 / 최근 {history.Length}건", $"{shown.Length:N0} of the latest {history.Length:N0}") +
            (missingRows > 0 ? Loc.T($"   ·   읽기 누락 {missingRows}건", $"   ·   {missingRows:N0} unreadable") : "");
        NoHistory.Text = shown.Length == 0 ? Loc.T("표시할 기록이 없습니다.", "No records to show.") : "";
    }

    private void PickTask(object sender, SelectionChangedEventArgs e) => TaskActions();
    private void TaskActions() => Ui.Reason(StopTask, RunningTasks.SelectedItem is AuditRow { Result: "running", Key: not null },
        RunningTasks.SelectedItem is AuditRow { Result: "requested" } ?
            Loc.T("이미 중단을 요청했습니다. 작업 결과에서 최종 상태를 확인하세요.", "A stop was already requested. Check the final state in the task results.") :
            Loc.T("실행 중인 작업을 표에서 하나 선택하세요.", "Select one running task in the table."));

    private async void StopSelected(object sender, RoutedEventArgs e)
    {
        if (busy || modal || current != Section.Audit ||
            RunningTasks.SelectedItem is not AuditRow { Result: "running", Key: not null } row) return;
        var warning = row.Event == "pc_code" ? Loc.T("이미 시작된 하위 명령은 별도로 중단해야 합니다.\n",
            "Commands the script already started must be stopped separately.\n") : "";
        if (!Confirm(Loc.T("작업 중단", "Stop task"), Loc.T($"대상: {row.Connection}  ·  {row.Agent}  ·  {row.Tool}  ·  {row.Ref}\n" +
            $"{row.LocalTime}에 시작한 이 작업 하나만 중단합니다. 권한과 다른 작업은 그대로입니다.\n\n{warning}이미 발생한 변경은 되돌릴 수 없습니다.",
            $"Target: {row.Connection}  ·  {row.Agent}  ·  {row.Tool}  ·  {row.Ref}\n" +
            $"Stops only this task, started {row.LocalTime}. Grants and other tasks stay as they are.\n\n{warning}Changes already made cannot be undone."),
            Loc.T("작업 중단", "Stop task"))) return;
        await Run(async () => {
            var accepted = await api.StopTask(row.Key);
            await ReadAudit();
            Note(() => accepted ? Loc.T($"✓ 작업 {row.Ref} 중단 요청을 접수했습니다. 작업 결과에서 최종 상태를 확인하세요.",
                    $"✓ The stop request for task {row.Ref} was accepted. Check the final state in the task results.") :
                Loc.T("이미 종료됐거나 중단 요청을 받았거나 서버가 바뀌었습니다. 최신 상태를 확인하세요.",
                    "The task already ended, a stop was already requested, or the server changed. Check the latest state."), !accepted);
        });
    }
}
