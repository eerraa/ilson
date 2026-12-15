using Microsoft.Win32;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace IlsonManager;

internal record PendingRequest(string Key, string Client, string Host, DateTimeOffset CreatedAt, DateTimeOffset ExpiresAt)
{
    public string Created => Ui.Time(CreatedAt);
    public string Expires => Ui.Time(ExpiresAt);
    public static DateTimeOffset At(JsonElement value) => DateTimeOffset.FromUnixTimeMilliseconds(value.GetInt64());
    public static string Clock(JsonElement value) => Ui.Time(At(value));
    public static PendingRequest Parse(JsonElement row) => new(row.GetProperty("key").GetString()!,
        row.GetProperty("client").GetString()!, row.GetProperty("host").GetString()!,
        At(row.GetProperty("created")), At(row.GetProperty("expires")));
}

internal enum ConnectionMode { Address, Enroll, Scope }

public partial class ConnectionManager : Window
{
    private readonly Clients api;
    private readonly ConnectionMode mode;
    private readonly string? editKey;
    private string baseline = "";
    private AccessConnection? original;
    private bool busy, enrolling;
    internal string? ApprovedKey { get; private set; }
    private Dictionary<string, object>? reviewed;
    internal ConnectionManager(Clients api, ConnectionMode mode, string? editKey = null)
    {
        this.api = api;
        this.mode = mode;
        this.editKey = mode == ConnectionMode.Scope ? editKey ?? throw new ArgumentNullException(nameof(editKey)) : null;
        InitializeComponent();
        Ui.Fit(this);
        Title = mode switch {
            ConnectionMode.Address => Loc.T("공개 주소 설정", "Public address"),
            ConnectionMode.Scope => Loc.T("허용 범위 편집", "Edit scope"), _ => Loc.Key("conn.enroll.title")
        };
        if (mode == ConnectionMode.Scope) {
            ServerCard.Visibility = EnrollmentCard.Visibility = SignIn.Visibility = Visibility.Collapsed;
            CurrentScope.Visibility = ScopeHelp.Visibility = Visibility.Visible;
            Approve.Content = Loc.T("변경 검토", "Review changes");
        } else if (mode == ConnectionMode.Address) {
            EnrollmentCard.Visibility = Approval.Visibility = Visibility.Collapsed;
            Height = 420;
        }
        Setup.Visibility = Visibility.Collapsed;
        Folder.TextChanged += (_, _) => DraftChanged();
        Write.Click += (_, _) => DraftChanged();
        Commands.SelectionChanged += (_, _) => DraftChanged();
        Loaded += async (_, _) => await Run(() => Refresh());
        Closing += (_, e) => e.Cancel = busy;
        Closed += (_, _) => { Code.Clear(); reviewed = null; };
        PreviewKeyDown += (_, e) => { if (e.Key == Key.F5 && reviewed == null) ReloadClick(this, e); };
    }

    private async Task Run(Func<Task> action)
    {
        if (busy) return;
        busy = true;
        Reload.IsEnabled = Dismiss.IsEnabled = Back.IsEnabled = Apply.IsEnabled = Approve.IsEnabled = Pages.IsEnabled = false;
        Feedback.Text = Loc.T("확인 중…", "Checking…");
        Feedback.Foreground = Brushes.DarkSlateGray;
        try { await action(); }
        catch (Exception e) {
            Ui.Say(Feedback, e is OperatorError ? e.Message : Loc.T("결과를 확인할 수 없습니다. 새로고침 후 상태를 확인하세요.",
                "The result cannot be confirmed. Refresh and check the state."), true);
        } finally {
            busy = false;
            Reload.IsEnabled = Dismiss.IsEnabled = Back.IsEnabled = Apply.IsEnabled = Approve.IsEnabled = Pages.IsEnabled = true;
        }
    }

    private static string CheckSetup => Loc.T("공개 주소 설정과 서버 시작, 요청 차단 여부를 확인하세요.",
        "Check the public address setup, that the server is started, and whether requests are blocked.");

