using System.IO;
using System.Diagnostics;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using IlsonManager;

partial class Checks
{
    internal static void Assert(bool condition, string label)
    {
        if (!condition) throw new Exception(label);
        Console.WriteLine("PASS " + label);
    }
    internal static async Task Wait(Func<bool> condition)
    {
        var end = DateTime.UtcNow.AddSeconds(40);
        while (!condition()) {
            if (DateTime.UtcNow > end) throw new TimeoutException();
            await Task.Delay(60);
        }
        await Task.Delay(120);
    }
    internal static void Click(ButtonBase button) => button.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
    // Confirmation dialogs record their prompt and answer without opening a modal window.
    internal static readonly List<string> prompts = [];
    internal static bool confirmAnswer = true;
    internal static void Render(Window window, string name, double scale = 1)
    {
        if (Environment.GetEnvironmentVariable("ILSON_CHECK_IMAGES") is not string dir) return;
        window.UpdateLayout();
        var target = new RenderTargetBitmap((int)Math.Ceiling(window.ActualWidth * scale),
            (int)Math.Ceiling(window.ActualHeight * scale),96 * scale,96 * scale,PixelFormats.Pbgra32);
        target.Render(window);
        var encoder = new PngBitmapEncoder();
        encoder.Frames.Add(BitmapFrame.Create(target));
        using var stream = File.Create(Path.Combine(dir,name + ".png"));
        encoder.Save(stream);
    }
    static async Task CheckInventory(Clients api)
    {
        var window = new MainWindow(api) { ShowInTaskbar=false, WindowStartupLocation=WindowStartupLocation.Manual,
            Left=-12000, Top=-12000 };
        async Task Open(ButtonBase button)
        {
            Click(button);
            await Wait(() => window.Refresh.IsEnabled);
        }
        async Task Pick(int index)
        {
            window.Connections.SelectedIndex = index;
            await Wait(() => window.Refresh.IsEnabled);
        }
        window.Show();
        try {
            await Wait(() => window.Refresh.IsEnabled && window.State.Text == "서버 꺼짐");
            Assert(window.ServerTab.IsChecked == true && window.AccessTab.IsChecked == false, "server tab marked as current");
            await Open(window.AccessTab);
            Assert(window.AccessPage.IsVisible && !window.ServerPage.IsVisible && window.AccessTab.IsChecked == true,
                "standalone access page");
            Assert(window.Connections.Items.Count == 4 && window.Connections.SelectedIndex == 1 &&
                window.NewCatalog.IsEnabled && window.NewSkill.IsEnabled && window.EditScope.IsEnabled &&
                window.Ceiling.Text.Contains("전체 명령") && window.Ceiling.Text.Contains("폴더 1개") &&
                window.Actual.Text.Contains("사용 중 작업자 3명"),
                "active connection selected ahead of revoked duplicate, ceiling and actual grants apart");
            var grants = window.Grants.Items.Cast<AccessGrant>().ToArray();
            Assert(grants.Select(g => g.StatusText).SequenceEqual(new[] {"사용 중","사용 중","사용 중","만료(재설정 가능)"}) &&
                grants.All(g => g.Detailed && g.FolderText == "private-root") &&
                window.ShowEnded.Content.ToString()!.Contains("1개 숨김"), "ended ids hidden by default, owner-only folder details loaded");
            window.ShowEnded.IsChecked = true;
            Click(window.ShowEnded);
            Assert(window.Grants.Items.Count == 5 && window.Grants.Items[4] is AccessGrant { Code: "ended", StatusText: "종료 · 기타" },
                "ended ids listed last with their reason on request");
            window.Grants.SelectedIndex = 4;
            Assert(window.AddGrant.IsEnabled && !window.RenewGrant.IsEnabled && !window.EndGrant.IsEnabled && !window.ChangeGrant.IsEnabled &&
                window.EndGrant.ToolTip as string == Ui.Ended && window.GrantBlocked.IsVisible,
                "permanently ended grants cannot be changed, renewed or retired twice, and say why");
            window.Grants.SelectedIndex = 3;
            Assert(window.RenewGrant.IsEnabled && window.EndGrant.IsEnabled && window.ChangeGrant.IsEnabled,
                "expired grant can be renewed, changed or retired");
            window.Grants.SelectedIndex = 0;
            Assert(window.GrantTitle.Text.Contains("reader") && window.GrantInfo.Text.Contains("하위 폴더 포함") &&
                window.GrantInfo.Text.Contains("읽기 전용") && window.GrantInfo.Text.Contains("실행 중 작업"),
                "selecting a worker shows its details at once");
            Assert(window.EndGrant.Style == window.FindResource("Danger") && window.AddGrant.Style == window.FindResource("Primary") &&
                window.RevokeConnection.Style == window.FindResource("Danger"), "danger actions are styled apart from the main action");
            Assert(window.Catalogs.Items.Cast<ToolRegistration>().SequenceEqual(new[] {
                new ToolRegistration("notes","writer, builder"), new ToolRegistration("spare","") }) &&
                window.Catalogs.Items.Cast<ToolRegistration>().Last().Agents == "미부여",
                "catalog binding, no decoy and no expired or ended assignments");
            Assert(!window.ReplaceCatalog.IsEnabled && !window.RemoveCatalog.IsEnabled && window.RemoveCatalog.ToolTip is string,
                "catalog actions wait for a selection and say so");
            window.Catalogs.SelectedIndex = 0;
            Assert(window.ReplaceCatalog.IsEnabled && window.RemoveCatalog.IsEnabled && window.GrantCatalog.IsEnabled,
                "selected catalog enables revision, removal and grant");
            window.ToolFilter.SelectedIndex = 1;
            Assert(window.Catalogs.Items.Count == 1 && window.Catalogs.Items[0] is ToolRegistration { Label: "catalog-decoy", Agents: "미부여" } &&
                !window.RemoveCatalog.IsEnabled, "regular program stays separate from catalogs");
            window.ToolFilter.SelectedIndex = 0;
            window.FolderView.IsChecked = true;
            Click(window.FolderView);
            var folders = window.FolderGrid.Items.Cast<FolderRow>().ToArray();
            Assert(window.FolderGrid.IsVisible && !window.Grants.IsVisible && folders.Length == 5 &&
                folders[0] is { Agent: "권한 없음", Grant: null } && folders.Skip(1).All(f => f.Root == "허용 범위 밖"),
                "folder view lists each allowed folder and grants outside the ceiling");
            window.FolderGrid.SelectedIndex = 0;
            Assert(window.AddGrant.Content.ToString()!.StartsWith("이 폴더") && !window.EndGrant.IsEnabled, "folder without grants offers a grant");
            window.AgentView.IsChecked = true;
            Click(window.AgentView);
            Assert(window.Grants.IsVisible && !window.FolderGrid.IsVisible, "back to worker view");
            Assert(window.Connections.IsReadOnly && window.Grants.IsReadOnly && window.Catalogs.IsReadOnly && window.FolderGrid.IsReadOnly,
                "read-only grids");
            Render(window, "inventory");
            window.Width = window.MinWidth;
            window.Height = window.MinHeight;
            await Task.Delay(120);
            Assert(window.MinHeight <= 560, "minimum height fits a 1366x768 screen at 100%");
            Assert(window.Grants.ActualHeight >= 82 && window.GrantScroll.ViewportHeight >= 18 &&
                new[] {window.ChangeGrant, window.RenewGrant, window.EndGrant}.All(b =>
                    b.ActualHeight >= 24 && b.TranslatePoint(new Point(0,b.ActualHeight),window.GrantPanel).Y <= window.GrantPanel.ActualHeight),
                "at minimum size a row, details and all grant actions remain reachable");
            Render(window, "inventory-minimum");
            Render(window, "inventory-minimum-150", 1.5);
            window.Width = 1080;
            window.Height = 760;
            await Pick(0);
            Assert(!window.NewCatalog.IsEnabled && !window.NewSkill.IsEnabled && !window.AddGrant.IsEnabled && !window.EditScope.IsEnabled &&
                !window.RenewGrant.IsEnabled && !window.EndGrant.IsEnabled && !window.RevokeConnection.IsEnabled &&
                window.Grants.Items.Count == 0 && window.Catalogs.Items.Count == 0 && window.AddGrant.ToolTip as string == Ui.Revoked &&
                window.EmptyCatalogs.Text.Length > 0 && window.EmptyGrants.Text.Length > 0, "empty details on revoked connection, with reasons");
            await Open(window.Refresh);
            Assert(window.Connections.SelectedIndex == 0 && window.Catalogs.Items.Count == 0 && window.Stamp.Text.EndsWith("갱신"),
                "refresh preserves selection by key");
            await Pick(2);
            Assert(!window.EditScope.IsEnabled && window.EditScope.ToolTip as string == Ui.Inactive &&
                window.Connections.SelectedItem is AccessConnection { State: "미활성", Label: "검토용" },
                "inactive connection with Unicode label");
            await Pick(3);
            window.Grants.SelectedIndex = 0;
            Assert(window.Grants.SelectedItem is AccessGrant { Masked: true, Folder: null, Running: null } &&
                !window.ChangeGrant.IsEnabled && !window.EndGrant.IsEnabled && !window.RenewGrant.IsEnabled &&
                window.EndGrant.ToolTip as string == Ui.Masked && !window.GrantInfo.Text.Contains("masked-private"),
                "masked workers hide paths and task counts and cannot be edited");
            window.FolderView.IsChecked = true;
            Click(window.FolderView);
            Assert(window.FolderGrid.Items.Cast<FolderRow>().Any(f => f.Root == "폴더 미확인" && f.Grant is { Masked: true }),
                "folder view does not guess a masked worker's folder");
            window.AgentView.IsChecked = true;
            Click(window.AgentView);
            await Pick(1);
            window.Grants.SelectedIndex = 0;
            await Open(window.ViewActivity);
            Assert(window.AuditPage.IsVisible && window.AuditTab.IsChecked == true && window.ByAgent.SelectedItem as string == "reader" &&
                window.ByConnection.SelectedItem is string key && key.Length == 12, "activity opens narrowed to the selected worker");
            await Open(window.AccessTab);
            var home = Environment.GetEnvironmentVariable("ILSON_HOME")!;
            try {
                var missing = Path.Combine(home, "private-missing");
                Environment.SetEnvironmentVariable("ILSON_HOME", missing);
                await Open(window.Refresh);
                Assert(window.Stamp.Text == "갱신 실패" && window.Connections.Items.Count == 0 &&
                    window.Grants.Items.Count == 0 && window.Catalogs.Items.Count == 0 && !window.AccessDetails.IsVisible &&
                    window.Notice.Text.StartsWith("오류: ") && window.Notice.Text.Contains("초기화되지 않았습니다") &&
                    !window.Notice.Text.Contains("private") && !Directory.Exists(missing),
                    "missing inventory clears stale results and explains setup without creating a home");
                Environment.SetEnvironmentVariable("ILSON_HOME", home);
                await Open(window.Refresh);
                Assert(window.Grants.Items.Count == 5 && window.Catalogs.Items.Count == 2, "refresh after missing home");
                var broken = Path.Combine(home, "private-invalid");
                Directory.CreateDirectory(broken);
                File.WriteAllText(Path.Combine(broken, "state.db"), "not a database");
                Environment.SetEnvironmentVariable("ILSON_HOME", broken);
                await Open(window.Refresh);
                Assert(window.Stamp.Text == "갱신 실패" && window.Connections.Items.Count == 0 &&
                    window.Grants.Items.Count == 0 && window.Catalogs.Items.Count == 0 && !window.AccessDetails.IsVisible &&
                    window.Notice.Text.StartsWith("오류: ") && window.Notice.Text.Contains("inventory") && !window.Notice.Text.Contains("private"),
                    "failed inventory clears stale results and suppresses diagnostics");
            } finally { Environment.SetEnvironmentVariable("ILSON_HOME", home); }
            await Open(window.Refresh);
            Assert(window.Grants.Items.Count == 5 && window.Catalogs.Items.Count == 2, "refresh after recovery");
            await Open(window.ServerTab);
            Assert(window.ServerPage.IsVisible && !window.AccessPage.IsVisible && window.Activity.Items.Count == 1 &&
                window.Switch.Content.ToString() == "서버 시작" && window.Pause.Content.ToString() == "요청 차단…" && !window.Pause.IsEnabled,
                "return to standalone server and activity");
        } finally { window.Close(); }
    }
    static async Task CheckRevocation(Clients api)
    {
        var rows = await api.Inventory();
        var selected = rows.Single(x => x.Active && x.Label == "project");
        var dialog = new ConnectionDetails(api, selected.Key) { ShowInTaskbar=false,
            WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
        async Task Press(ButtonBase button)
        {
            Click(button);
            await Wait(() => dialog.Dismiss.IsEnabled);
        }
        dialog.Show();
        try {
            await Wait(() => dialog.Dismiss.IsEnabled);
            Assert(dialog.Body.IsVisible && dialog.Identity.Text.Contains(selected.Key) && !dialog.Apply.IsVisible &&
                dialog.Title == "연결 정보" && dialog.Folders.Text.Contains("private-project") && dialog.Folders.Text.Contains("하위 폴더 포함") &&
                dialog.Programs.Text.Contains("notes") && dialog.Programs.Text.Contains("catalog-decoy") && !dialog.Programs.Text.Contains("private"),
                "connection information shows folders and catalog names, never a revoke action");
            Assert(dialog.GrantsTitle.Text.Contains("작업자 권한   4건") && dialog.Workers.Text.Contains("past") &&
                !dialog.Workers.Text.Contains("retired") && !dialog.Workers.Text.Contains("private-reason") &&
                dialog.TasksTitle.Text.Contains("2건") && dialog.Tasks.Text.Contains("스크립트") &&
                dialog.Tasks.Text.Contains("명령") && !dialog.Tasks.Text.Contains("reader"),
                "information includes expired grants and only the selected live tasks");
            Render(dialog,"details");
            await Press(dialog.Rename);
            Assert(dialog.NamePanel.IsVisible && dialog.GrantsTitle.Text.Contains("유지"), "rename keeps grants");
            dialog.NewLabel.Text = "other";
            await Press(dialog.NameSave);
            Assert(dialog.Feedback.Text.Contains("이미 사용") && !dialog.NewLabel.IsReadOnly, "duplicate label is blocked");
            dialog.NewLabel.Text = "자료_확인";
            await Press(dialog.NameSave);
            Assert(dialog.NewLabel.IsReadOnly && dialog.NameHint.Text.Contains("project") &&
                dialog.NameHint.Text.Contains("자료_확인") && dialog.Feedback.Text.Contains("검토만"), "review current and new label");
            Render(dialog,"rename");
            await Press(dialog.NameCancel);
            Assert(dialog.Identity.Text.Contains("project") && !dialog.NamePanel.IsVisible,
                "cancel leaves original name intact");
            await Press(dialog.Rename);
            dialog.NewLabel.Text = "자료_확인";
            await Press(dialog.NameSave);
            await Press(dialog.NameSave);
            var renamed = (await api.Inventory()).Single(x => x.Key == selected.Key);
            Assert(renamed.Label == "자료_확인" && renamed.Grants.SequenceEqual(selected.Grants) &&
                dialog.Identity.Text.Contains("자료_확인") && dialog.TasksTitle.Text.Contains("2건"),
                "renaming preserves identity, issued grants and running tasks");
        } finally { dialog.Close(); }
        dialog = new ConnectionDetails(api, selected.Key, revoke: true) { ShowInTaskbar=false,
            WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
        dialog.Show();
        try {
            await Wait(() => dialog.Dismiss.IsEnabled);
            Assert(dialog.Title == "연결 철회" && dialog.Warning.IsVisible && dialog.Confirm.IsVisible && !dialog.Apply.IsEnabled &&
                !dialog.Rename.IsVisible && dialog.Dismiss.Content.ToString() == "취소" && dialog.Dismiss.IsCancel && !dialog.Apply.IsDefault &&
                dialog.GrantsTitle.Text.Contains("종료될 권한   4건") && dialog.Apply.Content.ToString() == "연결 철회 · 권한 4건 종료" &&
                dialog.Apply.Style == dialog.FindResource("DangerFilled"), "revocation opens on its own review with counted consequences");
            await Press(dialog.Apply);
            Assert((await api.Inventory()).Single(x => x.Key == selected.Key).Active, "unchecked revocation has no effect");
            dialog.Confirm.IsChecked = true;
            await Press(dialog.Reload);
            Assert(dialog.Apply.IsVisible && dialog.Confirm.IsChecked == false && !dialog.Apply.IsEnabled,
                "refresh repeats the review and discards prior consent");
            Render(dialog,"revocation");
            dialog.Width = dialog.MinWidth;
            dialog.Height = dialog.MinHeight;
            await Task.Delay(120);
            Render(dialog,"revocation-minimum");
            dialog.Confirm.IsChecked = true;
            Assert(dialog.Apply.IsEnabled, "review enables action after consent");
            await Press(dialog.Apply);
            Assert(dialog.Done.IsVisible && dialog.Heading.Text.Contains("완료") && !dialog.Apply.IsVisible &&
                dialog.Dismiss.Content.ToString() == "닫기", "revocation completed");
            Render(dialog,"revoked");
            await Press(dialog.Reload);
            Assert(dialog.Identity.Text.Contains("철회") && !dialog.Apply.IsVisible && !dialog.Rename.IsVisible &&
                dialog.Workers.Text.Contains("재설정할 수 없습니다"), "revoked connections are read-only");
        } finally { dialog.Close(); }
    }
    static async Task<ConnectionManager> OpenConnections(Clients api, ConnectionMode mode = ConnectionMode.Enroll)
    {
        var dialog = new ConnectionManager(api, mode) { ShowInTaskbar=false, WindowStartupLocation=WindowStartupLocation.Manual,
            Left=-12000, Top=-12000 };
        dialog.Show();
        await Wait(() => dialog.Dismiss.IsEnabled);
        Assert(dialog.Setup.IsVisible, "connection settings load");
        return dialog;
    }
    static async Task ConnectionClick(ConnectionManager dialog, Button button)
    {
        Click(button);
        await Wait(() => dialog.Dismiss.IsEnabled);
    }
    static async Task CheckScope(Clients api, string root)
    {
        var key = (await api.Inventory()).Single(row => row.Active).Key;
        var dialog = new ConnectionManager(api, ConnectionMode.Scope, key) { ShowInTaskbar=false,
            WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
        Task Press(Button button) => ConnectionClick(dialog,button);
        dialog.Show();
        try {
            await Wait(() => dialog.Dismiss.IsEnabled);
            Assert(dialog.Approval.IsVisible && !dialog.SignIn.IsVisible && !dialog.EnrollmentCard.IsVisible &&
                dialog.Folders.Items.Count == 1 && dialog.Write.IsChecked == true && dialog.Commands.SelectedIndex == 2,
                "preloaded scope has no sign-in or enrollment controls");
            await Press(dialog.Approve);
            Assert(dialog.Feedback.Text.Contains("같습니다") && !dialog.Review.IsVisible, "no-op has no review");
            dialog.Folders.SelectedIndex = 0;
            Click(dialog.RemoveFolder);
            await Press(dialog.Approve);
            Assert(dialog.Details.Text.Contains("영구 종료할 권한   4건") && dialog.Warning.Text.Contains("허용 폴더가 없어") &&
                dialog.Details.Text.Contains("제외   ") && dialog.Details.Text.Contains("이 폴더를 쓰는 작업자 4명") &&
                dialog.ConfirmEnd.IsVisible && dialog.ConfirmAll.IsVisible && dialog.Apply.Content.ToString() == "범위 변경 · 권한 4건 종료" &&
                dialog.Apply.Style == dialog.FindResource("DangerFilled") && !dialog.Apply.IsDefault,
                "removing all folders counts users per folder and includes expired grants");
            await Press(dialog.Back);
            Assert(dialog.Folders.Items.Count == 0 && !dialog.Apply.IsVisible, "back preserves draft without committing");
            await Press(dialog.Reload);
            Assert(dialog.Folders.Items.Count == 1, "refresh restores stored scope");
            dialog.Folder.Text = Path.Combine(root,"extra");
            dialog.Write.IsChecked = false;
            dialog.Commands.SelectedIndex = 1;
            Render(dialog,"scope-edit");
            await Press(dialog.Approve);
            Assert(dialog.Folder.Text.Length == 0 && dialog.Folders.Items.Count == 2, "a typed folder is added, never silently dropped");
            Assert(dialog.Review.IsVisible && dialog.ConfirmEnd.IsVisible && !dialog.ConfirmAll.IsVisible &&
                dialog.Details.Text.Contains("extra") && dialog.Details.Text.Contains("builder") &&
                dialog.Details.Text.Contains("영구 종료할 권한   1건") && dialog.Details.Text.Contains("중단 대상 작업   2건") &&
                !dialog.Details.Text.Contains("private-manifest") && !dialog.Details.Text.Contains("private-path"),
                "review shows the incompatible worker and both tasks, hides program internals");
            Render(dialog,"scope-review");
            dialog.Confirm.IsChecked = true;
            await Press(dialog.Apply);
            Assert(dialog.Feedback.Text.Contains("동의") && (await api.Inventory()).Single(r => r.Active).AllowAll,
                "retiring a grant requires separate consent");
            dialog.ConfirmEnd.IsChecked = true;
            await Press(dialog.Back);
            await Press(dialog.Approve);
            Assert(dialog.Confirm.IsChecked == false && dialog.ConfirmEnd.IsChecked == false, "repeat review clears both consents");
            dialog.Confirm.IsChecked = dialog.ConfirmEnd.IsChecked = true;
            await Press(dialog.Apply);
            Assert(!dialog.Review.IsVisible && dialog.Feedback.Text.Contains("변경했습니다") &&
                dialog.Folders.Items.Count == 2 && dialog.Commands.SelectedIndex == 1 && dialog.Write.IsChecked == false,
                "applied scope reloads with two roots and named commands");
        } finally { dialog.Close(); }
    }
    static async Task CheckConnections(Clients api, string root)
    {
        var dialog = await OpenConnections(api);
        Task Press(Button button) => ConnectionClick(dialog, button);
        try {
            Assert(dialog.Title == "새 연결 받기" && dialog.Toggle.Content.ToString() == "받기 중지 · 대기 3건 거절…" &&
                dialog.Deny.ToolTip is string, "enrollment window names the pending requests a stop would refuse");
            Assert(dialog.Pending.Items.Count == 3 && !dialog.Deny.IsEnabled && dialog.Approval.IsVisible &&
                dialog.Write.IsChecked == false && dialog.Commands.SelectedIndex == 0,
                "synthetic waiting requests and read-only defaults");
            Assert(!dialog.EditAddress.IsVisible && dialog.Pending.Items.Cast<PendingRequest>()
                .All(t => t.Host == "chatgpt.com" && !t.Client.Contains("private")), "hide redirect parameters and locked settings");
            Render(dialog, "pending");
            dialog.Pending.SelectedIndex = 0;
            await Press(dialog.Deny);
            Assert(dialog.Review.IsVisible && !dialog.Details.Text.Contains("private") && dialog.Apply.Content.ToString() == "요청 거절" &&
                dialog.Apply.Style == dialog.FindResource("DangerFilled"), "review one denial");
            await Press(dialog.Apply);
            Assert(dialog.Review.IsVisible && dialog.Feedback.Text.Contains("동의"), "refuse unchecked denial");
            dialog.Confirm.IsChecked = true;
            await Press(dialog.Apply);
            Assert(dialog.Pending.Items.Count == 2 && dialog.Approval.IsVisible, "denial preserves other pending requests");
            dialog.Label.Text = "demo";
            dialog.Folder.Text = Path.Combine(root,"demo");
            Click(dialog.AddFolder);
            dialog.Folder.Text = Path.Combine(root,"second");
            Click(dialog.AddFolder);
            Assert(dialog.Folders.Items.Count == 2, "multiple approval folders");
            dialog.Code.Password = "DDDD-5555";
            await Press(dialog.Approve);
            Assert(!dialog.Review.IsVisible && dialog.Code.Password.Length == 0 && dialog.Feedback.Text.Contains("일치"),
                "wrong code cleared without approval");
            dialog.Code.Password = "BBBB-3333";
            dialog.Commands.SelectedIndex = 2;
            dialog.Write.IsChecked = true;
            await Press(dialog.Approve);
            dialog.Confirm.IsChecked = true;
            await Press(dialog.Apply);
            Assert(dialog.Review.IsVisible && dialog.ConfirmAll.IsVisible && dialog.Feedback.Text.Contains("동의"),
                "full commands require extra confirmation");
            await Press(dialog.Back);
            Assert(dialog.Code.Password.Length == 0 && dialog.Pending.Items.Count == 2, "back discards reviewed approval");
            dialog.Commands.SelectedIndex = 1;
            dialog.Write.IsChecked = false;
            dialog.Code.Password = "BBBB-3333";
            await Press(dialog.Approve);
            Assert(dialog.Review.IsVisible && dialog.Details.Text.Contains("지정 프로그램만") && dialog.Details.Text.Contains("second") &&
                !dialog.Details.Text.Contains("BBBB") && !dialog.Details.Text.Contains("private") &&
                dialog.Warning.Text.Contains("1건") && dialog.Confirm.IsChecked == false, "review exact scope and other request count");
            Render(dialog, "approval");
            dialog.Confirm.IsChecked = true;
            await Press(dialog.Apply);
            var approved = (await api.Inventory()).Single(r => r.Key == dialog.ApprovedKey);
            Assert(!approved.Active && approved.Grants.Length == 0 && !dialog.Approval.IsVisible &&
                !dialog.Requests.IsVisible, "approval awaits activation with no granted rights");
        } finally { dialog.Close(); }
    }
    static async Task CheckFirstRun(Clients api)
    {
        var home = Environment.GetEnvironmentVariable("ILSON_HOME")!;
        var file = Path.Combine(home, "config.json");
        var port = int.Parse(Environment.GetEnvironmentVariable("ILSON_CHECK_PORT")!);
        Assert(!Directory.Exists(home) && port is > 0 and <= 65535, "uninitialized private home and separate loopback port");
        try {
            await api.Inventory();
            throw new Exception("Missing inventory must not look like an empty connection list");
        } catch (OperatorError e) when (e.Code == "uninitialized") {
            Assert(!Directory.Exists(home), "inventory reports an uninitialized home without creating it");
        }
        try {
            await api.CatalogStep("check", new { key = "abcdef123456", label = "sample" });
            throw new Exception("Missing inventory must block the wizard");
        } catch (OperatorError e) when (e.Code == "uninitialized") {
            Assert(!Directory.Exists(home), "wizard reports an uninitialized home without creating it");
        }
        var window = new MainWindow(api, (_, _) => true) {
            ShowInTaskbar=false, WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
        async Task Open(ButtonBase button) {
            Click(button);
            await Wait(() => window.Refresh.IsEnabled);
        }
        window.Show();
        try {
            await Wait(() => window.Refresh.IsEnabled);
            Assert(!File.Exists(file) && !window.Switch.IsEnabled && window.SetupExample.IsVisible &&
                window.SetupReason.Text.Contains("24026"), "fresh home explains public address without writing settings");
            Render(window, "first-server");
            window.Width = window.MinWidth;
            window.Height = window.MinHeight;
            await Task.Delay(120);
            Render(window, "first-minimum");
            Assert(window.ServerPage.ScrollableHeight > 0 && window.Activity.ActualHeight > 60,
                "minimum window keeps recent activity reachable");
            await Open(window.AccessTab);
            Assert(window.FirstConnection.IsVisible && !window.AccessHint.IsVisible && window.GoToServer.IsVisible &&
                !window.AddGrant.IsEnabled && !window.NewCatalog.IsEnabled && !window.NewSkill.IsEnabled,
                "empty connections guide leads to server setup, grant and catalog actions disabled");
            await FirstConnectionLanguage(window);
            await Open(window.GoToServer);
            File.WriteAllText(file, "{private");
            await Open(window.Refresh);
            Assert(window.SetupHint.IsVisible && !window.SetupExample.IsVisible && !window.Switch.IsEnabled &&
                !window.SetupReason.Text.Contains("private") && File.ReadAllText(file) == "{private",
                "invalid settings preserved, no raw diagnostic or setup overwrite prompt");
            File.WriteAllText(file, JsonSerializer.Serialize(new { port }));
            await Open(window.Refresh);
            Assert(window.SetupReason.Text.Contains(port.ToString()), "configured local port reflected in guidance");
            var address = await OpenConnections(api, ConnectionMode.Address);
            try {
                address.Address.Text = "https://test.example.org/mcp";
                await ConnectionClick(address, address.SaveAddress);
                Assert(!address.Review.IsVisible && address.Feedback.Text.Contains("/mcp"), "reject path in public origin");
                address.Address.Text = "https://test.example.org";
                await ConnectionClick(address, address.SaveAddress);
                Assert(address.Review.IsVisible && !File.ReadAllText(file).Contains("publicUrl"), "address preview preserves existing config");
                Render(address, "address-review");
                address.Confirm.IsChecked = true;
                await ConnectionClick(address, address.Apply);
                Assert(address.Endpoint.Text == "https://test.example.org/mcp" && !address.EnrollmentCard.IsVisible && !address.Approval.IsVisible &&
                    (await api.Status()).Port == port, "save address without changing loopback port or allowing registration");
            } finally { address.Close(); }
            var valid = File.ReadAllText(file);
            await Open(window.Refresh);
            Assert(window.Switch.IsEnabled && !window.SetupHint.IsVisible && !(await api.Status()).Live,
                "valid address enables manual start without starting automatically");
            await Open(window.Switch);
            Assert((await api.Status()).Live && window.Switch.IsEnabled, "isolated server starts from fresh manager");
            await Open(window.AccessTab);
            Assert(window.EnrollmentGuide.IsVisible && !window.GoToServer.IsVisible && !(await api.Status()).Enrolling,
                "first connection instructions do not open enrollment");
            Assert(window.ConnectionStep.Text == "서버가 실행 중입니다.", "first connection guide states the running server");
            await FirstConnectionLanguage(window);
            Render(window, "first-connection");
            var enroll = await OpenConnections(api);
            try {
                await ConnectionClick(enroll, enroll.Toggle);
                Assert(enroll.Review.IsVisible && !(await api.Status()).Enrolling, "review does not open enrollment");
                enroll.Confirm.IsChecked = true;
                await ConnectionClick(enroll, enroll.Apply);
                Assert((await api.Status()).Enrolling && enroll.Requests.IsVisible && !enroll.Approval.IsVisible,
                    "confirmed five-minute opening, no pending sign-ins");
                Assert(enroll.Toggle.Content.ToString() == "받기 중지…" && enroll.Toggle.Style == enroll.FindResource("Danger"),
                    "stopping enrollment is a separate, marked action");
                await ConnectionClick(enroll, enroll.Toggle);
                Assert(enroll.Apply.Content.ToString() == "받기 중지" && (await api.Status()).Enrolling, "stop is reviewed before it applies");
                enroll.Confirm.IsChecked = true;
                await ConnectionClick(enroll, enroll.Apply);
                Assert(!(await api.Status()).Enrolling, "explicit stop ends the isolated enrollment window");
            } finally { enroll.Close(); }
            File.WriteAllText(file, valid.Replace("test.example.org","private.example.org"));
            await Open(window.ServerTab);
            Assert(window.Switch.IsEnabled && window.Switch.Content.ToString() == "서버 종료…" &&
                window.Switch.Style == window.FindResource("Danger"),
                "changed address never blocks shutdown of a running server");
            await Open(window.Switch);
            Assert(!(await api.Status()).Live, "isolated server stops from manager");
            await Open(window.Refresh);
            Assert(!window.Switch.IsEnabled && !window.SetupExample.IsVisible && window.SetupHint.IsVisible &&
                window.SetupReason.Text.Contains("복원") && !window.SetupReason.Text.Contains("private"),
                "pinned address mismatch blocks restart and hides the address");
        } finally { window.Close(); }
    }
    // A language change redraws the first-connection guide from the last status read, without another query.
    static async Task FirstConnectionLanguage(MainWindow window)
    {
        var korean = window.ConnectionStep.Text;
        try {
            Loc.Apply(LanguageChoice.English);
            await Task.Delay(100);
            var english = window.ConnectionStep.Text;
            Assert(window.FirstConnection.IsVisible && english.Length > 0 && english != korean &&
                !System.Text.RegularExpressions.Regex.IsMatch(english, @"[\uAC00-\uD7A3]"),
                "first connection guide follows a language change at once");
        } finally { Loc.Apply(LanguageChoice.Korean); }
        await Task.Delay(100);
        Assert(window.ConnectionStep.Text == korean, "first connection guide returns to Korean");
    }

    // Outcome of an unclear apply, from one owner-only snapshot. Only an exact match is "applied".
    static void CheckOutcomes()
    {
        var at = DateTimeOffset.Now.AddHours(1);
        AccessGrant G(string agent, string code = "issued", bool write = false, string commands = "named", string folder = @"C:\p",
            string catalogs = "notes", string programs = "") =>
            new(agent, code, write, commands, 1, at) { Detailed = true, Folder = folder, CatalogNames = catalogs, ProgramNames = programs };
        AccessConnection C(params AccessGrant[] grants) =>
            new("abcdefghijkl", "project", "active", true, 1, 1, true, false, grants, [], []) { Detailed = true };
        var scope = (@"C:\p\", new[] { "notes" }, Array.Empty<string>());
        GrantOutcome Judge(AccessConnection? row, string? retired = null, bool ended = true, bool write = false) =>
            GrantManager.Judge(row, "next", retired, write, "named", scope, ended).Outcome;
        Assert(Judge(null) == GrantOutcome.Unknown && Judge(C() with { Detailed = false }) == GrantOutcome.Unknown,
            "a failed or partial lookup is unknown");
        Assert(Judge(C()) == GrantOutcome.NotApplied && Judge(C(), ended: false) == GrantOutcome.Unknown,
            "a missing new id is not applied only once the apply process has ended");
        Assert(Judge(C(G("next"))) == GrantOutcome.Applied && Judge(C(G("next")), write: true) == GrantOutcome.Unknown &&
            Judge(C(G("next", catalogs: "notes, spare"))) == GrantOutcome.Unknown &&
            Judge(C(G("next", folder: @"C:\q"))) == GrantOutcome.Unknown && Judge(C(G("next", "ended"))) == GrantOutcome.Unknown &&
            Judge(C(G("next"), G("next"))) == GrantOutcome.Unknown,
            "applied only with exactly the reviewed folder, rights and names");
        Assert(Judge(C(G("old", "ended"), G("next")), "old") == GrantOutcome.Applied &&
            Judge(C(G("old"), G("next")), "old") == GrantOutcome.Unknown &&
            Judge(C(G("old")), "old") == GrantOutcome.NotApplied &&
            Judge(C(G("old", "ended")), "old") == GrantOutcome.Unknown &&
            Judge(C(G("old")), "old", ended: false) == GrantOutcome.Unknown,
            "a replacement is applied only when the old id ended and the new id matches the review");
    }

    static async Task CheckActivity(Clients api)
    {
        bool allow = false;
        string prompt = "";
        var window = new MainWindow(api, (_, body) => { prompt = body; return allow; }) {
            ShowInTaskbar=false, WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
        async Task Open(ButtonBase button) {
            Click(button);
            await Wait(() => window.Refresh.IsEnabled);
        }
        window.Show();
        try {
            await Wait(() => window.Refresh.IsEnabled);
            await Open(window.AuditTab);
            var history = window.AuditHistory;
            var running = window.RunningTasks;
            Assert(window.AuditPage.IsVisible && history.Items.Count == 7 && running.Items.Count == 2 &&
                window.AuditCount.Text.Contains("누락 1건") && !window.StopTask.IsEnabled, "activity page and damaged log notice");
            Assert(history.Items.Cast<AuditRow>().All(r => !r.Detail.Contains("private") && r.Connection.Length == 12) &&
                history.Items.Cast<AuditRow>().Any(r => r.Tool == "manuals.assembly"), "projected history and catalog name");
            var selected = running.Items.Cast<AuditRow>().Single(r => r.Event == "pc_code");
            running.SelectedItem = selected;
            Assert(window.StopTask.IsEnabled, "explicit task selection enables stop");
            Render(window, "activity");
            window.Width = window.MinWidth;
            window.Height = window.MinHeight;
            await Task.Delay(150);
            Render(window, "activity-minimum");
            window.ByAgent.SelectedItem = "reader";
            Assert(history.Items.Count == 2 && running.Items.Count == 2, "worker history leaves all running tasks visible");
            window.ByConnection.SelectedItem = selected.Connection;
            Assert(history.Items.Count == 1 && history.Items[0] is AuditRow { Result:"denied" }, "same worker name across two connections");
            window.ByAgent.SelectedIndex = window.ByConnection.SelectedIndex = 0;
            window.ByResult.SelectedIndex = 1;
            Assert(history.Items.Count == 3, "success filter");
            window.ByResult.SelectedIndex = 2;
            Assert(history.Items.Count == 1, "failure filter excludes access denial and cancellation");
            window.ByResult.SelectedIndex = 3;
            Assert(history.Items.Count == 2, "denied and withheld without disclosing arguments");
            window.ByResult.SelectedIndex = 0;
            window.BySource.SelectedIndex = 2;
            window.ByTool.SelectedItem = "pc_exec";
            Assert(history.Items.Count == 1 && history.Items[0] is AuditRow { Summary:"호출 성공" }, "nested call versus task outcome");
            await Open(window.Refresh);
            Assert(history.Items.Count == 1 && running.SelectedItem is AuditRow row && row.Key == selected.Key,
                "refresh preserves filters and exact selection");
            await Open(window.StopTask);
            Assert(prompt.Contains("하위 명령") && prompt.Contains(selected.Ref!) && !prompt.Contains(selected.Key!) &&
                !(await api.InspectActivity()).Tasks.Any(t => t.Requested), "declined confirmation leaves all tasks untouched");
            allow = true;
            await Open(window.StopTask);
            Assert(running.SelectedItem is AuditRow { Result:"requested" } && !window.StopTask.IsEnabled &&
                window.Notice.Text.Contains("접수") && !(await api.StopTask(selected.Key!)), "pending request and duplicate rejection");
            var home = Environment.GetEnvironmentVariable("ILSON_HOME")!;
            try {
                Environment.SetEnvironmentVariable("ILSON_HOME", Path.Combine(home, "private-missing"));
                await Open(window.Refresh);
                Assert(!window.StopTask.IsEnabled && running.Items.Count == 0 && history.Items.Count == 0 &&
                    window.NoTasks.Text.Contains("서버"), "absent home clears stale rows and disables stop");
            } finally { Environment.SetEnvironmentVariable("ILSON_HOME", home); }
        } finally { window.Close(); }
    }
    static async Task CheckGrants(Clients api, string root)
    {
        async Task<AccessConnection> Current() => (await api.Inventory()).Single(x => x.Active);
        var project = Path.Combine(root, "private-project");
        var outside = Path.Combine(root, "outside");
        async Task<GrantManager> Open(AccessGrant? existing = null)
        {
            var w = new GrantManager(api, await Current(), existing)
                { WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
            w.Show();
            await Wait(() => w.Next.IsEnabled);
            return w;
        }
        async Task Next(GrantManager w) {
            Click(w.Next);
            await Wait(() => w.Next.IsEnabled || w.Done.IsVisible);
        }
        async Task<GrantAction> Action(string agent, string action)
        {
            var c = await Current();
            var w = new GrantAction(api, c, c.Grants.Single(x => x.Agent == agent), action)
                { WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
            w.Show();
            await Wait(() => w.Dismiss.IsEnabled && (action == "renew" ? w.Apply.IsEnabled : w.Confirmed.IsVisible));
            return w;
        }
        async Task Press(GrantAction w, ButtonBase button)
        {
            Click(button);
            await Wait(() => w.Dismiss.IsEnabled && !w.Feedback.Text.EndsWith("중…"));
        }

        CheckOutcomes();
        async Task<GrantManager> OpenWith(AccessConnection c, AccessGrant? existing = null, string? catalog = null, string? folder = null)
        {
            var w = new GrantManager(api, c, existing, folder, catalog)
                { ShowInTaskbar=false, WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
            w.Show();
            await Wait(() => w.Next.IsEnabled);
            return w;
        }
        // Grant from the tools tab: the chosen catalog is in the draft, the review and nothing else.
        var entry = await OpenWith(await Current(), catalog: "notes");
        try {
            var picked = entry.Choices.Items.Cast<GrantChoice>().Where(x => x.Include).Select(x => x.Label).ToArray();
            Assert(entry.PresetNamed.IsChecked == true && entry.Selection.IsVisible && picked.SequenceEqual(["notes"]),
                "granting a catalog starts with named programs and only that catalog");
            entry.Agent.Text = "catalog1";
            entry.ChooseFolders([project]);
            await Next(entry);
            Assert(entry.Review.IsVisible && entry.Details.Text.Contains("등록 카탈로그\nnotes") &&
                entry.Details.Text.Contains("지정 프로그램\n없음") && entry.Details.Text.Contains("manuals.assembly") &&
                !entry.Details.Text.Contains("report"), "the review names exactly the chosen catalog");
        } finally { entry.Close(); }
        // A catalog that is no longer registered is named, never dropped in silence.
        var gone = await OpenWith(await Current(), catalog: "retired-catalog");
        try {
            Assert(gone.PresetNamed.IsChecked == true && gone.Feedback.Text.Contains("retired-catalog") &&
                gone.Feedback.Text.Contains("빠졌습니다") && gone.Choices.Items.Cast<GrantChoice>().All(x => !x.Include),
                "a missing catalog is named when the window opens");
            gone.Agent.Text = "catalog2";
            gone.ChooseFolders([project]);
            foreach (var choice in gone.Choices.Items.Cast<GrantChoice>().Where(x => x.Label == "notes")) choice.Include = true;
            gone.Choices.Items.Refresh();
            await Next(gone);
            Assert(!gone.Review.IsVisible && gone.Feedback.Text.Contains("retired-catalog"), "the first review press repeats what was left out");
            await Next(gone);
            Assert(gone.Review.IsVisible && gone.Details.Text.Contains("등록 카탈로그\nnotes"), "the next press reviews the current selection");
        } finally { gone.Close(); }

        var w = await Open();
        try {
            Assert(w.RootOptions.Length == 2 && w.RootOptions.All(r => r.IsChecked != true) && w.FolderNote.Text.StartsWith("선택 없음") &&
                w.PresetRead.IsChecked == true && !w.Selection.IsVisible && w.H8760.IsVisible,
                "all allowed roots offered without preselecting a grant scope; read-only default");
            w.Agent.Text = "reader";
            Assert(w.AgentState.Text.Contains("이미 사용") && w.AgentState.Text.Contains("reader-2"), "live id check suggests an unused id");
            await Next(w);
            Assert(w.Feedback.Text.Contains("이미 사용") && !w.Review.IsVisible, "duplicate agent blocked before review");
            w.Agent.Text = "preview7";
            w.ChooseFolders([project, Path.Combine(root, "read-only")]);
            Assert(w.OutsideBar.IsVisible && w.Feedback.Text.Contains("하나만") && w.Suggest.Content.ToString()!.Contains("추가") &&
                w.FolderNote.Text.StartsWith("선택 없음"), "several folders for one id are refused with a common-parent suggestion");
            w.ChooseFolders([Path.Combine(root, "elsewhere")]);
            Assert(w.OutsideText.Text.Contains("허용 범위 밖") && w.FolderNote.Text.StartsWith("선택 없음"),
                "the app refuses a folder outside the allowed prefix before any server call");
            w.ChooseFolders([project]);
            Assert(w.RootOptions[0].IsChecked == true && !w.OutsideBar.IsVisible && w.FolderNote.Text.Contains("모든 하위 폴더"),
                "one allowed folder, stated to include every subfolder");
            w.H8760.IsChecked = true;
            w.PresetAll.IsChecked = true;
            Assert(w.H72.IsChecked == true && !w.H8760.IsVisible && w.ExpiryNote.Text.Contains("72시간으로 줄였습니다"),
                "commands shorten an over-long period visibly");
            await Next(w);
            Assert(w.Review.IsVisible && w.ConfirmAll.IsVisible && w.Warning.Text.Contains("임의") && !w.Next.IsDefault &&
                w.Details.Text.Contains("하위 폴더 포함"), "all commands require separate acknowledgment");
            w.Confirmed.IsChecked = true;
            await Next(w);
            Assert(w.Review.IsVisible && w.Feedback.Text.Contains("확인란"), "single confirmation insufficient for all commands");
            Click(w.Back);
            w.PresetNamed.IsChecked = true;
            Assert(w.Choices.Items.Count == 2 && w.Choices.Items.Cast<GrantChoice>().All(c => !c.Include) && w.NamedWrite.IsVisible,
                "named programs list catalogs and programs, none preselected");
            await Next(w);
            Assert(w.Feedback.Text.Contains("하나 이상"), "no implicit programs or catalogs");
            foreach (var choice in w.Choices.Items.Cast<GrantChoice>()) choice.Include = true;
            w.Choices.Items.Refresh();
            w.HCustom.IsChecked = true;
            w.Hours.Text = "73";
            Assert(w.HCustom.IsChecked == true && w.ExpiryNote.Text.Contains("최대 72시간"), "typed period above the limit is explained, not replaced");
            await Next(w);
            Assert(!w.Review.IsVisible && w.Feedback.Text.Contains("72"), "command duration limit enforced");
            w.Hours.Text = "0.25";
            Render(w, "grant-setup");
            await Next(w);
            Assert(w.Review.IsVisible && w.Details.Text.Contains("manuals.assembly") && w.Details.Text.Contains("report") &&
                !w.Details.Text.Contains("private-argument") && !w.Details.Text.Contains("private-manifest") &&
                !w.Details.Text.Contains("Private document") && !w.ConfirmAll.IsVisible && w.Warning.Text.Contains("바뀌지 않는 것") &&
                w.Warning.Text.Contains("서버가 꺼져 있어") &&
                w.Feedback.Text.Contains("아직 적용되지 않았습니다"), "review exact catalog tools, programs and impact only");
            Render(w, "grant-review");
            await Next(w);
            Assert((await Current()).Grants.Length == 5, "no changes without confirmation");
            w.Confirmed.IsChecked = true;
            await Next(w);
            Assert(w.Done.IsVisible && w.DoneTitle.Text.Contains("preview7") && w.Issued == "preview7" && w.Another.IsVisible,
                "grant applied once with the id to tell the remote agent");
            Click(w.Another);
            await Wait(() => w.Next.IsEnabled);
            Assert(w.PresetRead.IsChecked == true && w.H12.IsChecked == true && w.Agent.Text == "" &&
                w.RootOptions.All(o => o.IsChecked != true) && !w.Selection.IsVisible &&
                w.Choices.Items.Cast<GrantChoice>().All(x => !x.Include), "another grant starts without the previous worker's access");
        } finally { w.Close(); }
        var issued = (await Current()).Grants.Single(x => x.Agent == "preview7");
        Assert(issued.Status == "사용 중" && issued.Programs == 2 && issued.Files == "읽기 전용", "issued only reviewed scope");

        prompts.Clear();
        w = await Open();
        try {
            w.Agent.Text = "draft";
            confirmAnswer = false;
            w.Close();
            Assert(w.IsVisible && prompts.Count == 1 && prompts[0].StartsWith("작성 중인 내용 버리기"), "closing with unsaved edits asks first");
            confirmAnswer = true;
        } finally { w.Close(); }
        Assert(!w.IsVisible && (await Current()).Grants.Length == 6, "discarding a draft applies nothing");

        var renew = await Action("preview7", "renew");
        try {
            Assert(renew.Title == "기간 재설정" && renew.Apply.Content.ToString() == "기간 검토" && renew.Warning.Text.Contains("중단되지 않습니다"),
                "period reset keeps id and rights and does not interrupt tasks");
            renew.HCustom.IsChecked = true;
            renew.Hours.Text = "999999999999";
            Assert(!renew.Apply.IsEnabled && renew.Compare.Text.Contains("이하"), "out-of-range input cannot overflow the expiration preview");
            ((RadioButton)renew.Durations.Children[0]).IsChecked = true;
            await Press(renew, renew.Apply);
            Assert(renew.Compare.Text.Contains("기존 만료") && renew.Compare.Text.Contains("검토한 만료") && !renew.Shrink.IsVisible &&
                renew.Apply.Content.ToString() == "기간 재설정" && !renew.Apply.IsEnabled, "renewal compares deadlines before consent");
            Render(renew, "grant-renew");
            renew.Confirmed.IsChecked = true;
            await Press(renew, renew.Apply);
            if (!renew.Applied) Console.Error.WriteLine("renewal feedback: " + renew.Feedback.Text);
            Assert(renew.Applied && (await Current()).Grants.Single(x => x.Agent == "preview7").Expires > issued.Expires, "renewed expiry");
        } finally { renew.Close(); }
        renew = await Action("preview7", "renew");
        try {
            renew.HCustom.IsChecked = true;
            renew.Hours.Text = "0.1";
            Assert(renew.Shrink.IsVisible && renew.Shrink.Text.Contains("줄어듭니다"), "a shorter period is called out before review");
        } finally { renew.Close(); }

        w = await Open((await Current()).Grants.Single(x => x.Agent == "preview7"));
        try {
            Assert(w.Agent.Text == "preview7-2" && w.PresetNamed.IsChecked == true && w.RootOptions.Single(r => r.IsChecked == true).Tag as string == project &&
                w.Choices.Items.Cast<GrantChoice>().All(c => c.Include) && w.ChangeNote.IsVisible,
                "change starts from the current rights with a new suggested id");
            foreach (var choice in w.Choices.Items.Cast<GrantChoice>()) choice.Include = false;
            w.NamedWrite.IsChecked = true;
            Click(w.NamedWrite);
            Assert(w.Choices.Items.Cast<GrantChoice>().All(x => !x.Include), "editing file access never restores unchecked tools");
            await w.AddOutside(outside);
            if (!w.ScopePanel.IsVisible) Console.Error.WriteLine("scope feedback: " + w.Feedback.Text);
            Assert(w.ScopePanel.IsVisible && w.ScopeText.Text.Contains("outside") && w.ScopeText.Text.Contains("0건") &&
                !(await Current()).Summary.Contains("폴더 3개"), "adding a folder to the ceiling is reviewed first");
            Click(w.ScopeApply);
            Assert(w.ScopePanel.IsVisible && w.Feedback.Text.Contains("확인란"), "ceiling change needs its own consent");
            w.ScopeConfirm.IsChecked = true;
            Click(w.ScopeApply);
            await Wait(() => w.Next.IsEnabled && !w.ScopePanel.IsVisible && w.FolderNote.Text.Contains("outside"));
            Assert((await Current()).Summary.Contains("폴더 3개") && w.Feedback.Text.Contains("허용 범위에 추가했습니다") &&
                (await Current()).Grants.Single(x => x.Agent == "preview7").Status == "사용 중",
                "the new folder is selected in the same flow and no grant changed");
            w.PresetRead.IsChecked = true;
            w.Agent.Text = "preview8";
            await Next(w);
            Assert(w.Compare.IsVisible && w.CompareBefore.Text.Contains("preview7") && w.CompareAfter.Text.Contains("preview8") &&
                w.CompareAfter.Text.Contains("▼ 축소") && w.CompareAfter.Text.Contains("변경") &&
                w.Warning.Text.Contains("다시 쓸 수 없습니다") && w.Warning.Text.Contains("preview8로 호출") &&
                w.Warning.Text.Contains("함께 취소") && w.Next.Content.ToString() == "권한 변경",
                "change review compares old and new, names the retired id, running tasks and atomicity");
            Render(w, "grant-change");
            w.Width = w.MinWidth;
            w.Height = w.MinHeight;
            w.Review.ScrollToBottom();
            await Task.Delay(160);
            Assert(w.Review.ScrollableHeight > 0 && w.Details.ActualHeight > 40 &&
                w.Confirmed.TranslatePoint(new Point(0, w.Confirmed.ActualHeight),w.Review).Y <= w.Review.ActualHeight + 1 &&
                w.Confirmed.TranslatePoint(new Point(0,0), w.Review).Y >= 0,
                "long paths and warnings leave the full consent reachable in a small window");
            Render(w, "grant-change-minimum");
            var stale = await api.ManageGrant("preview", new { action = "renew", key = (await Current()).Key, agent = "preview7", hours = 2 });
            await api.ManageGrant("apply", new { action = "renew", key = (await Current()).Key, agent = "preview7", hours = 2,
                revision = stale.GetProperty("revision").GetString() });
            w.Confirmed.IsChecked = true;
            await Next(w);
            var raced = await Current();
            Assert(!w.Done.IsVisible && w.Feedback.Text.Contains("아무것도 바뀌지 않았습니다") &&
                raced.Grants.Single(x => x.Agent == "preview7").Status == "사용 중" && raced.Grants.All(x => x.Agent != "preview8"),
                "a change raced by another edit keeps the old grant and issues nothing");
            await Next(w);
            w.Confirmed.IsChecked = true;
            await Next(w);
            Assert(w.Done.IsVisible && w.DoneTitle.Text.Contains("preview7를 회수하고 preview8") && !w.Another.IsVisible,
                "reviewed change applied as one replacement");
        } finally { w.Close(); }
        var replaced = await Current();
        Assert(replaced.Grants.Single(x => x.Agent == "preview7").Status == "종료" &&
            replaced.Grants.Single(x => x.Agent == "preview8") is { Status: "사용 중", Files: "읽기 전용", Programs: 0 },
            "old id ended, new id issued with only the new rights");

        var cancel = await Action("preview8", "end");
        try {
            var source = PresentationSource.FromVisual(cancel)!;
            System.Windows.Input.AccessKeyManager.ProcessKey(source, "\r", false);
            Assert(cancel.IsVisible && !cancel.Applied && !cancel.Apply.IsEnabled, "Enter does not retire without consent");
            System.Windows.Input.AccessKeyManager.ProcessKey(source, "\x1B", false);
            await Task.Delay(150);
            Assert(!cancel.IsVisible && !cancel.Applied &&
                (await Current()).Grants.Single(x => x.Agent == "preview8").Code == "issued",
                "Escape cancels retirement and keeps the worker active");
        } finally { if (cancel.IsVisible) cancel.Close(); }
        var end = await Action("preview8", "end");
        try {
            Assert(end.Title == "권한 회수" && !end.Apply.IsEnabled && !end.Apply.IsDefault && end.Dismiss.IsCancel &&
                end.Apply.Style == end.FindResource("DangerFilled") && end.Warning.Text.Contains("다시 쓸 수 없습니다") &&
                end.Current.Text.Contains("실행 중 작업"), "retirement is one reviewed window with cancel as the safe default");
            Render(end, "grant-end");
            end.Confirmed.IsChecked = true;
            Assert(end.Apply.IsEnabled, "consent enables retirement");
            await Press(end, end.Apply);
            var current = await Current();
            Assert(end.Applied && current.Grants.Single(x => x.Agent == "preview8").Status == "종료" &&
                !current.Catalogs.Single().Agents.Contains("preview"), "retirement ends only the selected id");
        } finally { end.Close(); }

        // A folder outside every allowed folder is shown as outside, never selected or called a subfolder.
        var elsewhere = Path.Combine(root, "elsewhere");
        var away = await OpenWith(await Current(), folder: elsewhere);
        try {
            Assert(away.OutsideBar.IsVisible && away.OutsideText.Text.Contains(elsewhere) && away.RootOptions.All(r => r.IsChecked != true) &&
                away.RootOptions.All(r => (string)r.Tag != elsewhere) && away.FolderNote.Text.StartsWith("선택 없음") &&
                away.Feedback.Text.Contains("허용 범위 밖"), "a folder outside the scope is shown as outside and not selected");
        } finally { away.Close(); }
        var sub = Path.Combine(project, "sub");
        var inside = await OpenWith(await Current(), folder: sub);
        try {
            Assert(inside.RootOptions.Single(r => r.IsChecked == true).Tag as string == sub && !inside.OutsideBar.IsVisible,
                "a subfolder inside the scope stays selected");
        } finally { inside.Close(); }

        // The scope loses file writing after the list was read: the change window clears the writing option and says so.
        var info = await api.Connection("inspect", new { action = "details", key = (await Current()).Key });
        var detailed = AccessConnection.ParseDetails(info);
        var outdated = detailed with { Grants = detailed.Grants.Select(g => g.Agent == "writer" ? g with { Write = true } : g).ToArray() };
        var scope = new Dictionary<string, object> { ["action"] = "scope", ["key"] = detailed.Key,
            ["baseline"] = info.GetProperty("baseline").GetString()!, ["folders"] = detailed.Folders, ["write"] = false, ["commands"] = "named" };
        scope["revision"] = (await api.Connection("preview", scope)).GetProperty("revision").GetString()!;
        Assert((await api.Connection("apply", scope)).GetProperty("applied").GetBoolean() && !(await Current()).AllowWrite,
            "the synthetic scope stops allowing file writing");
        var narrowed = await OpenWith(outdated, outdated.Grants.Single(g => g.Agent == "writer"));
        try {
            Assert(narrowed.PresetNamed.IsChecked == true && narrowed.NamedWrite.IsChecked != true && !narrowed.NamedWrite.IsEnabled &&
                narrowed.Feedback.Text.Contains("파일 쓰기도 허용") &&
                narrowed.Choices.Items.Cast<GrantChoice>().Where(x => x.Include).Select(x => x.Label).SequenceEqual(["notes"]),
                "a narrower scope clears file writing with a notice and keeps the named catalog");
            await Next(narrowed);
            Assert(narrowed.Review.IsVisible && narrowed.CompareAfter.Text.Contains("지정 프로그램") && !narrowed.CompareAfter.Text.Contains("쓰기"),
                "the change review asks for no file writing");
        } finally { narrowed.Close(); }
    }

    static async Task CheckManagement(Clients api, string root)
    {
        async Task<AccessConnection> Current() => (await api.Inventory()).Single(x => x.Active);
        async Task<bool> Registered() => (await Current()).Catalogs.Any(x => x.Label == "workshop" && x.Agents == "미부여");
        var first = Path.Combine(root, "first.json");
        var second = Path.Combine(root, "second.json");
        var mock = Path.Combine(root, "mock.json");
        string Hash(string path) => Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();
        async Task<CatalogManager> Open(string? file, bool replace = false)
        {
            var window = new CatalogManager(api, await Current(), file == null ? "remove" : replace ? "replace" : "add",
                "workshop", file, file == null ? null : Hash(file))
                { WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
            window.Show();
            return window;
        }
        async Task Next(CatalogManager window)
        {
            Click(window.Next);
            await Wait(() => window.Next.IsEnabled);
        }
        async Task Apply(CatalogManager window)
        {
            window.Confirmed.IsChecked = true;
            await Next(window);
            Assert(window.Summary.Text.Contains("완료") && !window.Next.IsVisible, "explicit change applied exactly once");
        }
        var w = await Open(null);
        try {
            w.Existing.SelectedItem = "notes";
            await Next(w);
            Assert(!w.Review.IsVisible && w.Feedback.Text.Contains("권한"), "deny removal of a catalog in use");
        } finally { w.Close(); }
        w = await Open(first);
        try {
            w.Digest.Text = new string('a', 64);
            await Next(w);
            Assert(!w.Review.IsVisible && w.Feedback.Text.Contains("SHA-256"), "refuse wrong reviewed hash");
            w.Digest.Text = Hash(first);
            await Next(w);
            Assert(w.Review.IsVisible && w.Summary.Text.Contains("추가 1") && !await Registered(), "preview does not register");
            await Next(w);
            Assert(!await Registered() && w.Feedback.Text.Contains("동의"), "explicit confirmation required");
            Click(w.Back);
            Assert(!w.Review.IsVisible && w.Confirmed.IsChecked == false, "back clears reviewed change");
            await Next(w);
            var guide = Path.Combine(root, "demo skills", "assembly", "references", "guide.md");
            var original = File.ReadAllBytes(guide);
            File.AppendAllText(guide, "changed");
            w.Confirmed.IsChecked = true;
            await Next(w);
            Assert(!await Registered() && !w.Review.IsVisible && w.Feedback.Text.Contains("변경"), "stale resources block apply");
            File.WriteAllBytes(guide, original);
            await Next(w);
            await Apply(w);
            Assert(await Registered() && w.GrantNext.IsVisible && w.Feedback.Text.Contains("아직 어떤 작업자도"),
                "registered synthetic pinned catalog with no assignments, grant offered as a next step");
        } finally { w.Close(); }
        w = await Open(second, true);
        try {
            await Next(w);
            Assert(w.Summary.Text.Contains("유지 1") && w.Summary.Text.Contains("추가 1") &&
                w.Previous.Text.Contains(Hash(first)), "replacement diff includes old digest and exact changes");
            Render(w, "catalog-replace");
            var bytes = File.ReadAllBytes(second);
            File.AppendAllText(second, " ");
            w.Confirmed.IsChecked = true;
            await Next(w);
            Assert(!w.Review.IsVisible && await Registered(), "file changed after review is rejected");
            File.WriteAllBytes(second, bytes);
            await Next(w);
            await Apply(w);
        } finally { w.Close(); }
        w = await Open(mock, true);
        try {
            await Next(w);
            Assert(w.Summary.Text.Contains("제거 2") && w.Summary.Text.Contains("추가 1") &&
                w.Previous.Text.Contains(Hash(second)) && !JsonSerializer.Serialize(w.Changes.ItemsSource).Contains("private"),
                "MCP diff hides private arguments and descriptions");
            await Apply(w);
        } finally { w.Close(); }
        w = await Open(null);
        try {
            await Next(w);
            Assert(w.Summary.Text.Contains("제거 1") && w.Previous.Text.Contains(Hash(mock)) && w.Title == "카탈로그 등록 해제" &&
                w.Next.Content.ToString() == "등록 해제" && w.Next.Style == w.FindResource("DangerFilled"), "remove preview targets replacement");
            Render(w, "catalog-remove");
            await Apply(w);
            Assert(!await Registered() && File.Exists(first) && File.Exists(second) && File.Exists(mock),
                "remove only the registration and preserve every file");
        } finally { w.Close(); }
    }

    static async Task CheckSkills(Clients api, string root)
    {
        var connection = (await api.Inventory()).Single(x => x.Active);
        var folder = Path.Combine(root, "demo skills");
        var file = Path.Combine(root, "skills.json");
        string? destination = file;
        var window = new CatalogWizard(api, connection, () => throw new Exception("Unexpected server launch"),
            () => destination, skills: true) { WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
        async Task Next()
        {
            Click(window.Next);
            await Wait(() => window.Next.IsEnabled);
        }
        window.Show();
        try {
            window.CatalogName.Text = "notes";
            window.Space.Text = "manuals";
            window.SkillRoot.Text = folder;
            await Next();
            Assert(window.Feedback.Text.Contains("이미 등록") && window.SkillSetup.IsVisible && !window.McpSetup.IsVisible,
                "skill wizard checks existing registrations before browsing");
            window.Replacing.IsChecked = true;
            await Next();
            Assert(window.Pick.IsVisible, "explicit replacement mode accepts an existing catalog label");
            Click(window.Back);
            window.Replacing.IsChecked = false;
            window.CatalogName.Text = "workshop";
            window.SkillRoot.Text = Path.Combine(folder, "no-doc");
            await Next();
            Assert(window.Feedback.Text.Contains("SKILL.md"), "empty parent folder guidance");
            window.SkillRoot.Text = folder;
            await Next();
            var choices = window.Choices.Items.Cast<CatalogChoice>().ToArray();
            Assert(window.Pick.IsVisible && choices.Select(x => x.Name).SequenceEqual(new[] {"assembly","parts","unselected"}) &&
                choices.All(x => !x.Include), "only visible skill folders, no preselection or parsing unselected documents");
            await Next();
            Assert(window.Pick.IsVisible && !File.Exists(file), "at least one skill required");
            choices[2].Include = true;
            await Next();
            Assert(window.Pick.IsVisible && window.Feedback.Text.Contains("UTF-8") && !window.Feedback.Text.Contains(folder),
                "invalid UTF-8 rejected without exposing paths");
            choices[2].Include = false;
            Click(window.Back);
            Render(window, "skill-setup");
            await Next();
            choices = window.Choices.Items.Cast<CatalogChoice>().ToArray();
            choices[0].Include = choices[1].Include = true;
            window.Choices.Items.Refresh();
            Render(window, "skill-selection");
            await Next();
            var scope = window.Manifest.Text;
            Assert(window.Review.IsVisible && window.SkillList.Items.Count == 2 &&
                scope.Contains("references/guide.md") && scope.Contains("scripts/demo.mjs") && scope.Contains("assets/sample.txt") &&
                scope.Contains("parts-reader") && !scope.Contains("credentials") && !scope.Contains("excluded") &&
                !scope.Contains("script must not run") && !scope.Contains("reference-content"),
                "review names, not resource contents, hidden names or MCP URLs");
            Render(window, "skill-scope");
            window.SkillView.SelectedIndex = 1;
            Assert(window.Manifest.Text.Contains("조립 안내 원문"), "preview selected document as plain text");
            window.SkillList.SelectedIndex = 1;
            Assert(window.Manifest.Text.Contains("부품 목록 원문"), "switch between skill documents");
            window.SkillView.SelectedIndex = 2;
            Assert(!window.SkillList.IsEnabled && window.Manifest.Text.Contains("bundles") &&
                !window.Manifest.Text.Contains("조립 안내 원문") && !window.Manifest.Text.Contains("unselected"),
                "manifest only includes reviewed skill metadata");
            await Next();
            Assert(!File.Exists(file), "explicit review required for skills");
            window.Reviewed.IsChecked = true;
            destination = Path.Combine(folder, "assembly", "assets", "exposed.json");
            await Next();
            Assert(!File.Exists(destination) && window.Feedback.Text.Contains("폴더 밖"), "refuse output inside skill root");
            destination = file;
            var extra = Path.Combine(folder, "assembly", "references", "extra.md");
            File.WriteAllText(extra, "new resource");
            await Next();
            Assert(!File.Exists(file) && window.Feedback.Text.Contains("바뀌"), "changed resource list blocks save");
            File.Delete(extra);
            File.AppendAllText(Path.Combine(folder, "assembly", "SKILL.md"), "\n수정됨");
            await Next();
            Assert(!File.Exists(file) && window.Feedback.Text.Contains("바뀌"), "changed main document blocks save");
            Click(window.Back);
            await Next();
            Assert(window.Reviewed.IsChecked == false && window.Review.IsVisible, "rebuild requires renewed review");
            window.Reviewed.IsChecked = true;
            await Next();
            Assert(window.Done.IsVisible && File.Exists(file), "save reviewed skills without registration");
            var digest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(file))).ToLowerInvariant();
            Assert(window.SavedHash.Text == digest && window.Digest.Text == digest, "skill file digest matches review");
            Render(window, "skill-done");
        } finally { window.Close(); }
    }

    static async Task CheckWizard(Clients api, string node, string root)
    {
        var connection = (await api.Inventory()).Single(row => row.Active);
        var events = Path.Combine(root, "events.txt");
        var manifest = Path.Combine(root, "review.json");
        var allow = false;
        int confirmations = 0;
        string? destination = manifest;
        var window = new CatalogWizard(api, connection, () => { confirmations++; return allow; }, () => destination) {
            WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000
        };
        async Task Next()
        {
            Click(window.Next);
            await Wait(() => window.Next.IsEnabled);
        }
        window.Show();
        try {
            window.CatalogName.Text = "trial";
            window.Space.Text = "notes";
            window.Summary.Text = "시험용 메모 조회";
            window.Transport.SelectedIndex = 1;
            window.Endpoint.Text = "http://example.org/mcp";
            await Next();
            Assert(confirmations == 0 && window.HttpSetup.IsVisible && !window.StdioSetup.IsVisible, "reject non-local HTTP");
            window.Endpoint.Text = "https://example.org/mcp";
            window.Authentication.SelectedIndex = 1;
            window.Account.Text = "demo";
            Assert(window.Login.IsVisible, "only explicit OAuth login offers the browser");
            await Next();
            Assert(confirmations == 1 && window.Setup.IsVisible && !File.Exists(events), "declining HTTP does not launch or connect");
            window.Transport.SelectedIndex = 0;
            confirmations = 0;
            window.ProgramPath.Text = node;
            window.WorkingFolder.Text = root;
            window.Arguments.Text = string.Join("\r\n", Path.Combine(root, "demo server.mjs"), "synthetic-stdio", "ok");
            Render(window, "setup");
            await Next();
            Assert(confirmations == 1 && window.Setup.IsVisible && !File.Exists(events), "declining runs nothing");
            allow = true;
            window.Space.Text = "ilson";
            await Next();
            Assert(confirmations == 1 && !File.Exists(events), "reserved namespace rejected before launch");
            window.Space.Text = "notes";
            foreach (var name in new[] { "notes", "decoy" }) {
                window.CatalogName.Text = name;
                await Next();
                Assert(window.Feedback.Text.Contains("이미 등록") && !File.Exists(events), "reject collision with " + name);
            }
            window.CatalogName.Text = "trial";
            await Next();
            Assert(window.Pick.IsVisible && window.Choices.Items.Count == 3 &&
                window.Choices.Items.Cast<ToolChoice>().All(x => !x.Include), "paged discovery with no tools preselected");
            Assert(!Directory.Exists(File.ReadAllText(Path.Combine(root, "discovery-home.txt"))),
                "server profile is private and discarded after discovery");
            await Next();
            Assert(window.Pick.IsVisible && !File.Exists(manifest), "empty selection cannot produce a file");
            var choice = (ToolChoice)window.Choices.Items[0];
            choice.Include = true;
            window.Choices.Items.Refresh();
            window.Choices.SelectedIndex = 0;
            window.UseFixed.IsChecked = true;
            window.ToolDescription.Text = "지정한 메모만 읽기";
            window.FixedInput.Text = "{\"label\":123}";
            await Next();
            Assert(window.Pick.IsVisible && !File.Exists(manifest) && window.Feedback.Text.Contains("입력 형식") &&
                !window.Feedback.Text.Contains("fixture-only"),
                "fixed input validated against schema, diagnostics suppressed");
            window.FixedInput.Text = "{\"label\":\"demo\"}";
            Render(window, "tools");
            await Next();
            Assert(window.Review.IsVisible && !File.Exists(manifest), "manifest reviewed in memory before saving");
            await Next();
            Assert(!File.Exists(manifest), "review confirmation required");
            window.Reviewed.IsChecked = true;
            Click(window.Back);
            await Next();
            Assert(window.Reviewed.IsChecked == false && window.Review.IsVisible, "back invalidates previous review");
            Render(window, "review");
            window.Reviewed.IsChecked = true;
            destination = null;
            await Next();
            Assert(!File.Exists(manifest), "cancel save leaves no file");
            destination = Path.Combine(root, "existing.json");
            File.WriteAllText(destination, "untouched");
            await Next();
            Assert(File.ReadAllText(destination) == "untouched", "no overwrite");
            destination = manifest;
            await Next();
            Assert(window.Done.IsVisible && File.Exists(manifest), "reviewed file saved");
            using var doc = JsonDocument.Parse(File.ReadAllBytes(manifest));
            var server = doc.RootElement.GetProperty("servers").EnumerateArray().Single();
            var source = server.GetProperty("source");
            Assert(source.GetProperty("isolatedHome").GetBoolean() &&
                source.GetProperty("summary").GetString() == "시험용 메모 조회" &&
                source.GetProperty("tools").EnumerateArray().Single().GetProperty("input").GetProperty("label").GetString() == "demo" &&
                server.GetProperty("entries").EnumerateArray().Single().GetProperty("name").GetString() == "read-text",
                "only selected tool with reviewed input, Unicode and isolated home");
            var digest = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(manifest))).ToLowerInvariant();
            Assert(window.SavedHash.Text == digest && window.Digest.Text == digest, "saved bytes match reviewed digest");
            Assert(File.ReadAllLines(events).SequenceEqual(new[] { "start", "list", "list", "exit" }),
                "one server launch, two list pages, zero tool calls or retries");
            Render(window, "done");
        } finally { window.Close(); }
    }

    // One server-wide setting, saved only on a click and always shown from a status read.
    // check.mjs simulates a failed save, a CLI that does not report the setting and a live server that has or has not
    // confirmed serving the prompt through signal files in the temporary home.
    static async Task CheckHarness(Clients api)
    {
        static JsonElement J(string text) => JsonDocument.Parse(text).RootElement;
        Assert(Clients.HarnessSetting(J("""{"harnessEnabled":true}""")) == true && Clients.HarnessSetting(J("""{"harnessEnabled":false}""")) == false &&
            Clients.HarnessSetting(J("""{"router":{"live":false}}""")) == null && Clients.HarnessSetting(J("""{"harnessEnabled":"true"}""")) == null &&
            Clients.HarnessSetting(J("[true]")) == null, "harness setting read only from a JSON boolean, missing means unknown");
        Assert(Clients.HarnessServed(J("""{"harnessSupported":true}"""), true) == true && Clients.HarnessServed(J("""{"harnessSupported":false}"""), true) == false &&
            Clients.HarnessServed(J("""{"harnessSupported":true}"""), false) == null && Clients.HarnessServed(J("""{"harnessEnabled":true}"""), true) == null &&
            Clients.HarnessServed(J("""{"harnessSupported":"false"}"""), true) == null && Clients.HarnessServed(J("[false]"), true) == null,
            "served state read only from a JSON boolean for a live server, independent of the saved setting; missing or stopped means unknown");
        var home = Environment.GetEnvironmentVariable("ILSON_HOME")!;
        string fail = Path.Combine(home, "test-harness-fail"), old = Path.Combine(home, "test-harness-old"), live = Path.Combine(home, "test-harness-live");
        var before = await api.Status();
        Assert(before.Harness == true, "self-verification prompt on by default");
        // Never active, so the 20-second refresh cannot run between the steps below.
        var window = new MainWindow(api) { ShowInTaskbar=false, ShowActivated=false, WindowStartupLocation=WindowStartupLocation.Manual,
            Left=-12000, Top=-12000 };
        var box = window.HarnessSwitch;
        async Task Toggle(bool on)
        {
            box.IsChecked = on;
            Click(box);
            await Wait(() => window.Refresh.IsEnabled);
        }
        async Task Reread()
        {
            Click(window.Refresh);
            await Wait(() => window.Refresh.IsEnabled);
        }
        window.Show();
        try {
            await Wait(() => window.Refresh.IsEnabled && window.State.Text == "서버 꺼짐");
            static string Help(UIElement e) => System.Windows.Automation.AutomationProperties.GetHelpText(e);
            Assert(window.HarnessLabel.Text == "에이전트 하네스" && box.IsEnabled && box.IsChecked == true && box.Content as string == "자체 검증 프롬프트" &&
                box.ToolTip is string startTip && startTip.Contains("저장된") && startTip.Contains("다시 시작") && window.HarnessAbout.IsVisible &&
                window.HarnessAbout.Text.Contains("pc_code") && window.HarnessAbout.Text.Contains("effort") && window.HarnessAbout.Text.Length < 110 &&
                Help(box) == window.HarnessAbout.Text && window.HarnessWarning.Visibility != Visibility.Visible,
                "switch shows the saved setting read at startup, says briefly what the prompt does and keeps details in the tooltip; a stopped server is not warned about");
            box.IsChecked = false;
            Click(box);
            Assert(!box.IsEnabled && box.IsChecked == false && (box.Content as string)!.EndsWith("저장 중…") && !window.Refresh.IsEnabled,
                "switch holds the requested value while it saves");
            Click(window.Refresh);
            await Wait(() => window.Refresh.IsEnabled);
            var off = await api.Status();
            Assert(off.Harness == false && box.IsChecked == false && box.IsEnabled && window.Notice.Text.Contains("꺼짐으로 저장") &&
                window.Notice.Text.Contains("서버를 시작하면") && window.Notice.Text.Contains("다시 연결") && !window.Notice.Text.Contains("적용했") &&
                !window.Notice.Text.StartsWith(Ui.ErrorPrefix), "refresh during the save is skipped; turning off is saved, read back and reported as saved, not applied");
            Assert(off.Live == before.Live && off.Paused == before.Paused && off.Enrolling == before.Enrolling,
                "the setting does not start the server, block requests or accept connections");
            File.WriteAllText(fail, "");
            await Toggle(true);
            Assert((await api.Status()).Harness == false && box.IsChecked == false && box.IsEnabled &&
                window.Notice.Text.StartsWith(Ui.ErrorPrefix) && window.Notice.Text.Contains("저장된 설정을 다시 표시합니다"),
                "a failed save shows the error and rolls back to the saved setting");
            File.Delete(fail);
            await Toggle(true);
            Assert((await api.Status()).Harness == true && box.IsChecked == true && window.Notice.Text.Contains("켜짐으로 저장"),
                "turning on again is saved and read back");
            // A live server that has not confirmed support: a warning, never a claim, and the saved setting stays editable.
            File.WriteAllText(live, "false");
            await Reread();
            Assert(window.State.Text != "서버 꺼짐" && window.HarnessWarning.IsVisible && window.HarnessWarning.Text.Contains("확인하지 않았습니다") &&
                window.HarnessWarning.Text.Contains("다시 시작") && box.IsEnabled && box.IsChecked == true && box.Content as string == "자체 검증 프롬프트" &&
                Help(box).Contains("확인하지 않았습니다") && Help(box).EndsWith(window.HarnessAbout.Text),
                "a live server without confirmed support shows a warning next to the editable switch, and screen readers hear it");
            await Toggle(false);
            Assert((await api.Status()).Harness == false && box.IsChecked == false && box.IsEnabled && window.HarnessWarning.IsVisible &&
                window.Notice.Text.Contains("꺼짐으로 저장") && window.Notice.Text.Contains("지원을 확인하지 않았습니다") &&
                window.Notice.Text.Contains("업데이트") && window.Notice.Text.Contains("다시 시작") && !window.Notice.Text.Contains("반영합니다"),
                "saving with an unconfirmed live server says to update and restart instead of claiming the server applies it");
            Loc.Apply(LanguageChoice.English);
            try {
                Assert(window.HarnessWarning.Text.Contains("has not confirmed") && window.HarnessWarning.Text.Contains("restart") &&
                    !(window.HarnessWarning.Text + Help(box)).Any(c => c is >= '가' and <= '힣'), "the warning follows the display language");
            } finally { Loc.Apply(LanguageChoice.Korean); }
            File.WriteAllText(live, "true");
            await Toggle(true);
            Assert((await api.Status()).Harness == true && box.IsChecked == true && !window.HarnessWarning.IsVisible &&
                window.Notice.Text.Contains("켜짐으로 저장") && window.Notice.Text.Contains("실행 중인 서버는 다음 tools/list부터 반영합니다"),
                "a live server that confirmed support has no warning and the save says it applies from the next tool list");
            File.WriteAllText(live, "\"false\"");
            await Reread();
            Assert(!window.HarnessWarning.IsVisible && box.IsEnabled && box.IsChecked == true, "a non-boolean served state is unknown, not a warning");
            File.WriteAllText(live, "null");
            await Toggle(false);
            Assert(!window.HarnessWarning.IsVisible && window.Notice.Text.Contains("이 설정을 지원하는 서버는") && !window.Notice.Text.Contains("실행 중인 서버는"),
                "a live server from an older CLI that does not report support is neither warned about nor claimed");
            await Toggle(true);
            File.Delete(live);
            await Reread();
            Assert(window.State.Text == "서버 꺼짐" && !window.HarnessWarning.IsVisible && box.IsChecked == true, "a stopped server again shows no warning");
            File.WriteAllText(old, "");
            Click(window.Refresh);
            await Wait(() => window.Refresh.IsEnabled);
            Assert(!box.IsEnabled && box.IsChecked == null && (box.Content as string)!.EndsWith("지원 안 함") && box.ToolTip is string tipKo &&
                Help(box).StartsWith(tipKo) && Help(box).EndsWith(window.HarnessAbout.Text),
                "a CLI without the setting disables the switch without claiming on, and screen readers hear why");
            box.IsChecked = false;
            Click(box);
            Assert(window.Refresh.IsEnabled && box.IsChecked == null, "an unsupported switch saves nothing");
            Loc.Apply(LanguageChoice.English);
            try {
                Assert(window.HarnessLabel.Text == "Agent harness" && box.Content as string == "Self-verification prompt · not supported by the installed Ilson" &&
                    box.ToolTip is string tip && !(tip + Help(box) + window.HarnessAbout.Text).Any(c => c is >= '가' and <= '힣') &&
                    window.HarnessAbout.Text.Contains("pc_code"), "switch, description and reason follow the display language");
            } finally { Loc.Apply(LanguageChoice.Korean); }
            File.Delete(old);
            Click(window.Refresh);
            await Wait(() => window.Refresh.IsEnabled);
            Assert(box.IsEnabled && box.IsChecked == true && (await api.Status()).Harness == true, "saved setting kept while unsupported");
            Render(window, "harness");
            // The longest state: the warning and the description both wrap at the minimum size.
            File.WriteAllText(live, "false");
            await Reread();
            Assert(window.HarnessWarning.IsVisible, "warning shown for the minimum-size render");
            Render(window, "harness-unconfirmed");
            window.Width = window.MinWidth;
            window.Height = window.MinHeight;
            await Task.Delay(120);
            var card = (FrameworkElement)window.HarnessAbout.Parent;
            Assert(window.HarnessAbout.ActualHeight > 0 && box.ActualWidth <= card.ActualWidth &&
                window.HarnessAbout.TranslatePoint(new Point(window.HarnessAbout.ActualWidth, 0), window.ServerPage).X <= window.ServerPage.ViewportWidth &&
                window.HarnessWarning.ActualHeight > 0 && window.HarnessWarning.ActualWidth <= card.ActualWidth &&
                window.HarnessWarning.TranslatePoint(new Point(window.HarnessWarning.ActualWidth, 0), window.ServerPage).X <= window.ServerPage.ViewportWidth &&
                window.ServerPage.ScrollableHeight > 0 && window.Activity.ActualHeight > 60,
                "at minimum size the harness warning and description wrap inside the card and recent activity stays reachable");
            Render(window, "harness-minimum");
            Render(window, "harness-minimum-150", 1.5);
        } finally {
            File.Delete(fail);
            File.Delete(old);
            File.Delete(live);
            window.Close();
        }
    }

    // Hold a synthetic first instance. Secondary launches exit before startup or tray access.
    static async Task CheckInstalledApp(string root)
    {
        var exe = Path.Combine(root, "Ilson.exe");
        if (!File.Exists(exe)) return;
        using var signal = new EventWaitHandle(false, EventResetMode.AutoReset, App.InstanceName, out bool first);
        if (!first) throw new Exception("An existing manager owns the session. Skipping launch.");
        foreach (var argument in new[] { "--tray", "" }) {
            using var process = Process.Start(new ProcessStartInfo(exe, argument) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetTempPath()
            })!;
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
            Assert(process.ExitCode == 0 && signal.WaitOne(0) == (argument == ""),
                argument == "" ? "installed executable signals existing manager" : "second tray launch stays hidden");
        }
    }

    static async Task Check(string[] args)
    {
        if (args.Length != 4 || !Path.GetFileName(args[3]).StartsWith("ilson checks ") ||
            Environment.GetEnvironmentVariable("NODE_TEST_CONTEXT") != "ilson-manager-check" ||
            Environment.GetEnvironmentVariable("ILSON_HOME") != Path.Combine(args[3],"ilson") ||
            args[2] is not ("--first-run" or "--connections" or "--scope" or "--revoke" or "--inventory-only" or "--wizard" or "--skills" or "--manage" or "--grants" or "--activity" or "--lifecycle" or "--language"))
            throw new Exception("Run through check.mjs");
        // The display language is per user. Checks point the store at a folder inside the fixture before anything can save,
        // so the real profile is never read or written, and the Korean checks run in Korean whatever the PC language is.
        LanguageSettings.Current = new LanguageSettings(Path.Combine(args[3], "preferences"));
        Loc.SystemCulture = System.Globalization.CultureInfo.GetCultureInfo(args[2] == "--language" ? "en-US" : "ko-KR");
        Loc.Apply(args[2] == "--language" ? LanguageChoice.System : LanguageChoice.Korean);
        var testRoot = Path.Combine(args[3], "installation");
        Directory.CreateDirectory(testRoot);
        var node = Path.Combine(testRoot, "node.exe");
        File.WriteAllBytes(node, []);
        Assert(Settings.Load(testRoot) == new Settings(node, testRoot), "installation-relative Node and CLI by default");
        var config = Path.Combine(testRoot, Settings.FileName);
        File.WriteAllText(config, JsonSerializer.Serialize(new { Node = args[0], Ilson = "ignored" }));
        Assert(Settings.Load(testRoot) == new Settings(args[0], testRoot), "optional Node override preserves product root");
        File.WriteAllText(config, JsonSerializer.Serialize(new { Node = "relative.exe" }));
        bool rejected = false;
        try { Settings.Load(testRoot); } catch (InvalidDataException) { rejected = true; }
        Assert(rejected, "reject relative Node overrides");
        Assert(LoginStartup.Entry == "Ilson Manager" && typeof(App).Assembly.GetName().Name == "Ilson",
            "dedicated manager executable and login identity");
        var dialog = new Window { Width = 780, Height = 780, MinWidth = 620, MinHeight = 600 };
        Ui.Fit(dialog, new Rect(0, 0, 1280, 690));
        Assert(dialog.Height <= 621 && dialog.MinHeight <= 560 && dialog.Width <= 1152, "windows shrink to 90% of a 150% scaled work area");
        var confirm = new ConfirmDialog("요청 차단", "대상", "요청 차단");
        Assert(confirm.Cancel.IsCancel && !confirm.Act.IsDefault && confirm.Act.Content as string == "요청 차단" &&
            confirm.Act.Style == confirm.FindResource("DangerFilled"), "confirmation names its verb and cancels by default");
        confirm.Close();
        Ui.Confirm = (_, title, body, _) => { prompts.Add(title + "\n" + body); return confirmAnswer; };
        var api = new Clients(new Settings(args[0], args[1]));
        if (args[2] == "--language") {
            await LanguageChecks.Run(api, args[3]);
            return;
        }
        if (args[2] == "--scope") {
            await CheckScope(api,args[3]);
            return;
        }
        if (args[2] == "--revoke") {
            await CheckRevocation(api);
            return;
        }
        if (args[2] == "--connections") {
            await CheckConnections(api, args[3]);
            return;
        }
        if (args[2] == "--first-run") {
            await CheckFirstRun(api);
            return;
        }
        if (args[2] == "--activity") {
            await CheckActivity(api);
            return;
        }
        if (args[2] == "--grants") {
            await CheckGrants(api, args[3]);
            return;
        }
        if (args[2] == "--manage") {
            await CheckManagement(api, args[3]);
            return;
        }
        if (args[2] == "--skills") {
            await CheckSkills(api, args[3]);
            return;
        }
        if (args[2] == "--wizard") {
            await CheckWizard(api, args[0], args[3]);
            return;
        }
        if (args[2] == "--inventory-only") {
            await CheckInstalledApp(args[1]);
            await CheckInventory(api);
            return;
        }
        Assert(!(await api.Status()).Live, "isolated server initially off");
        await CheckHarness(api);
        bool allow = false;
        var window = new MainWindow(api, (_,_) => allow) { ShowInTaskbar=false, WindowStartupLocation=WindowStartupLocation.Manual, Left=-12000, Top=-12000 };
        var key = @"Software\IlsonManagerChecks-" + Guid.NewGuid().ToString("N");
        string exe = Path.Combine(args[3], "Ilson.exe");
        File.WriteAllBytes(exe, []);
        var neverShown = new MainWindow(api);
        bool neverShownClosed = false;
        neverShown.Closed += (_, _) => neverShownClosed = true;
        await api.Logon("on");
        using (var background = new TrayController(neverShown, new LoginStartup(key, exe), api)) {
            await Wait(() => neverShown.ServerAutoStart.IsEnabled);
            Assert(neverShown.ServerAutoStart.IsChecked == true && background.ServerLoginItem.Checked,
                "startup registration visible before first window activation");
            background.ServerLoginItem.PerformClick();
            await Wait(() => neverShown.ServerAutoStart.IsEnabled && !background.ServerLoginItem.Checked);
            background.RecoveryItem.PerformClick();
            Assert(!background.RecoveryItem.Checked, "disable tray recovery");
            var launch = new ProcessStartInfo(Path.Combine(args[1], "bin", "logon.exe")) {
                CreateNoWindow = true, UseShellExecute = false,
                ArgumentList = { "--", args[0], Path.Combine(args[1], "src", "supervisor.ts"), Path.Combine(args[3],"ilson") }
            };
            using var outer = Process.Start(launch)!;
            try {
                var until = DateTime.UtcNow.AddSeconds(15);
                while (await api.Observe() == null && DateTime.UtcNow < until) await Task.Delay(100);
                var before = await api.Observe() ?? throw new Exception("No initial supervisor");
                await api.Control("stop");
                background.RecoveryItem.PerformClick();
                await Wait(() => background.RecoveryItem.Text!.EndsWith("감시 중"));
                var elapsed = Stopwatch.StartNew();
                outer.Kill();
                await outer.WaitForExitAsync();
                await Wait(() => background.RecoveryItem.Text!.EndsWith("감시 중") && elapsed.ElapsedMilliseconds > 1800);
                var after = await api.Observe() ?? throw new Exception("Recovery failed");
                var restored = await api.Status();
                Assert(before.Run != after.Run && restored.Live && restored.Paused,
                    $"hidden tray restored stopped admission after launcher loss ({elapsed.ElapsedMilliseconds} ms including status)");
                Assert((await api.Logs()).Items.Any(x => x.Event.Contains("자동 복구 시도")), "recovery log");
                elapsed.Restart();
                File.WriteAllText(Path.Combine(args[3], "ilson", "test-supervisor-exit"), "");
                await Wait(() => background.RecoveryItem.Text!.EndsWith("종료 확인 중"));
                await Wait(() => background.RecoveryItem.Text!.EndsWith("감시 중"));
                var second = await api.Observe() ?? throw new Exception("Second recovery failed");
                Assert(after.Run != second.Run && elapsed.ElapsedMilliseconds >= 3000,
                    $"repeated supervisor loss triggers backoff and recovery ({elapsed.ElapsedMilliseconds} ms)");
                await api.Recover(before.Run);
                Assert((await api.Observe())?.Run == second.Run, "stale recovery preserves current server");
                await api.Control("resume");
                await api.Control("shutdown");
                await Wait(() => background.RecoveryItem.Text!.EndsWith("대기 중"));
                Assert(!(await api.Status()).Live, "hidden tray respects explicit shutdown");
            } finally { if (!outer.HasExited) outer.Kill(); }
            background.ExitItem.PerformClick();
            Assert(neverShownClosed && background.Menu.IsDisposed, "exit before first open after login");
        }
        using var tray = new TrayController(window, new LoginStartup(key, exe), api);
        Assert(tray.ExitItem.Text == "관리 앱 종료 (서버는 계속 실행)" && tray.Menu.Items[0].Text == "일손 관리 열기" &&
            tray.RecoveryItem.Text!.StartsWith("서버 자동 복구 (이번 실행)"), "tray names what each item affects");
        try {
            Assert(!tray.LoginItem.Checked && window.AutoStart.IsChecked == false, "login startup defaults off");
            tray.LoginItem.PerformClick();
            using var reg = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(key, true)!;
            Assert((string?)reg.GetValue(LoginStartup.Entry) == $"\"{exe}\" --tray" &&
                window.AutoStart.IsChecked == true, "tray option registers quoted hidden startup");
            using (var approved = reg.CreateSubKey("Approved")) {
                approved.SetValue(LoginStartup.Entry, new byte[] {3, 0, 0, 0});
                var blocked = new LoginStartup(key, exe).Status();
                Assert(blocked.Registered && blocked.DisabledByWindows, "preserve Windows-disabled registration");
            }
            reg.DeleteSubKey("Approved");
            window.AutoStart.IsChecked = false;
            window.AutoStart.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
            Assert(!tray.LoginItem.Checked && reg.GetValue(LoginStartup.Entry) == null, "window option removes login entry");
            reg.SetValue(LoginStartup.Entry, "different executable");
            bool refused = false;
            try { new LoginStartup(key, exe).Set(false); } catch (OperatorError) { refused = true; }
            Assert(refused && (string?)reg.GetValue(LoginStartup.Entry) == "different executable", "preserve unrelated entry");
        } finally {
            Microsoft.Win32.Registry.CurrentUser.DeleteSubKey(key, false);
        }
        bool closed = false;
        window.Closed += (_, _) => closed = true;
        tray.Open();
        await Wait(() => window.Power.IsEnabled || window.Stamp.Text == "갱신 실패");
        Assert(window.State.Text == "서버 꺼짐", "offline state");
        await Wait(() => window.ServerAutoStart.IsEnabled);
        Assert(!tray.ServerLoginItem.Checked && window.ServerAutoStart.IsChecked == false, "server login defaults off");
        window.ServerAutoStart.IsChecked = true;
        window.ServerAutoStart.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
        await Wait(() => tray.ServerLoginItem.Enabled);
        Assert(tray.ServerLoginItem.Checked && !tray.LoginItem.Checked && !(await api.Status()).Live,
            "window registers server only without starting it");
        tray.ServerLoginItem.PerformClick();
        await Wait(() => window.ServerAutoStart.IsEnabled);
        Assert(window.ServerAutoStart.IsChecked == false && !(await api.Logon("status")).Registered,
            "tray removes server registration and updates window");
        await api.Logon("on");
        Click(window.Refresh);
        await Wait(() => window.ServerAutoStart.IsEnabled && window.Refresh.IsEnabled);
        Assert(tray.ServerLoginItem.Checked && window.ServerAutoStart.IsChecked == true,
            "refresh reflects external registration");
        Click(window.Switch);
        await Wait(() => window.Refresh.IsEnabled);
        Assert(window.State.Text == "서버 실행 중" && window.Power.IsEnabled, "start button and verified status");
        Assert(window.Activity.Items.Count >= 2, "log view");
        Render(window,"server");
        tray.ServerLoginItem.PerformClick();
        await Wait(() => tray.ServerLoginItem.Enabled);
        Assert(!tray.ServerLoginItem.Checked && (await api.Status()).Live, "removing server login leaves engine running");
        window.Width = window.MinWidth;
        window.Height = window.MinHeight;
        await Task.Delay(150);
        Render(window,"server-minimum");
        window.Width = 1040;
        window.Height = 750;
        window.LogFilter.SelectedIndex = 2;
        Assert(window.Activity.Items.Count == 1, "filter by tool");
        window.Close();
        Assert(!closed && !window.IsVisible && (await api.Status()).Live, "close hides to tray and keeps server running");
        tray.Menu.Items[0].PerformClick();
        await Wait(() => window.Refresh.IsEnabled);
        Assert(window.IsVisible && window.LogFilter.SelectedIndex == 2 && window.State.Text == "서버 실행 중",
            "tray menu restores server view and filter");
        window.WindowState = WindowState.Minimized;
        tray.Open();
        Assert(window.WindowState == WindowState.Normal, "open restores minimized window");
        Click(window.Switch);
        Assert((await api.Status()).Live, "cancel shutdown");
        allow = true;
        Click(window.Pause);
        await Wait(() => window.Refresh.IsEnabled);
        Assert((await api.Status()).Paused, "pause");
        Click(window.Pause);
        await Wait(() => window.Refresh.IsEnabled);
        Assert(!(await api.Status()).Paused, "resume button");
        Click(window.Switch);
        await Wait(() => window.Refresh.IsEnabled);
        Assert(!(await api.Status()).Live && window.State.Text == "서버 꺼짐", "shutdown button");
        Assert((await api.Logs()).Items.Any(x => x.Event == "서버 종료"), "standalone shutdown log");
        window.Close();
        tray.ExitItem.PerformClick();
        Assert(closed && tray.Menu.IsDisposed && !(await api.Status()).Live, "standalone tray shutdown");
    }
    [STAThread]
    public static int Main(string[] args)
    {
        var app = new App { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        app.InitializeComponent();
        app.MainWindow = new Window();
        app.Startup += async (_,_) => {
            try { await Check(args); app.Shutdown(0); }
            catch (Exception e) { Console.Error.WriteLine(e); app.Shutdown(1); }
        };
        return app.Run();
    }
}
