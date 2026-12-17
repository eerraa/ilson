using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using System.Diagnostics;

namespace IlsonManager;

internal sealed record FolderRow(string Root, string Agent, string Scope, string Rights, string Left, AccessGrant? Grant, string? Target);

public partial class MainWindow : Window
{
    private Clients api = null!;
    private Router? server;
    private Entry[] entries = [];
    private enum Section { Server, Access, Audit }
    private Section current;
    private bool busy, ready, modal;
    private readonly Func<string, string, bool>? confirmForTest;
    private int skipped;
    private string? approvedConnection;
    private (string Connection, string Agent)? auditFilter; // connection key as shown in activity
    private AccessConnection? detailed;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(20) };
    internal event Action? RefreshStartup;
    // What is on screen, kept so a language change can show it again without another query.
    private (Func<string> Text, bool Error)? note;
    private DateTime? stamp;
    private bool serverFailed, logsFailed, accessFailed, auditFailed, relocalizing, syncingLanguage;
    private Router? firstStatus;
    // The harness value being saved. Shown, disabled, until the saved state is read back.
    private bool? harnessPending;

    public MainWindow() : this(null) { }

    internal MainWindow(Clients? testClient, Func<string, string, bool>? confirmation = null)
    {
        confirmForTest = confirmation;
        InitializeComponent();
        Ui.Fit(this);
        SyncLanguagePicker();
        Loc.Changed += Relocalize;
        Loaded += async (_, _) => {
            if (ready) return;
            try { api = testClient ?? new Clients(Settings.Load()); }
            catch {
                Note(() => Loc.T("ilson.manager.local.json을 확인한 뒤 트레이 메뉴의 ‘관리 앱 종료’로 앱을 닫고 다시 여세요.",
                    "Check ilson.manager.local.json, then close the app with “Exit the manager” in the tray menu and open it again."), true);
                Refresh.IsEnabled = ServerTab.IsEnabled = AccessTab.IsEnabled = AuditTab.IsEnabled = false;
                return;
            }
            ready = true;
            await Navigate(Section.Server);
            // Said after the first read so the loading message does not hide it.
            if (LanguageSettings.Current.Damaged)
                Note(() => Loc.T("표시 언어 설정 파일을 읽지 못해 시스템 기본값을 씁니다.",
                    "The display language file could not be read, so the system default is used."), true);
            if (IsVisible) timer.Start();
        };
        IsVisibleChanged += (_, _) => {
            if (IsVisible && ready) timer.Start();
            else timer.Stop();
        };
        timer.Tick += async (_, _) => {
            if (!IsActive || modal || WindowState == WindowState.Minimized) return;
            if (current == Section.Server) await Run(ReadServer);
            if (current == Section.Audit && !new[] { ByConnection, ByAgent, ByTool, BySource, ByResult }.Any(x => x.IsDropDownOpen))
                await Run(ReadAudit);
        };
        Closed += (_, _) => { timer.Stop(); Loc.Changed -= Relocalize; };
        PreviewKeyDown += async (_, e) => {
            var ctrl = Keyboard.Modifiers.HasFlag(ModifierKeys.Control);
            Section? target = e.Key switch {
                Key.F5 => current,
                Key.D1 or Key.NumPad1 when ctrl => Section.Server,
                Key.D2 or Key.NumPad2 when ctrl => Section.Access,
                Key.D3 or Key.NumPad3 when ctrl => Section.Audit,
                Key.Tab when ctrl => (Section)(((int)current + (Keyboard.Modifiers.HasFlag(ModifierKeys.Shift) ? 2 : 1)) % 3),
                _ => null
            };
            if (target is not { } section) return;
            e.Handled = true;
            if (e.Key == Key.F5) Reload(this, e);
            else await Navigate(section);
        };
    }

    // The status bar keeps how to say its message, so it can say it again in another language.
    private void Note(Func<string> text, bool error = false)
    {
        note = (text, error);
        Ui.Say(Notice, text(), error);
    }
    private void ShowStamp() => Stamp.Text = stamp is { } at ? at.ToString("HH:mm:ss") + Loc.T("  갱신", "  updated") :
        Loc.T("갱신 실패", "Update failed");

    private void SyncLanguagePicker()
    {
        syncingLanguage = true;
        try {
            var code = Loc.Choice switch { LanguageChoice.English => "en", LanguageChoice.Korean => "ko", _ => "system" };
            LanguagePicker.SelectedItem = LanguagePicker.Items.OfType<ComboBoxItem>().First(i => (string)i.Tag == code);
        } finally { syncingLanguage = false; }
    }

    // The choice is saved for this Windows user before it is shown. A failed save still applies until the app closes.
    private void LanguageSelected(object sender, SelectionChangedEventArgs e)
    {
        if (syncingLanguage || LanguagePicker.SelectedItem is not ComboBoxItem { Tag: string code }) return;
        var choice = code switch { "en" => LanguageChoice.English, "ko" => LanguageChoice.Korean, _ => LanguageChoice.System };
        if (choice == Loc.Choice) return;
        OperatorError? failure = null;
        try { LanguageSettings.Current.Save(choice); }
        catch (OperatorError ex) { failure = ex; }
        Loc.Apply(choice);
        if (failure != null) Note(() => failure.Message, true);
        else Note(() => choice == LanguageChoice.System ?
            Loc.T("Windows 표시 언어를 따릅니다. 이 Windows 사용자에게 저장했습니다.", "Following the Windows display language. Saved for this Windows user.") :
            Loc.T("표시 언어를 바꿨습니다. 이 Windows 사용자에게 저장했습니다.", "Display language changed. Saved for this Windows user."));
    }

    // Show everything again in the current language from what was last read. No query, no server change.
    private void Relocalize()
    {
        SyncLanguagePicker();
        if (note is { } n) Ui.Say(Notice, n.Text(), n.Error);
        if (!ready) return;
        relocalizing = true;
        try {
            if (stamp != null || Stamp.Text.Length > 0) ShowStamp();
            ShowServer();
            DisplayLogs();
            Connections.Items.Refresh();
            ShowConnectionList();
            // The first-connection guide is drawn from the last status read, like every other section.
            if (FirstConnection.Visibility == Visibility.Visible) ShowFirstConnection();
            DisplayAccess();
            Catalogs.Items.Refresh();
            if (lastAudit != null) {
                DisplayAudit(lastAudit);
                RunningTasks.Items.Refresh();
                ShowHistory(redraw: true);
            }
            if (auditFailed) NoTasks.Text = Loc.T("작업 조회 실패 · F5로 다시 확인하세요.", "Could not read tasks · Press F5 to check again.");
        } finally { relocalizing = false; }
    }

    private async Task Run(Func<Task> operation)
    {
        if (busy || !ready || modal) return;
        busy = true;
        Refresh.IsEnabled = ServerTab.IsEnabled = AccessTab.IsEnabled = AccessPage.IsEnabled = AuditTab.IsEnabled = AuditPage.IsEnabled =
            Power.IsEnabled = false;
        ShowHarness();
        Note(() => Loc.T("불러오는 중…", "Loading…"));
        stamp = null;
        Stamp.Text = "";
        try {
            await operation();
            stamp = DateTime.Now;
            ShowStamp();
        }
        catch (Exception e) {
            Note(() => e is OperatorError ? e.Message : Loc.T("결과를 확인할 수 없습니다. 설치 경로와 버전을 확인한 뒤 새로고침하세요.",
                "The result cannot be confirmed. Check the installation path and version, then refresh."), true);
            stamp = null;
            ShowStamp();
            if (current == Section.Access) {
                Connections.ItemsSource = null;
                detailed = null;
                accessFailed = true;
                firstStatus = null;
                FirstConnection.Visibility = Visibility.Collapsed;
                ShowConnectionList();
                DisplayAccess();
            } else if (current == Section.Audit) {
                DisplayAudit(new([], [], false, 0));
                auditFailed = true;
                NoTasks.Text = Loc.T("작업 조회 실패 · F5로 다시 확인하세요.", "Could not read tasks · Press F5 to check again.");
            } else if (current == Section.Server) {
                server = null;
                serverFailed = true;
                entries = [];
                skipped = 0;
                ShowServer();
                DisplayLogs();
            }
        }
        finally {
            busy = false;
            Refresh.IsEnabled = ServerTab.IsEnabled = AccessTab.IsEnabled = AccessPage.IsEnabled = AuditTab.IsEnabled = AuditPage.IsEnabled = true;
            Power.IsEnabled = server != null;
            ShowHarness();
            if (current == Section.Access) DisplayAccess();
        }
    }

    private async Task Navigate(Section section)
    {
        await Run(async () => {
            current = section;
            timer.Interval = TimeSpan.FromSeconds(section == Section.Audit ? 5 : 20);
            foreach (var (tab, page, target) in new (RadioButton, FrameworkElement, Section)[] {
                (ServerTab, ServerPage, Section.Server), (AccessTab, AccessPage, Section.Access), (AuditTab, AuditPage, Section.Audit)
            }) {
                page.Visibility = section == target ? Visibility.Visible : Visibility.Collapsed;
                tab.IsChecked = section == target;
            }
            if (section == Section.Access) await ReadAccess();
            else if (section == Section.Audit) await ReadAudit();
            else await ReadServer();
        });
        // Keep the visible selection in step with the page even if a call was refused.
        ServerTab.IsChecked = current == Section.Server;
        AccessTab.IsChecked = current == Section.Access;
        AuditTab.IsChecked = current == Section.Audit;
    }

    private async void ShowServer(object sender, RoutedEventArgs e) => await Navigate(Section.Server);
    private async void ShowAccess(object sender, RoutedEventArgs e) => await Navigate(Section.Access);
    private async void Reload(object sender, RoutedEventArgs e)
    {
        if (current == Section.Server) RefreshStartup?.Invoke();
        await Navigate(current);
    }
    internal void OpenStartupSettings(object? sender, EventArgs e)
    {
        try { Process.Start(new ProcessStartInfo("ms-settings:startupapps") { UseShellExecute = true })?.Dispose(); }
        catch { Note(() => Loc.T("Windows 설정에서 앱 → 시작 프로그램을 여세요.", "Open Apps → Startup in Windows Settings."), true); }
    }
    internal async void RefreshAfterRestore() => await Navigate(current);

    private AccessConnection? Selected
    {
        get {
            var row = Connections.SelectedItem as AccessConnection;
            return row != null && detailed?.Key == row.Key ? detailed : row;
        }
    }

    private async Task ReadAccess()
    {
        var key = approvedConnection ?? (Connections.SelectedItem as AccessConnection)?.Key;
        var rows = await api.Inventory();
        approvedConnection = null;
        detailed = null;
        accessFailed = false;
        firstStatus = null;
        FirstConnection.Visibility = Visibility.Collapsed;
        Connections.ItemsSource = rows;
        ShowConnectionList();
        Connections.SelectedItem = rows.FirstOrDefault(x => x.Key == key) ??
            rows.FirstOrDefault(x => x.Active) ?? rows.FirstOrDefault();
        NewConnection.Style = (Style)FindResource(rows.Any(x => x.Active) ? typeof(Button) : "Primary");
        if (rows.Length == 0) {
            DisplayAccess();
            firstStatus = await api.Status();
            ShowFirstConnection();
            Note(() => Loc.T("승인 코드는 이 PC에서만 입력하세요. ‘새 연결 받기…’에서 언제든 받기를 중지할 수 있습니다.",
                "Enter approval codes on this PC only. You can stop accepting at any time in “Accept a connection…”."));
            return;
        }
        await LoadDetails();
    }

    private void ShowConnectionList()
    {
        var rows = Connections.ItemsSource as AccessConnection[];
        ConnectionCount.Text = rows == null ? "" : Loc.T($"{rows.Length}개", rows.Length.ToString("N0", Loc.Culture));
        EmptyConnections.Text = accessFailed ? Loc.T("연결 조회 실패 · F5로 다시 확인하세요.", "Could not list connections · Press F5 to check again.") :
            rows?.Length == 0 ? Loc.T("연결이 없습니다.", "No connections.") : "";
    }

    private void ShowFirstConnection()
    {
        if (firstStatus is not { } status) return;
        var canEnroll = status.Live && !status.Paused;
        ConnectionStep.Text = !status.Live ? status.CanStart ? Loc.T("서버를 먼저 시작하세요.", "Start the server first.") : status.Guidance :
            status.Paused ? Loc.T("서버 화면에서 ‘요청 다시 받기’를 누르세요.", "Press “Accept requests again” on the Server screen.") :
            status.Enrolling ? Loc.T("신규 연결을 받고 있습니다. 클라이언트에서 로그인을 진행하세요.", "New connections are being accepted. Sign in from the client.") :
            Loc.T("서버가 실행 중입니다.", "The server is running.");
        GoToServer.Visibility = canEnroll ? Visibility.Collapsed : Visibility.Visible;
        EnrollmentGuide.Visibility = canEnroll && !status.Enrolling ? Visibility.Visible : Visibility.Collapsed;
        AccessHint.Visibility = Visibility.Collapsed;
        FirstConnection.Visibility = Visibility.Visible;
    }

    // Owner-only details of the selected connection. A failure keeps the inventory list visible.
    private async Task LoadDetails()
    {
        if (Connections.SelectedItem is not AccessConnection row) { DisplayAccess(); return; }
        try {
            var info = await api.Connection("inspect", new { action = "details", key = row.Key });
            var full = AccessConnection.ParseDetails(info);
            if (full.Key != row.Key) throw new InvalidOperationException();
            detailed = full;
            var inactive = row.StateCode == "inactive";
            Note(() => inactive ? Loc.T("클라이언트에서 로그인을 완료한 뒤 F5를 누르세요. 활성 연결에만 권한을 부여할 수 있습니다.",
                    "Finish signing in from the client, then press F5. Access can be granted only on active connections.") :
                Loc.T("작업자를 고르면 아래에 상세와 동작이 나옵니다. 연결만으로는 아무것도 할 수 없습니다.",
                    "Pick an agent to see its details and actions below. A connection alone can do nothing."));
        } catch (Exception e) {
            detailed = null;
            Note(() => (e is OperatorError ? e.Message + " " : "") + Loc.T("연결 정보(폴더·실행 중 작업)를 확인하지 못했습니다. 목록 정보만 표시합니다.",
                "Could not read the connection details (folders and running tasks). Showing the list only."), true);
        }
        DisplayAccess();
    }

    private async void PickConnection(object sender, SelectionChangedEventArgs e)
    {
        if (relocalizing || busy || !ready || modal) { DisplayAccess(); return; }
        detailed = null;
        DisplayAccess();
        await Run(LoadDetails);
    }
    private void FilterTools(object sender, SelectionChangedEventArgs e) { if (ready) DisplayAccess(); }
    private void ViewChanged(object sender, RoutedEventArgs e) { if (ready) DisplayAccess(); }
    private void PickGrant(object sender, SelectionChangedEventArgs e) { GrantScroll.ScrollToTop(); GrantActions(); }
    private void PickFolderRow(object sender, SelectionChangedEventArgs e) { GrantScroll.ScrollToTop(); GrantActions(); }
    private void PickTool(object sender, SelectionChangedEventArgs e) => ToolActions();

    private static string PickConnectionFirst => Loc.T("연결을 선택하세요.", "Select a connection.");

    private void DisplayAccess()
    {
        var row = Selected;
        AccessDetails.Visibility = row == null ? Visibility.Collapsed : Visibility.Visible;
        AccessHint.Visibility = row == null && FirstConnection.Visibility != Visibility.Visible ? Visibility.Visible : Visibility.Collapsed;
        Identity.Text = row == null ? "" : $"{row.Label}   ·   {row.State}   ·   {row.Key}";
        Ceiling.Text = row == null ? "" : Loc.T("허용 범위(상한)   ·   ", "Scope (upper limit)   ·   ") + row.Summary;
        Actual.Text = row == null ? "" : Loc.T("실제 부여   ·   ", "Actually granted   ·   ") + row.Actual;
        Ui.Reason(ViewConnection, row != null && !busy, busy ? Ui.Busy : PickConnectionFirst);
        Ui.Reason(EditScope, row?.Active == true && !busy, row == null ? PickConnectionFirst : busy ? Ui.Busy :
            row.Revoked ? Ui.Revoked : Ui.Inactive);
        Ui.Reason(RevokeConnection, row != null && !row.Revoked && !busy,
            row?.Revoked == true ? Loc.T("이미 철회된 연결입니다.", "This connection is already revoked.") : Ui.Busy);
        Ui.Reason(NewConnection, !busy, Ui.Busy);
        var masked = row?.Grants.Any(g => g.Masked && g.Code != "ended") == true ? Loc.T(" (가려진 작업자 제외)", " (masked agents not counted)") : "";
        ScopeFolders.Text = row == null ? "" : !row.Detailed ? Loc.T("폴더 경로를 확인하지 못했습니다. F5로 다시 시도하세요.",
                "The folder paths could not be read. Press F5 to try again.") :
            row.Folders.Length == 0 ? Loc.T("허용 폴더 없음 · 작업자 권한을 부여할 수 없습니다.", "No allowed folders · Agent access cannot be granted.") :
            string.Join("\n", row.Folders.Select(f => {
                var users = row.Grants.Count(g => g.Code is "issued" or "expired" && g.Folder != null && Ui.Within(f, g.Folder));
                return Loc.T($"{f}   (하위 폴더 포함)   ·   이 폴더를 쓰는 작업자 {users}명",
                    $"{f}   (with subfolders)   ·   agents using this folder: {users}") + masked;
            })) + Loc.T("\n파일 쓰기 ", "\nFile writing ") + Ui.Allowed(row.AllowWrite) + $"   ·   {Ui.Commands(row.CommandsCode)}";

        var all = row?.Grants ?? [];
        var hidden = all.Count(g => g.Code == "ended");
        var shown = all.Select((g, i) => (g, i)).Where(x => ShowEnded.IsChecked == true || x.g.Code != "ended")
            .OrderBy(x => x.g.Order).ThenBy(x => x.i).Select(x => x.g).ToArray();
        var selectedAgent = (Grants.SelectedItem as AccessGrant)?.Agent;
        Grants.ItemsSource = shown;
        Grants.SelectedItem = shown.FirstOrDefault(g => g.Agent == selectedAgent && g.Agent != "—");
        ShowEnded.Content = ShowEnded.IsChecked == true || hidden == 0 ? Loc.Key("main.showended") :
            Loc.T($"종료된 ID 표시 ({hidden}개 숨김)", $"Show ended IDs ({hidden} hidden)");
        var byFolder = FolderView.IsChecked == true;
        ShowEnded.Visibility = byFolder ? Visibility.Collapsed : Visibility.Visible;
        GrantCount.Text = row == null ? "" : byFolder ? Loc.T($"허용 폴더 {row.Folders.Length}개", Ui.Count(row.Folders.Length, "allowed folder", "allowed folders")) :
            Ui.Items(shown.Length);
        FolderGrid.ItemsSource = row == null ? null : FolderRows(row);
        Grants.Visibility = byFolder ? Visibility.Collapsed : Visibility.Visible;
        FolderGrid.Visibility = byFolder ? Visibility.Visible : Visibility.Collapsed;
        EmptyGrants.Text = row == null || byFolder ? "" : all.Length == 0 ?
            Loc.T("아직 작업자 권한이 없습니다. 연결만으로는 아무것도 할 수 없습니다. ‘권한 부여…’로 시작하세요.",
                "No agent grants yet. A connection alone can do nothing. Start with “New grant…”.") :
            shown.Length == 0 ? Loc.T("사용 중인 권한이 없습니다. 종료된 ID를 보려면 위 확인란을 선택하세요.",
                "No grants in use. Select the check box above to see ended IDs.") : "";
        GrantActions();

        var tools = ToolFilter.SelectedIndex == 1 ? row?.Named : row?.Catalogs;
        Catalogs.ItemsSource = tools;
        EmptyCatalogs.Text = tools?.Length == 0 ? Loc.T("등록된 항목이 없습니다.", "Nothing is registered.") : "";
        ToolActions();
    }

    private static FolderRow[] FolderRows(AccessConnection row)
    {
        if (!row.Detailed) return [new(Loc.T("폴더 정보를 확인하지 못했습니다", "Folder details could not be read"), "—", "", "", "", null, null)];
        var live = row.Grants.Where(g => g.Code != "ended").ToArray();
        var rows = new List<FolderRow>();
        foreach (var root in row.Folders) {
            var users = live.Where(g => g.Folder != null && Ui.Within(root, g.Folder)).ToArray();
            if (users.Length == 0) rows.Add(new(root, live.Any(g => g.Masked) ? Loc.T("확인 가능한 권한 없음", "No visible grants") :
                Loc.T("권한 없음", "No grants"), "", "", "", null, root));
            foreach (var g in users) {
                var same = string.Equals(System.IO.Path.TrimEndingDirectorySeparator(g.Folder!), System.IO.Path.TrimEndingDirectorySeparator(root),
                    StringComparison.OrdinalIgnoreCase);
                rows.Add(new(root, g.Agent, same ? Loc.T("이 폴더 전체", "This whole folder") :
                        Loc.T("하위: ", "Subfolder: ") + System.IO.Path.GetRelativePath(root, g.Folder!),
                    g.Rights + (g.Code == "issued" ? "" : " · " + g.Status), g.Left, g, root));
            }
        }
        foreach (var g in live.Where(g => !row.Folders.Any(root => g.Folder != null && Ui.Within(root, g.Folder))))
            rows.Add(new(g.Masked ? Loc.T("폴더 미확인", "Folder unknown") : Loc.T("허용 범위 밖", "Outside scope"),
                g.Agent, g.Folder ?? "—", g.Rights + " · " + g.Status, g.Left, g, null));
        return rows.ToArray();
    }

    private AccessGrant? PickedGrant => FolderView.IsChecked == true ? (FolderGrid.SelectedItem as FolderRow)?.Grant : Grants.SelectedItem as AccessGrant;

    private void GrantActions()
    {
        var row = Selected;
        var g = PickedGrant;
        var folderRow = FolderView.IsChecked == true ? FolderGrid.SelectedItem as FolderRow : null;
        string? connectionWhy = row == null ? PickConnectionFirst : busy ? Ui.Busy : row.Revoked ? Ui.Revoked :
            !row.Active ? Ui.Inactive : null;
        AddGrant.Content = Loc.Key(folderRow is { Grant: null, Target: not null } ? "main.grant.add.folder" : "main.grant.add");
        Ui.Reason(AddGrant, connectionWhy == null && row!.HasFolders, connectionWhy ?? Ui.NoFolders);
        string? why = connectionWhy ?? (g == null ? Loc.T("작업자를 선택하세요.", "Select an agent.") : g.Masked ? Ui.Masked : g.Code == "ended" ? Ui.Ended : null);
        Ui.Reason(ChangeGrant, why == null, why);
        Ui.Reason(EndGrant, why == null, why);
        Ui.Reason(RenewGrant, why == null && g!.Code != "blocked", why ?? Loc.T("차단된 권한은 기간을 재설정할 수 없습니다. 권한 변경이나 회수를 쓰세요.",
            "A blocked grant's period cannot be reset. Use Change grant or Retire."));
        Ui.Reason(ViewActivity, g is { Masked: false } && !busy, g == null ? Loc.T("작업자를 선택하세요.", "Select an agent.") : busy ? Ui.Busy : Ui.Masked);
        GrantBlocked.Visibility = why != null && g != null ? Visibility.Visible : Visibility.Collapsed;
        GrantBlocked.Text = why ?? "";
        if (g == null) {
            GrantTitle.Text = folderRow is { Target: not null } ? $"{folderRow.Root} · {folderRow.Agent}" : Loc.Key("main.grant.pick");
            GrantInfo.Text = folderRow is { Target: not null } ? Loc.T("‘이 폴더 권한 부여…’로 이 폴더를 미리 채워 부여할 수 있습니다.",
                "“New grant for this folder…” starts a grant with this folder filled in.") : "";
            return;
        }
        GrantTitle.Text = $"{g.Agent}   ·   {g.StatusText}";
        GrantInfo.Text = Loc.T("폴더   ", "Folder   ") + g.FolderText + (g.Folder != null ? Loc.T("   (하위 폴더 포함)", "   (with subfolders)") : "") +
            Loc.T("\n파일   ", "\nFiles   ") + $"{g.Files}   ·   {g.Commands}" +
            (g.CatalogNames.Length > 0 ? Loc.T("\n카탈로그   ", "\nCatalogs   ") + g.CatalogNames : "") +
            (g.ProgramNames.Length > 0 ? Loc.T("\n지정 프로그램   ", "\nNamed programs   ") + g.ProgramNames : "") +
            Loc.T("\n만료   ", "\nExpires   ") + g.LocalExpiry + (g.Code == "issued" ? Loc.T($"   ({g.Left} 남음)", $"   ({g.Left} left)") :
                g.Code == "expired" ? Loc.T("   (기간 재설정 가능 여부는 검토에서 확인)", "   (the review shows whether the period can be reset)") : "") +
            Loc.T("\n실행 중 작업   ", "\nRunning tasks   ") + g.RunningText;
    }

    private ToolRegistration? PickedTool => ToolFilter.SelectedIndex == 0 ? Catalogs.SelectedItem as ToolRegistration : null;

    private void ToolActions()
    {
        var row = Selected;
        string? why = row == null ? PickConnectionFirst : busy ? Ui.Busy : row.Revoked ? Ui.Revoked : !row.Active ? Ui.Inactive :
            !row.CanPrepare ? Loc.T("명령 범위가 지정 프로그램 또는 전체 명령인 연결에서만 씁니다. 허용 범위 탭에서 바꿀 수 있습니다.",
                "Only for connections whose command limit is named programs or all commands. It can be changed on the Scope tab.") : null;
        Ui.Reason(NewCatalog, why == null, why);
        Ui.Reason(NewSkill, why == null, why);
        Ui.Reason(RegisterCatalog, why == null, why);
        var tool = PickedTool;
        string? pick = why ?? (tool == null ? Loc.T("등록 카탈로그 목록에서 하나를 선택하세요.", "Select one in the list of registered catalogs.") :
            tool.Label == "—" ? Loc.T("가려진 이름은 CLI에서 관리하세요.", "Manage masked names in the CLI.") : null);
        Ui.Reason(PrepareRevision, pick == null, pick);
        Ui.Reason(ReplaceCatalog, pick == null, pick);
        Ui.Reason(RemoveCatalog, pick == null, pick);
        Ui.Reason(GrantCatalog, pick == null && row!.HasFolders, pick ?? Ui.NoFolders);
    }

    private async Task Dialog(Window dialog, bool reload = true)
    {
        if (busy || modal || !ready) return;
        modal = true;
        dialog.Owner = this;
        try { dialog.ShowDialog(); }
        finally { modal = false; }
        if (reload) await Navigate(current);
    }

    private async void OpenAddress(object sender, RoutedEventArgs e) => await Dialog(new ConnectionManager(api, ConnectionMode.Address));

    private async void OpenEnrollment(object sender, RoutedEventArgs e)
    {
        if (busy || modal || !ready) return;
        var dialog = new ConnectionManager(api, ConnectionMode.Enroll);
        await Dialog(dialog, false);
        approvedConnection = dialog.ApprovedKey;
        await Navigate(approvedConnection == null ? current : Section.Access);
    }

    private async void OpenScope(object sender, RoutedEventArgs e)
    {
        if (Selected is { Active: true } row) await Dialog(new ConnectionManager(api, ConnectionMode.Scope, row.Key));
    }

    private async void OpenDetails(object sender, RoutedEventArgs e)
    {
        if (Selected is { } row) await Dialog(new ConnectionDetails(api, row.Key));
    }

    private async void OpenRevoke(object sender, RoutedEventArgs e)
    {
        if (Selected is { Revoked: false } row) await Dialog(new ConnectionDetails(api, row.Key, revoke: true));
    }

    private async void OpenGrant(object sender, RoutedEventArgs e)
    {
        if (busy || modal || sender is not Button { IsEnabled: true } || Selected is not { Active: true } row) return;
        Window dialog;
        if (sender == AddGrant) dialog = new GrantManager(api, row, folder: (FolderGrid.SelectedItem as FolderRow) is { Grant: null } f && FolderView.IsChecked == true ? f.Target : null);
        else if (sender == GrantCatalog && PickedTool is { } tool) dialog = new GrantManager(api, row, catalog: tool.Label);
        else if (PickedGrant is { } grant && row.Grants.Contains(grant))
            dialog = sender == ChangeGrant ? new GrantManager(api, row, grant) :
                new GrantAction(api, row, grant, sender == RenewGrant ? "renew" : "end");
        else return;
        await Dialog(dialog);
    }

    private async void OpenManagement(object sender, RoutedEventArgs e)
    {
        if (busy || modal || Selected is not { CanPrepare: true } row) return;
        var label = PickedTool?.Label;
        var mode = sender == RegisterCatalog ? "add" : sender == ReplaceCatalog ? "replace" : "remove";
        if (mode != "add" && label is null or "—") return;
        var manager = new CatalogManager(api, row, mode, mode == "add" ? null : label);
        await Dialog(manager);
        if (manager.GrantLabel is { } granted && Selected is { Active: true, HasFolders: true } updated)
            await Dialog(new GrantManager(api, updated, catalog: granted));
    }

    private async void OpenWizard(object sender, RoutedEventArgs e)
    {
        if (busy || modal || Selected is not { CanPrepare: true } row) return;
        if (sender == PrepareRevision) {
            // The inventory does not say whether a catalog holds MCP tools or skills: let the owner pick.
            if (PickedTool?.Label is not { } name || name == "—") return;
            var menu = new ContextMenu { PlacementTarget = PrepareRevision, Placement = PlacementMode.Bottom };
            foreach (var (text, skill) in new[] { (Loc.T("MCP 카탈로그 수정본…", "MCP catalog revision…"), false),
                (Loc.T("스킬 카탈로그 수정본…", "Skill catalog revision…"), true) }) {
                var item = new MenuItem { Header = text };
                item.Click += async (_, _) => await Wizard(new CatalogWizard(api, row, skills: skill, revisionOf: name));
                menu.Items.Add(item);
            }
            menu.IsOpen = true;
            return;
        }
        await Wizard(new CatalogWizard(api, row, skills: sender == NewSkill));
    }

    private async Task Wizard(CatalogWizard wizard)
    {
        await Dialog(wizard, false);
        if (!wizard.ManagementOpened) return;
        await Navigate(current);
        if (wizard.GrantLabel is { } granted && Selected is { Active: true, HasFolders: true } updated)
            await Dialog(new GrantManager(api, updated, catalog: granted));
    }

    private async void ShowAgentActivity(object sender, RoutedEventArgs e)
    {
        if (Selected is not { } row || PickedGrant is not { Masked: false } grant) return;
        auditFilter = (row.Key, grant.Agent);
        await Navigate(Section.Audit);
    }

    private async Task ReadServer()
    {
        var status = await api.Status();
        server = status;
        serverFailed = false;
        ShowServer();
        Note(() => !status.Live && status.Paused ? Loc.T("요청 차단이 유지됩니다. 서버를 켠 뒤 ‘요청 다시 받기’를 눌러야 새 호출을 받습니다.",
                "Requests stay blocked. After starting the server, press “Accept requests again” to take new calls.") :
            Loc.T("활성 창에서 20초마다 갱신됩니다. 창을 닫으면 트레이에 남고 서버는 계속 실행됩니다. 앱을 끝내려면 트레이 메뉴의 ‘관리 앱 종료’를 쓰세요.",
                "Refreshes every 20 seconds while the window is active. Closing the window leaves the app in the tray and the server running. To quit, use “Exit the manager” in the tray menu."));
        try {
            var (items, missing) = await api.Logs();
            logsFailed = false;
            if (Activity.ItemsSource == null || skipped != missing || !entries.SequenceEqual(items) || entries.Length == 0) {
                entries = items;
                skipped = missing;
                DisplayLogs();
            }
        }
        catch {
            entries = [];
            skipped = 0;
            logsFailed = true;
            DisplayLogs();
        }
    }

    // Show the last status read; a failed read is shown as unknown.
    private void ShowServer()
    {
        ShowHarness();
        if (server is not { } status) {
            SetupHint.Visibility = Visibility.Collapsed;
            if (!serverFailed) return;
            State.Text = Loc.T("상태 미확인", "Status unknown");
            Light.Fill = Brushes.SlateGray;
            Workers.Text = Started.Text = Enroll.Text = "—";
            return;
        }
        State.Text = !status.Live ? Loc.T("서버 꺼짐", "Server off") : status.Paused ? Loc.T("요청 차단 중", "Requests blocked") :
            Loc.T("서버 실행 중", "Server running");
        Light.Fill = !status.Live ? Brushes.SlateGray : status.Paused ? Brushes.DarkOrange : (Brush)FindResource("Accent");
        Workers.Text = Loc.T($"{status.Workers}개", status.Workers.ToString("N0", Loc.Culture));
        Started.Text = status.Started;
        Enroll.Text = status.Enrolling ? Loc.T("받는 중", "Accepting") : Loc.T("닫힘", "Closed");
        Switch.Content = status.Live ? Loc.T("서버 종료…", "Shut down server…") : Loc.Key("main.start");
        Switch.Style = (Style)FindResource(status.Live ? "Danger" : "Primary");
        Ui.Reason(Switch, status.Live || status.CanStart, Loc.T("공개 주소 설정을 먼저 마치세요. 위 안내를 확인하세요.",
            "Finish the public address setup first. See the guidance above."));
        SetupHint.Visibility = !status.Live && !status.CanStart ? Visibility.Visible : Visibility.Collapsed;
        SetupExample.Visibility = status.Setup == "missing" ? Visibility.Visible : Visibility.Collapsed;
        SetupReason.Text = status.Guidance;
        Pause.Content = status.Paused ? Loc.T("요청 다시 받기", "Accept requests again") : Loc.Key("main.pause");
        Pause.Style = (Style)FindResource(status.Paused ? typeof(Button) : "Danger");
        Ui.Reason(Pause, status.Live, status.Paused ? Loc.T("서버를 시작한 뒤 요청을 다시 받을 수 있습니다.", "Requests can be accepted again after the server starts.") :
            Loc.T("서버가 꺼져 있습니다.", "The server is off."));
    }

    private void FilterLogs(object sender, SelectionChangedEventArgs e) { if (ready) DisplayLogs(); }
    private void DisplayLogs()
    {
        var shown = entries.Where(x => LogFilter.SelectedIndex switch {
            1 => x.Engine, 2 => x.Name.StartsWith("pc_") || x.Name == "Other call",
            3 => x.Code != "ok" && x.Name != "Worker ended", _ => true
        }).ToArray();
        Activity.ItemsSource = shown;
        LogCount.Text = Loc.T($"{shown.Length}건 / 최근 {entries.Length}건", $"{shown.Length:N0} of the latest {entries.Length:N0}") +
            (skipped > 0 ? Loc.T($"   ·   읽기 누락 {skipped}건", $"   ·   {skipped:N0} unreadable") : "");
        EmptyLog.Text = serverFailed ? Loc.T("상태 갱신 실패 · F5로 다시 확인하세요.", "Could not update the status · Press F5 to check again.") :
            logsFailed ? Loc.T("기록을 읽지 못했습니다. 일손의 activity.ts 경로를 확인하세요.", "Could not read the records. Check the path of Ilson's activity.ts.") :
            shown.Length == 0 ? Loc.T("표시할 기록이 없습니다.", "No records to show.") : "";
    }

    private bool Confirm(string title, string body, string verb)
    {
        if (confirmForTest != null) return confirmForTest(title, body);
        modal = true;
        try { return Ui.Confirm(this, title, body, verb); }
        finally { modal = false; }
    }
    private async void SwitchClick(object sender, RoutedEventArgs e)
    {
        if (server is not { } s || (!s.Live && !s.CanStart)) return;
        if (s.Live && !Confirm(Loc.T("서버 종료", "Shut down server"),
            Loc.T($"대상: 이 PC의 일손 서버 · 작업 프로세스 {s.Workers}개\n모든 연결의 실행 중 작업이 중단되고 서버를 다시 시작할 때까지 호출을 받지 않습니다. " +
                "작업자 권한과 연결은 그대로입니다. 관리 앱은 계속 실행됩니다.",
                $"Target: the Ilson server on this PC · {Ui.Count(s.Workers, "worker process", "worker processes")}\nRunning tasks on every connection stop, and no calls are taken until the server starts again. " +
                "Agent grants and connections stay as they are. The manager keeps running."),
            Loc.T("서버 종료", "Shut down server"))) return;
        await Operate(s.Live ? "shutdown" : "up");
    }

    private async void PauseClick(object sender, RoutedEventArgs e)
    {
        if (server is not { Live: true } s) return;
        if (!s.Paused && !Confirm(Loc.T("요청 차단", "Block requests"),
            Loc.T($"대상: 모든 연결 · 작업 프로세스 {s.Workers}개\n모든 연결의 실행 중 작업이 중단되고 새 호출이 거부됩니다. " +
                "서버는 계속 실행되며 서버를 다시 시작해도 차단은 유지됩니다. 권한은 그대로입니다.",
                $"Target: every connection · {Ui.Count(s.Workers, "worker process", "worker processes")}\nRunning tasks on every connection stop and new calls are refused. " +
                "The server keeps running, and the block stays even if the server restarts. Grants stay as they are."),
            Loc.T("요청 차단", "Block requests"))) return;
        await Operate(s.Paused ? "resume" : "stop");
    }

    private async Task Operate(string action) => await Run(async () => {
        Note(() => action switch { "up" => Loc.T("서버를 시작하는 중…", "Starting the server…"),
            "shutdown" => Loc.T("서버를 종료하는 중…", "Shutting down the server…"),
            "stop" => Loc.T("요청을 차단하는 중…", "Blocking requests…"),
            _ => Loc.T("요청을 다시 받도록 바꾸는 중…", "Accepting requests again…") });
        await api.Control(action);
        await ReadServer();
        if (server is not { } s || !(action switch {
            "up" => s.Live, "shutdown" => !s.Live, "stop" => s.Paused, _ => !s.Paused
        })) throw new OperatorError("요청한 서버 상태가 확인되지 않았습니다. 새로고침하세요.",
            "The requested server state was not confirmed. Refresh.");
        var at = DateTime.Now;
        Note(() => "✓ " + at.ToString("HH:mm") + " " + action switch {
            "up" => Loc.T("서버 시작", "Server started"), "shutdown" => Loc.T("서버 종료", "Server shut down"),
            "stop" => Loc.T("요청 차단", "Requests blocked"), _ => Loc.T("요청 다시 받기", "Accepting requests again") });
    });

    // The harness setting from the last status read, or the value being saved until it is read back.
    // Unknown (not read yet, read failed, or an older CLI that does not report it) is never shown as on or off.
    // Whether a live server serves it is separate: false only warns and the saved setting stays editable.
    private void ShowHarness()
    {
        var saved = server?.Harness;
        var unconfirmed = server is { Live: true, HarnessServed: false };
        HarnessWarning.Visibility = unconfirmed ? Visibility.Visible : Visibility.Collapsed;
        HarnessSwitch.IsChecked = harnessPending ?? saved;
        HarnessSwitch.Content = Loc.Key("main.harness.switch") + (harnessPending != null ? Loc.T(" · 저장 중…", " · saving…") :
            server == null ? (serverFailed ? Loc.T(" · 확인 실패", " · check failed") : "") :
            saved == null ? Loc.T(" · 설치된 일손은 지원 안 함", " · not supported by the installed Ilson") : "");
        var why = server == null ? (serverFailed ? Loc.T("서버 상태를 확인하지 못했습니다. F5로 다시 확인하세요.",
                "Could not read the server status. Press F5 to check again.") : null) :
            saved == null ? Loc.T("설치된 일손 CLI가 이 설정을 알려 주지 않습니다. 이 설정을 지원하는 일손 서버와 관리 앱을 함께 설치하세요.",
                "The installed Ilson CLI does not report this setting. Install an Ilson server and manager that both support it.") : Ui.Busy;
        var enabled = harnessPending == null && saved != null && !busy;
        Ui.Reason(HarnessSwitch, enabled, why);
        // Screen readers hear what the prompt does with the check box, plus the reason while it is unavailable.
        System.Windows.Automation.AutomationProperties.SetHelpText(HarnessSwitch, (enabled || string.IsNullOrEmpty(why) ? "" : why + " ") +
            (unconfirmed ? Loc.Key("main.harness.unconfirmed").TrimStart('⚠', ' ') + " " : "") + Loc.Key("main.harness.about"));
    }

    // Saved only on a click, then read back with the server status. A failure shows the error and the saved state again.
    // Other reads are skipped while it saves (busy), so an older status cannot replace the result.
    private async void HarnessClick(object sender, RoutedEventArgs e)
    {
        var wanted = HarnessSwitch.IsChecked == true;
        if (busy || modal || !ready || server is not { Harness: { } saved } || saved == wanted) { ShowHarness(); return; }
        harnessPending = wanted;
        try {
            await Run(async () => {
                Note(() => wanted ? Loc.T("자체 검증 프롬프트를 켜는 중…", "Turning on the self-verification prompt…") :
                    Loc.T("자체 검증 프롬프트를 끄는 중…", "Turning off the self-verification prompt…"));
                OperatorError? failure = null;
                try {
                    if (await api.Harness(wanted) != wanted) failure = Clients.HarnessUnconfirmed();
                } catch (OperatorError ex) { failure = ex; }
                catch (Exception) { failure = Clients.HarnessUnconfirmed(); }
                try { await ReadServer(); }
                finally { harnessPending = null; }
                if (failure == null && server?.Harness != wanted) failure = Clients.HarnessUnconfirmed();
                if (failure is { } error) {
                    Note(() => error.Message + " " + Loc.T("저장된 설정을 다시 표시합니다.", "The saved setting is shown again."), true);
                    return;
                }
                // Saved, not applied. Only a live server that confirmed support is said to pick it up; otherwise the note hedges.
                var at = DateTime.Now;
                var live = server?.Live == true;
                var served = server?.HarnessServed;
                Note(() => "✓ " + at.ToString("HH:mm") + " " +
                    (wanted ? Loc.T("자체 검증 프롬프트를 켜짐으로 저장했습니다. ", "Self-verification prompt saved as on. ") :
                        Loc.T("자체 검증 프롬프트를 꺼짐으로 저장했습니다. ", "Self-verification prompt saved as off. ")) +
                    (!live ? Loc.T("서버를 시작하면 다음 tools/list부터 반영됩니다. ", "It applies from the next tools/list after the server starts. ") :
                        served == true ? Loc.T("실행 중인 서버는 다음 tools/list부터 반영합니다. ", "The running server applies it from the next tools/list. ") :
                        served == false ? Loc.T("실행 중인 서버가 지원을 확인하지 않았습니다. 일손을 업데이트한 뒤 서버를 다시 시작해야 반영될 수 있습니다. ",
                            "The running server has not confirmed support. It may apply only after you update Ilson and restart the server. ") :
                        Loc.T("이 설정을 지원하는 서버는 다음 tools/list부터 반영하며, 업데이트 전에 시작한 서버는 다시 시작해야 반영됩니다. ",
                            "A server that supports it applies it from the next tools/list; a server started before an update needs a restart. ")) +
                    Loc.T("클라이언트에서 도구를 새로고침하거나 다시 연결해야 할 수 있습니다.", "Clients may need to refresh their tools or reconnect."));
            });
        } finally {
            harnessPending = null;
            ShowHarness();
        }
    }
}