    private async Task Refresh(string? message = null)
    {
        Code.Clear();
        reviewed = null;
        Heading.Text = Title;
        Details.Text = Warning.Text = "";
        Setup.Visibility = Review.Visibility = Apply.Visibility = Approve.Visibility = Back.Visibility = Visibility.Collapsed;
        Reload.Visibility = Visibility.Visible;
        Pending.ItemsSource = null;
        if (editKey != null) {
            original = null;
            var details = await api.Connection("inspect", new { action = "details", key = editKey });
            var connection = AccessConnection.ParseDetails(details);
            if (connection.Key != editKey || !connection.Active)
                throw new OperatorError("활성 연결만 편집할 수 있습니다. 연결 목록을 새로고침하세요.",
                    "Only active connections can be edited. Refresh the connection list.");
            original = connection;
            baseline = details.GetProperty("baseline").GetString()!;
            Heading.Text = Title;
            ScopeTitle.Text = $"{connection.Label}   ·   {connection.Key}";
            CurrentScope.Text = Loc.T("현재 범위   ", "Current scope   ") + connection.Summary;
            Folder.Clear();
            Folders.Items.Clear();
            foreach (var path in details.GetProperty("folders").EnumerateArray()) Folders.Items.Add(path.GetString()!);
            Write.IsChecked = connection.AllowWrite;
            Commands.SelectedIndex = connection.AllowAll ? 2 : connection.CanPrepare ? 1 : 0;
            Approve.Visibility = Approval.Visibility = Setup.Visibility = Visibility.Visible;
            Feedback.Text = message ?? Loc.T("변경 검토에서 종료되는 권한과 작업을 확인하세요.", "Check the grants and tasks that would end in the review.");
            return;
        }
        var data = await api.Connection("inspect", new { action = "inspect" });
        var live = data.GetProperty("live").GetBoolean();
        var ready = data.GetProperty("ready").GetBoolean();
        var invalid = data.TryGetProperty("invalid", out _);
        var configured = !invalid && data.GetProperty("configured").GetBoolean();
        var pinned = !invalid && data.GetProperty("pinned").GetBoolean();
        var until = data.GetProperty("until");
        enrolling = until.ValueKind == JsonValueKind.Number;
        ServerState.Text = !live ? Loc.T("서버 꺼짐", "Server off") : data.GetProperty("paused").GetBoolean() ?
            Loc.T("요청 차단 중", "Requests blocked") : Loc.T("서버 실행 중", "Server running");
        var port = invalid ? 0 : data.GetProperty("port").GetInt32();
        AddressHint.Text = invalid ? Loc.T("설정 오류가 있습니다. 대기 요청 거절과 받기 중지만 가능합니다.",
                "The settings have an error. Only denying pending requests and stopping acceptance are possible.") :
            pinned && !configured ? Loc.T("이 일손 홈에서 처음 사용한 공개 주소를 복원하세요.", "Restore the public address this Ilson home first used.") :
            configured ? Loc.T($"클라이언트에 아래 주소를 등록하세요. 로컬 전달 대상은 http://127.0.0.1:{port} 입니다.",
                $"Add the address below to the client. The local forwarding target is http://127.0.0.1:{port}.") :
            Loc.T($"https://로 시작하는 공개 주소를 입력하세요. /mcp를 제외하고, http://127.0.0.1:{port} 로 전달을 구성하세요.",
                $"Enter a public address that starts with https://, without /mcp, and set up forwarding to http://127.0.0.1:{port}.");
        EditAddress.Visibility = mode == ConnectionMode.Address && !invalid && !live && !enrolling && !(pinned && configured) ?
            Visibility.Visible : Visibility.Collapsed;
        if (mode == ConnectionMode.Address && EditAddress.Visibility != Visibility.Visible)
            AddressHint.Text += live ? Loc.T("  주소는 서버를 종료한 뒤에만 바꿀 수 있습니다.", "  The address can be changed only after the server shuts down.") :
                enrolling ? Loc.T("  받기를 중지한 뒤 바꿀 수 있습니다.", "  It can be changed after you stop accepting connections.") :
                pinned && configured ? Loc.T("  이 일손 홈의 주소는 고정되어 있습니다.", "  This Ilson home's address is fixed.") : "";
        EndpointRow.Visibility = configured ? Visibility.Visible : Visibility.Collapsed;
        Endpoint.Text = data.TryGetProperty("endpoint", out var endpoint) ? endpoint.GetString()! : "";
        WindowStateLabel.Text = enrolling ? Loc.T($"신규 연결 받는 중   ·   {PendingRequest.Clock(until)}까지",
            $"Accepting new connections   ·   until {PendingRequest.Clock(until)}") : Loc.T("신규 연결 닫힘", "New connections closed");
        var pendingCount = data.GetProperty("items").GetArrayLength();
        Toggle.Content = !enrolling ? Loc.Key("conn.open") : pendingCount > 0 ?
            Loc.T($"받기 중지 · 대기 {pendingCount}건 거절…", $"Stop accepting · deny {Ui.Count(pendingCount, "pending request", "pending requests")}…") :
            Loc.T("받기 중지…", "Stop accepting…");
        Toggle.Style = (Style)FindResource(enrolling ? "Danger" : "Primary");
        Ui.Reason(Toggle, enrolling || ready, CheckSetup);
        EnrollHint.Text = !ready && !enrolling ? CheckSetup :
            enrolling ? Loc.T("클라이언트에서 로그인을 시작하고 이 창에서 F5를 누르세요. 이름은 클라이언트가 직접 지정합니다.",
                "Start signing in from the client, then press F5 in this window. The client chooses its own name.") :
            Loc.T("로그인할 준비가 되면 5분간 받으세요. 연결 한 건을 승인하면 즉시 닫힙니다.",
                "When you are ready to sign in, accept for 5 minutes. Accepting closes as soon as one connection is approved.");
        Requests.Visibility = enrolling ? Visibility.Visible : Visibility.Collapsed;
        if (mode == ConnectionMode.Address) EnrollmentCard.Visibility = Visibility.Collapsed;
        var items = data.GetProperty("items").EnumerateArray().Select(PendingRequest.Parse).ToArray();
        Pending.ItemsSource = items;
        Empty.Text = items.Length == 0 ? Loc.T("대기 중인 요청이 없습니다.", "No pending requests.") : "";
        Approve.Visibility = Approval.Visibility = mode == ConnectionMode.Enroll && enrolling && ready && items.Length > 0 ?
            Visibility.Visible : Visibility.Collapsed;
        Setup.Visibility = Visibility.Visible;
        Feedback.Text = message ?? (Approve.Visibility == Visibility.Visible ?
            Loc.T("승인은 입력한 코드로, 거절은 선택한 행으로 요청을 구분합니다.", "Approval finds the request by the code you enter; denial by the row you select.") :
            mode == ConnectionMode.Address ? Loc.T("주소는 서버가 꺼져 있을 때만 바꿀 수 있습니다.", "The address can be changed only while the server is off.") :
            Loc.T("검토 후 확인해야 변경이 적용됩니다.", "Changes apply only after you review and confirm them."));
    }

    private void PickRequest(object sender, SelectionChangedEventArgs e) =>
        Ui.Reason(Deny, Pending.SelectedItem is PendingRequest, Loc.Key("conn.deny.pick"));
    private void DraftChanged()
    {
        if (busy || !IsLoaded || reviewed != null) return;
        Feedback.Foreground = Brushes.DarkSlateGray;
        Feedback.Text = Loc.T($"폴더 {Folders.Items.Count}개   ·   검토 후 확인해야 적용됩니다.",
            $"{Ui.Count(Folders.Items.Count, "folder", "folders")}   ·   Applies only after you review and confirm.");
    }
    private void ChooseFolder(object sender, RoutedEventArgs e)
    {
        var dialog = new OpenFolderDialog { Title = Loc.T("연결에서 허용할 최상위 폴더 선택", "Choose top-level folders to allow on the connection"), Multiselect = true };
        if (dialog.ShowDialog(this) == true)
            foreach (var path in dialog.FolderNames) Include(path);
    }
    private void Include(string path)
    {
        if (!Folders.Items.Contains(path)) Folders.Items.Add(path);
        Folders.SelectedItem = path;
        Folders.ScrollIntoView(path);
        DraftChanged();
    }
    private void AddClick(object sender, RoutedEventArgs e)
    {
        if (Folder.Text.Trim() is not { Length: > 0 } path) return;
        Include(path);
        Folder.Clear();
    }
    private void FolderSelected(object sender, SelectionChangedEventArgs e) =>
        RemoveFolder.IsEnabled = Folders.SelectedItems.Count > 0;
    private void RemoveClick(object sender, RoutedEventArgs e)
    {
        foreach (var path in Folders.SelectedItems.Cast<string>().ToArray()) Folders.Items.Remove(path);
        DraftChanged();
    }
    private async void ReloadClick(object sender, RoutedEventArgs e) => await Run(() => Refresh());
    private void DismissClick(object sender, RoutedEventArgs e) => Close();
    private async void BackClick(object sender, RoutedEventArgs e)
    {
        if (busy) return;
        if (editKey == null || reviewed == null) { await Run(() => Refresh()); return; }
        reviewed = null;
        Heading.Text = Title;
        Review.Visibility = Apply.Visibility = Back.Visibility = Visibility.Collapsed;
        Reload.Visibility = Setup.Visibility = Approve.Visibility = Visibility.Visible;
        Feedback.Text = Loc.T("수정한 범위를 다시 검토하세요.", "Review the edited scope again.");
    }

    private async void Preview(object sender, RoutedEventArgs e)
    {
        if (busy || reviewed != null || sender is not Button { IsEnabled:true, IsVisible:true }) return;
        var action = editKey != null ? "scope" : sender == SaveAddress ? "address" : sender == Toggle ? enrolling ? "close" : "open" :
            sender == Deny ? "deny" : "approve";
        await Run(async () => {
            var request = new Dictionary<string, object> { ["action"] = action };
            if (action == "address") request["address"] = Address.Text.Trim();
            if (action == "deny") request["key"] = ((PendingRequest)Pending.SelectedItem).Key;
            if (action == "approve") {
                request["code"] = Code.Password.Trim();
                Code.Clear();
                request["label"] = Label.Text.Trim();
            }
            if (action == "scope") {
                request["key"] = editKey!;
                request["baseline"] = baseline;
            }
            if (action is "approve" or "scope") {
                // A typed but not yet added path is what the owner means: add it rather than fail.
                if (Folder.Text.Trim() is { Length: > 0 } typed) { Include(typed); Folder.Clear(); }
                if (action == "approve" && Folders.Items.Count == 0)
                    throw new OperatorError("최상위 폴더를 하나 이상 추가하세요.", "Add at least one top-level folder.");
                request["folders"] = Folders.Items.Cast<string>().ToArray();
                request["write"] = Write.IsChecked == true;
                request["commands"] = Commands.SelectedIndex switch { 1 => "named", 2 => "all", _ => "none" };
            }
            var plan = await api.Connection("preview", request);
            request["revision"] = plan.GetProperty("revision").GetString()!;
            ShowReview(action, plan);
            reviewed = request;
        });
    }

    private void ShowReview(string action, JsonElement plan)
    {
        Heading.Text = Title + Loc.T(" · 검토", " · review");
        Setup.Visibility = Reload.Visibility = Approve.Visibility = Visibility.Collapsed;
        Review.Visibility = Apply.Visibility = Back.Visibility = Visibility.Visible;
        ReviewScroll.ScrollToTop();
        Confirm.IsChecked = ConfirmAll.IsChecked = ConfirmEnd.IsChecked = false;
        ConfirmAll.Visibility = ConfirmEnd.Visibility = Visibility.Collapsed;
        Confirm.Content = Loc.T("위 내용을 확인했으며 변경에 동의합니다.", "I have checked the above and agree to the change.");
        Feedback.Text = Loc.T("검토만 했습니다. 아직 적용되지 않았습니다.", "Reviewed only. Nothing has been applied yet.");
        Apply.Style = (Style)FindResource("Primary");
        Apply.IsDefault = false;
        switch (action) {
            case "scope":
                ShowScopeReview(plan);
                break;
            case "address":
                Summary.Text = Loc.T("공개 HTTPS 주소 저장", "Save the public HTTPS address");
                Details.Text = Loc.T($"공개 주소   {plan.GetProperty("address")}\nMCP 주소   {plan.GetProperty("address")}/mcp\n로컬 전달 대상   http://127.0.0.1:{plan.GetProperty("port")}",
                    $"Public address   {plan.GetProperty("address")}\nMCP address   {plan.GetProperty("address")}/mcp\nLocal forwarding target   http://127.0.0.1:{plan.GetProperty("port")}");
                Warning.Text = Loc.T("첫 서버 시작 후 이 일손 홈의 주소가 고정됩니다. HTTPS 전달과 서버 시작은 별도입니다.",
                    "After the first server start, this Ilson home's address is fixed. HTTPS forwarding and starting the server are separate steps.");
                Apply.Content = Loc.T("주소 저장", "Save address");
                break;
            case "open":
                Summary.Text = Loc.T("신규 연결을 5분간 받기", "Accept new connections for 5 minutes");
                Details.Text = Loc.T($"MCP 주소   {Endpoint.Text}\n클라이언트에 위 주소를 등록하고 로그인을 시작하세요.",
                    $"MCP address   {Endpoint.Text}\nAdd this address to the client and start signing in.");
                Warning.Text = Loc.T("받는 동안에는 외부 클라이언트가 연결을 요청할 수 있습니다. 이 창을 닫아도 받기 시간은 유지됩니다. 직접 시작한 요청만 승인하세요.",
                    "While accepting, outside clients can request a connection. Closing this window does not end the acceptance time. Approve only requests you started yourself.");
                Apply.Content = Loc.T("5분간 받기", "Accept for 5 minutes");
                break;
            case "close":
                Summary.Text = Loc.T("신규 연결 받기 중지", "Stop accepting new connections");
                Details.Text = Loc.T($"거절될 대기 요청   {plan.GetProperty("count")}건", $"Pending requests to deny   {plan.GetProperty("count")}");
                Warning.Text = Loc.T("모든 대기 요청을 거절합니다. 이미 승인한 연결과 작업자 권한은 유지됩니다.",
                    "Denies every pending request. Approved connections and agent grants are kept.");
                var count = plan.GetProperty("count").GetInt32();
                Apply.Content = count > 0 ? Loc.T($"받기 중지 · 대기 {count}건 거절", $"Stop accepting · deny {Ui.Count(count, "pending request", "pending requests")}") :
                    Loc.T("받기 중지", "Stop accepting");
                Apply.Style = (Style)FindResource("DangerFilled");
                break;
            default:
                var target = PendingRequest.Parse(plan.GetProperty("target"));
                Details.Text = Loc.T($"클라이언트가 밝힌 이름   {target.Client}\n리디렉션 대상   https://{target.Host}\n요청 시각   {target.Created}   ·   {target.Expires}까지 유효",
                    $"Name given by the client   {target.Client}\nRedirect target   https://{target.Host}\nRequested   {target.Created}   ·   valid until {target.Expires}");
                if (action == "deny") {
                    Summary.Text = Loc.T("선택한 로그인 요청 거절", "Deny the selected sign-in request");
                    Warning.Text = Loc.T("이 요청만 거절합니다. 받기 시간과 다른 요청은 유지됩니다.", "Denies only this request. The acceptance time and other requests stay.");
                    Apply.Content = Loc.T("요청 거절", "Deny request");
                    Apply.Style = (Style)FindResource("DangerFilled");
                    break;
                }
                Summary.Text = Loc.T("입력한 로그인 코드와 일치하는 요청", "The request that matches the sign-in code");
                var commands = plan.GetProperty("commands").GetString();
                Details.Text += Loc.T($"\n\n연결 이름   {plan.GetProperty("label")}\n{Limits(plan)}\n최상위 폴더 (하위 폴더 포함)\n{Paths(plan, "folders")}",
                    $"\n\nConnection name   {plan.GetProperty("label")}\n{Limits(plan)}\nTop-level folders (with subfolders)\n{Paths(plan, "folders")}");
                Warning.Text = Loc.T($"승인하면 받기가 중지되고 다른 대기 요청 {plan.GetProperty("others")}건이 거절됩니다. 작업자 권한은 별도로 부여합니다.",
                        $"Approving stops acceptance and denies the other pending requests ({plan.GetProperty("others")}). Agent access is granted separately.") +
                    (commands == "none" ? "" : Loc.T(" 실행 도구는 파일 읽기 전용이어도 외부에 쓰거나 통신할 수 있습니다.",
                        " Tools can write elsewhere or reach the network even with read-only file access."));
                ConfirmAll.Visibility = commands == "all" ? Visibility.Visible : Visibility.Collapsed;
                Confirm.Content = Loc.T("직접 시작한 로그인 요청이며 리디렉션 대상과 허용 범위를 확인했습니다.",
                    "I started this sign-in myself and have checked the redirect target and the scope.");
                Apply.Content = Loc.T("연결 승인", "Approve connection");
                break;
        }
    }

    private static string Limits(JsonElement plan) =>
        Loc.T("파일 쓰기 ", "File writing ") + Ui.Allowed(plan.GetProperty("write").GetBoolean()) +
        $"   ·   {Ui.Commands(plan.GetProperty("commands").GetString()!)}";
    private static string Paths(JsonElement plan, string field)
    {
        var paths = plan.GetProperty(field).EnumerateArray().Select(p => p.GetString()).ToArray();
        return paths.Length == 0 ? Loc.T("없음", "none") : string.Join("\n", paths);
    }
    private void ShowScopeReview(JsonElement plan)
    {
        var row = original!;
        Summary.Text = $"{row.Label}   ·   {row.Key}   ·   " + Loc.T("허용 범위 변경", "scope change");
        var affected = plan.GetProperty("affected").EnumerateArray().Select(AccessConnection.Grant).ToArray();
        var tasks = plan.GetProperty("tasks").EnumerateArray().Select(t => {
            var tool = t.GetProperty("tool").GetString() == "pc_exec" ? Loc.T("명령", "command") : Loc.T("스크립트", "script");
            return $"{t.GetProperty("agent")}   ·   {tool}   ·   {t.GetProperty("ref")}";
        }).ToArray();
        var empty = plan.GetProperty("folders").GetArrayLength() == 0;
        var all = plan.GetProperty("commands").GetString() == "all";
        var added = plan.GetProperty("added").EnumerateArray().Select(p => p.GetString()).ToHashSet();
        // Per-folder users come from the details loaded with this window; the server re-checks every grant.
        string Users(string? path) {
            var users = row.Grants.Count(g => g.Code is "issued" or "expired" && g.Folder != null && path != null && Ui.Within(path, g.Folder));
            return users == 0 ? "" : Loc.T($"   ·   이 폴더를 쓰는 작업자 {users}명", $"   ·   agents using this folder: {users}") +
                (row.Grants.Any(g => g.Masked && g.Code != "ended") ? Loc.T(" (가려진 작업자 제외)", " (masked agents not counted)") : "");
        }
        var paths = plan.GetProperty("folders").EnumerateArray().Select(p =>
            (added.Contains(p.GetString()) ? Loc.T("추가", "Add") : Loc.T("유지", "Keep")) + "   " + p.GetString() + (added.Contains(p.GetString()) ? "" : Users(p.GetString())))
            .Concat(plan.GetProperty("removed").EnumerateArray().Select(p => Loc.T("제외   ", "Remove   ") + p.GetString() + Users(p.GetString())));
        var folders = plan.GetProperty("folders").GetArrayLength();
        Details.Text = Loc.T($"현재   {row.Summary}\n변경   폴더 {folders}개   ·   {Limits(plan)}\n\n",
                $"Now   {row.Summary}\nNew   {Ui.Count(folders, "folder", "folders")}   ·   {Limits(plan)}\n\n") +
            string.Join("\n", paths);
        var available = plan.GetProperty("available").GetBoolean();
        if (affected.Length > 0) {
            Details.Text += Loc.T($"\n\n영구 종료할 권한   {affected.Length}건\n", $"\n\nGrants to end for good   {affected.Length:N0}\n") +
                string.Join("\n", affected.Select(g => $"{g.Agent}   ·   {g.Status}   ·   " +
                    Loc.T($"파일 {g.Files}   ·   명령 {g.Commands}", $"files {g.Files}   ·   commands {g.Commands}")));
            Details.Text += available ?
                Loc.T($"\n중단 대상 작업   {tasks.Length}건", $"\nTasks to stop   {tasks.Length:N0}") + (tasks.Length == 0 ? "" : "\n" + string.Join("\n", tasks)) :
                Loc.T("\n실행 중인 작업 상태 미확인", "\nRunning task state unknown");
            ConfirmEnd.Content = Loc.T($"작업자 권한 {affected.Length}건의 영구 종료와 그 작업자의 실행 중 작업 중단에 동의합니다.",
                $"I agree to end {Ui.Count(affected.Length, "agent grant", "agent grants")} for good and to stop those agents' running tasks.");
            ConfirmEnd.Visibility = Visibility.Visible;
        }
        Feedback.Text = Loc.T($"종료할 권한 {affected.Length}건   ·   ", $"Grants to end: {affected.Length:N0}   ·   ") + (affected.Length == 0 ?
            Loc.T("아직 적용되지 않았습니다.", "Nothing has been applied yet.") :
            available ? Loc.T($"중단 대상 작업 {tasks.Length}건", $"tasks to stop: {tasks.Length:N0}") : Loc.T("실행 상태 미확인", "run state unknown"));
        Warning.Text = (empty ? Loc.T("허용 폴더가 없어 작업자 권한을 부여할 수 없습니다. ", "With no allowed folders, agent access cannot be granted. ") : "") +
            (affected.Length == 0 ? Loc.T("종료할 권한이 없습니다. ", "No grants will end. ") :
                Loc.T("종료된 ID는 다시 쓰거나 기간을 재설정할 수 없습니다. 작업 표시가 늦을 수 있고 이미 발생한 변경은 되돌릴 수 없습니다. ",
                    "Ended IDs cannot be used again or reset. Tasks may show up late, and changes already made cannot be undone. ")) +
            Loc.T("등록 프로그램과 카탈로그는 유지되며 기존 작업자 권한은 확대되지 않습니다.",
                "Registered programs and catalogs are kept, and existing agent grants are not widened.") +
            (plan.GetProperty("commands").GetString() == "none" ? "" : Loc.T(" 실행 도구는 폴더 밖에 쓰거나 외부와 통신할 수 있습니다.",
                " Tools can write outside the folders or reach the network."));
        ConfirmAll.Visibility = all ? Visibility.Visible : Visibility.Collapsed;
        Apply.Content = affected.Length == 0 ? Loc.T("범위 변경", "Change scope") :
            Loc.T($"범위 변경 · 권한 {affected.Length}건 종료", $"Change scope · end {Ui.Count(affected.Length, "grant", "grants")}");
        if (affected.Length > 0) Apply.Style = (Style)FindResource("DangerFilled");
    }

    private async void ApplyClick(object sender, RoutedEventArgs e)
    {
        if (reviewed == null || busy) return;
        if (Confirm.IsChecked != true || (ConfirmAll.Visibility == Visibility.Visible && ConfirmAll.IsChecked != true) ||
            (ConfirmEnd.Visibility == Visibility.Visible && ConfirmEnd.IsChecked != true)) {
            ReviewScroll.ScrollToEnd();
            Ui.Say(Feedback, Loc.T("검토 항목에 동의해야 적용할 수 있습니다.", "Agree to the review items to apply."), true);
            return;
        }
        var request = reviewed;
        reviewed = null;
        await Run(async () => {
            var result = await api.Connection("apply", request);
            if (!result.GetProperty("applied").GetBoolean()) throw new OperatorError("변경 결과를 확인하세요.", "Check the result of the change.");
            if (result.TryGetProperty("connection", out var connection)) ApprovedKey = connection.GetString();
            Address.Clear();
            Label.Clear();
            Folder.Clear();
            Folders.Items.Clear();
            Write.IsChecked = false;
            Commands.SelectedIndex = 0;
            await Refresh(request["action"] switch {
                "address" => Loc.T("✓ 주소를 저장했습니다. 서버 화면에서 시작하세요.", "✓ The address was saved. Start the server on the Server screen."),
                "scope" => Loc.T("✓ 허용 범위를 변경했습니다. 작업 결과는 활동 화면에서 확인하세요.", "✓ The scope was changed. See task results on the Activity screen."),
                "approve" => Loc.T("✓ 승인했습니다. 클라이언트 로그인 완료 후 연결 목록을 새로고침하세요.", "✓ Approved. Refresh the connection list after the client finishes signing in."),
                "open" => Loc.T("✓ 5분간 받습니다. 클라이언트에서 로그인을 시작한 뒤 새로고침하세요.", "✓ Accepting for 5 minutes. Start signing in from the client, then refresh."),
                "deny" => Loc.T("✓ 요청 한 건을 거절했습니다.", "✓ One request was denied."),
                _ => Loc.T("✓ 신규 연결 받기를 중지했습니다.", "✓ Stopped accepting new connections.")
            });
        });
        if (Review.IsVisible) Apply.IsEnabled = false;
    }
}
