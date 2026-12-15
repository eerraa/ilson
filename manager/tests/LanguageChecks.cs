using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using IlsonManager;
using static Checks;

// Display language checks. They run against the seeded synthetic fixture with only reads and previews,
// use a preference folder inside the fixture, and never change the PC language or the real profile.
static class LanguageChecks
{
    static readonly Regex Hangul = new(@"[가-힣ㄱ-ㆎ]");
    // Shown as is in every language: the Korean language name in the picker and the seeded connection label.
    static readonly string[] Literal = ["한국어", "검토용"];

    static bool HasHangul(string text) => Hangul.IsMatch(Literal.Aggregate(text, (t, l) => t.Replace(l, "")));

    // Every user-facing text in a window: visual and logical trees, so collapsed pages count too.
    static List<(string Where, string Text)> Texts(Window window)
    {
        var found = new List<(string, string)>();
        var seen = new HashSet<DependencyObject>();
        void Add(DependencyObject owner, object? value, string what)
        {
            if (value is string s && s.Trim().Length > 0)
                found.Add(($"{owner.GetType().Name} {(owner as FrameworkElement)?.Name} {what}", s));
        }
        void Walk(DependencyObject node)
        {
            if (!seen.Add(node)) return;
            switch (node) {
                case TextBlock t: Add(t, t.Text, "text"); break;
                case TextBox { IsReadOnly: true } box: Add(box, box.Text, "read-only text"); break;
                case HeaderedContentControl h: Add(h, h.Header, "header"); Add(h, h.Content, "content"); break;
                case ContentControl c: Add(c, c.Content, "content"); break;
            }
            if (node is FrameworkElement fe) {
                Add(fe, fe.ToolTip, "tooltip");
                if (fe is ButtonBase or MenuItem) Add(fe, fe.Tag, "reason");
                Add(fe, AutomationProperties.GetName(fe), "accessible name");
            }
            if (node is DataGrid grid) foreach (var column in grid.Columns) Add(grid, column.Header, "column");
            if (node is Window w) Add(w, w.Title, "title");
            if (node is Visual or System.Windows.Media.Media3D.Visual3D)
                for (int i = 0; i < VisualTreeHelper.GetChildrenCount(node); i++) Walk(VisualTreeHelper.GetChild(node, i));
            foreach (var child in LogicalTreeHelper.GetChildren(node).OfType<DependencyObject>()) Walk(child);
        }
        Walk(window);
        return found;
    }

    static void NoKorean(Window window, string label)
    {
        var left = Texts(window).Where(x => HasHangul(x.Text)).Select(x => $"{x.Where}: {x.Text}").ToArray();
        foreach (var line in left) Console.WriteLine("  Korean left: " + line);
        Assert(left.Length == 0, label);
    }

    // A text is cut when a parent lays it out in less room than it needs. Scrolling areas and data cells are not cuts.
    static List<string> Clipped(Window window)
    {
        window.UpdateLayout();
        var cut = new List<string>();
        void Walk(DependencyObject node, bool data)
        {
            if (node is DataGridCell or DataGridRow) data = true;
            // Scroll bars are drawn by Windows, and column headers scroll sideways with their grid.
            if (node is ScrollBar) return;
            if (node is FrameworkElement { IsVisible: true } fe && !data && fe.ActualWidth > 0 &&
                fe is TextBlock { Text.Length: > 0 } or TextBox or ComboBox or ButtonBase) {
                var rect = new Rect(fe.RenderSize);
                for (DependencyObject? up = fe; up != null && up != window; up = VisualTreeHelper.GetParent(up)) {
                    if (up is ScrollContentPresenter or DataGridColumnHeadersPresenter) break;
                    if (up is not FrameworkElement parent || LayoutInformation.GetLayoutClip(parent) is not { } clip) continue;
                    var inParent = fe.TransformToAncestor(parent).TransformBounds(rect);
                    var bounds = clip.Bounds;
                    if (inParent.Left < bounds.Left - 1 || inParent.Top < bounds.Top - 1 ||
                        inParent.Right > bounds.Right + 1 || inParent.Bottom > bounds.Bottom + 1) {
                        var text = fe switch { TextBlock t => t.Text, ContentControl c => c.Content?.ToString(), _ => fe.Name };
                        cut.Add($"{fe.GetType().Name} {fe.Name} '{text}' {inParent} outside {bounds} of {parent.GetType().Name} {parent.Name}");
                        break;
                    }
                }
            }
            for (int i = 0; i < VisualTreeHelper.GetChildrenCount(node); i++) Walk(VisualTreeHelper.GetChild(node, i), data);
        }
        Walk(window, false);
        return cut;
    }

    static async Task FitsAtMinimum(Window window, string name)
    {
        window.Width = window.MinWidth;
        window.Height = window.MinHeight;
        await Task.Delay(150);
        var cut = Clipped(window);
        foreach (var line in cut) Console.WriteLine("  cut: " + line);
        Render(window, name);
        Assert(cut.Count == 0, $"{name}: no text cut at the minimum size");
    }

    static T Offscreen<T>(T window) where T : Window
    {
        window.ShowInTaskbar = false;
        window.WindowStartupLocation = WindowStartupLocation.Manual;
        window.Left = window.Top = -12000;
        return window;
    }

    static void Resolution()
    {
        foreach (var (culture, korean) in new[] { ("ko-KR", true), ("ko", true), ("en-US", false), ("en-GB", false),
            ("ja-JP", false), ("de-DE", false), ("zh-CN", false), ("", false) }) {
            var system = culture == "" ? CultureInfo.InvariantCulture : CultureInfo.GetCultureInfo(culture);
            Assert(Loc.Resolve(LanguageChoice.System, system) == korean && Loc.Resolve(LanguageChoice.Korean, system) &&
                !Loc.Resolve(LanguageChoice.English, system), $"system default for '{culture}' is {(korean ? "Korean" : "English")}");
        }
        // Both languages for every key, and the same access key letter in both.
        var keys = new Regex(@"_([A-Za-z0-9])");
        foreach (var (key, (ko, en)) in Loc.Table) {
            if (HasHangul(en)) throw new Exception("Korean in English text: " + key);
            var a = keys.Match(ko); var b = keys.Match(en);
            if (a.Success != b.Success || a.Success && !string.Equals(a.Groups[1].Value, b.Groups[1].Value, StringComparison.OrdinalIgnoreCase))
                throw new Exception("Access key differs between languages: " + key);
        }
        Assert(Loc.Table.Count > 300 && Loc.Table.Keys.All(k => typeof(App).Assembly.GetManifestResourceNames()
            .Any(r => r.StartsWith(Loc.Prefix))), "both languages embedded for every key, same access keys");
        var before = Loc.Choice;
        Loc.SystemCulture = CultureInfo.GetCultureInfo("ja-JP");
        Loc.Apply(LanguageChoice.System);
        Assert(!Loc.Korean && Loc.Key("app.title") == "Ilson Manager" && Loc.Culture.Name == "en-US",
            "Japanese Windows shows English");
        Assert(Ui.Items(1234) == "1,234 items" && Ui.Hours(48) == "2 days" && Ui.Hours(0.25) == "15 minutes" && Ui.Hours(1) == "1 hour",
            "English units, plurals and number grouping");
        Loc.Apply(LanguageChoice.Korean);
        Assert(Ui.Items(1234) == "1,234건" && Ui.Hours(48) == "2일" && Ui.Hours(0.25) == "15분", "Korean units unchanged");
        Loc.SystemCulture = CultureInfo.GetCultureInfo("en-US");
        Loc.Apply(before);
    }

    static void Persistence(string root)
    {
        var node = Path.Combine(root, "installation", Settings.FileName);
        var nodeBefore = File.Exists(node) ? File.ReadAllBytes(node) : null;
        var dir = Path.Combine(root, "language-store");
        var store = new LanguageSettings(dir);
        Assert(store.Load() == LanguageChoice.System && !store.Damaged && !Directory.Exists(dir), "no file means system default, nothing created");
        store.Save(LanguageChoice.English);
        Assert(new LanguageSettings(dir).Load() == LanguageChoice.English &&
            JsonDocument.Parse(File.ReadAllText(store.File)).RootElement.GetProperty("language").GetString() == "en",
            "manual choice survives a restart");
        File.WriteAllText(store.File, """{"language":"ko","window":{"width":900},"note":"kept"}""");
        store.Save(LanguageChoice.System);
        var kept = JsonDocument.Parse(File.ReadAllText(store.File)).RootElement;
        Assert(kept.GetProperty("language").GetString() == "system" && kept.GetProperty("window").GetProperty("width").GetInt32() == 900 &&
            kept.GetProperty("note").GetString() == "kept" && new LanguageSettings(dir).Load() == LanguageChoice.System,
            "returning to system default keeps unknown settings");
        foreach (var bad in new[] { "{not json", "[]", """{"language":"fr"}""", """{"language":3}""", "" }) {
            File.WriteAllText(store.File, bad);
            var damaged = new LanguageSettings(dir);
            Assert(damaged.Load() == LanguageChoice.System && damaged.Damaged, $"damaged file '{bad}' falls back to system default");
            damaged.Save(LanguageChoice.English);
            Assert(File.ReadAllText(store.File + ".damaged") == bad && damaged.Load() == LanguageChoice.English && !damaged.Damaged,
                "preserve the original bytes even for a valid JSON object with an invalid language");
        }
        File.WriteAllText(store.File, "{not json");
        store.Save(LanguageChoice.Korean);
        Assert(File.ReadAllText(store.File + ".damaged") == "{not json" && new LanguageSettings(dir).Load() == LanguageChoice.Korean,
            "damaged file is kept aside before it is replaced");
        Assert(Directory.GetFiles(dir, "*.tmp").Length == 0 && Directory.GetFiles(dir, ".*").Length == 0, "no temporary files left");
        // A folder name that is a file: saving fails safely, nothing is half written, and the message is bilingual.
        var blocked = Path.Combine(root, "blocked-store");
        File.WriteAllText(blocked, "not a folder");
        OperatorError? failure = null;
        try { new LanguageSettings(blocked).Save(LanguageChoice.English); } catch (OperatorError e) { failure = e; }
        Loc.Apply(LanguageChoice.Korean);
        var korean = failure?.Message;
        Loc.Apply(LanguageChoice.English);
        Assert(failure != null && korean!.Contains("저장하지 못했습니다") && failure.Message.StartsWith("Could not save") &&
            File.ReadAllText(blocked) == "not a folder", "save failure is reported in either language and changes nothing");
        // A read-only file also fails without losing the previous choice.
        File.SetAttributes(store.File, FileAttributes.ReadOnly);
        failure = null;
        try { store.Save(LanguageChoice.English); } catch (OperatorError e) { failure = e; }
        File.SetAttributes(store.File, FileAttributes.Normal);
        Assert(failure != null && new LanguageSettings(dir).Load() == LanguageChoice.Korean &&
            Directory.GetFiles(dir, ".*").Length == 0, "read-only preference keeps the previous choice and leaves no temporary file");
        // The default location follows LOCALAPPDATA of this process only.
        var local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        try {
            Environment.SetEnvironmentVariable("LOCALAPPDATA", Path.Combine(root, "local"));
            Assert(LanguageSettings.ForUser().File == Path.Combine(root, "local", "Ilson", LanguageSettings.FileName),
                "per-user file in %LOCALAPPDATA%\\Ilson");
            Environment.SetEnvironmentVariable("LOCALAPPDATA", "relative");
            Assert(LanguageSettings.ForUser().Directory != Path.Combine("relative", "Ilson"), "relative LOCALAPPDATA is not used");
        } finally { Environment.SetEnvironmentVariable("LOCALAPPDATA", local); }
        var nodeAfter = File.Exists(node) ? File.ReadAllBytes(node) : null;
        Assert(nodeBefore == null ? nodeAfter == null : nodeAfter != null && nodeBefore.SequenceEqual(nodeAfter),
            "Node override file untouched");
    }

    // Existence and time only, to show the checks leave the real per-user file alone. Its content is never read.
    static (bool, DateTime) Real()
    {
        var file = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Ilson", LanguageSettings.FileName);
        return File.Exists(file) ? (true, File.GetLastWriteTimeUtc(file)) : (false, default);
    }

    internal static async Task Run(Clients api, string root)
    {
        var real = Real();
        Resolution();
        Persistence(root);
        var store = LanguageSettings.Current;
        Assert(store.Directory.StartsWith(root) && !File.Exists(store.File), "checks use a fixture preference store");

        // Windows in English: everything in English, then switched live to Korean and back to the system default.
        Loc.SystemCulture = CultureInfo.GetCultureInfo("en-US");
        Loc.Apply(LanguageChoice.System);
        var statusBefore = await api.Status();
        var window = Offscreen(new MainWindow(api));
        var key = @"Software\IlsonManagerChecks-" + Guid.NewGuid().ToString("N");
        var exe = Path.Combine(root, "Ilson.exe");
        File.WriteAllBytes(exe, []);
        using var tray = new TrayController(window, new LoginStartup(key, exe), api);
        tray.RecoveryItem.Checked = false;
        window.Show();
        try {
            await Wait(() => window.Refresh.IsEnabled && window.State.Text == "Server off");
            await Wait(() => window.ServerAutoStart.IsEnabled);
            Assert((string)((ComboBoxItem)window.LanguagePicker.SelectedItem).Tag == "system" &&
                window.FontFamily.Source.StartsWith("Segoe UI"), "English Windows starts in English with the system default selected");
            Assert(tray.Menu.Items[0].Text == "Open Ilson Manager" && tray.ExitItem.Text == "Exit the manager (the server keeps running)" &&
                tray.RecoveryItem.Text == "Recover the server automatically (this session)" && tray.NotifyText == "Ilson Manager" &&
                tray.ServerLoginItem.Text == "Start the server at sign-in" && window.ServerAutoStart.Content as string == "Start the server at sign-in",
                "tray and startup options in English");
            NoKorean(window, "server page in English");
            Render(window, "en-server");
            await FitsAtMinimum(window, "en-server-minimum");
            window.Width = 1080; window.Height = 760;
            Click(window.AccessTab);
            await Wait(() => window.Refresh.IsEnabled);
            window.Connections.SelectedIndex = 1;
            await Wait(() => window.Refresh.IsEnabled && window.Grants.Items.Count > 0);
            Assert(window.Ceiling.Text.Contains("All commands") && window.Grants.Items.Cast<AccessGrant>().First().StatusText == "In use" &&
                window.Catalogs.Items.Cast<ToolRegistration>().Any(t => t.Agents == "Not granted"), "access page in English from state codes");
            NoKorean(window, "access page in English, Korean user label shown as is");
            Render(window, "en-access");
            await FitsAtMinimum(window, "en-access-minimum");
            window.Width = 1080; window.Height = 760;
            Click(window.AuditTab);
            await Wait(() => window.Refresh.IsEnabled);
            NoKorean(window, "activity page in English");
            Render(window, "en-activity");
            await FitsAtMinimum(window, "en-activity-minimum");
            window.Width = 1080; window.Height = 760;
            Click(window.AccessTab);
            await Wait(() => window.Refresh.IsEnabled);
            window.Connections.SelectedIndex = 1;
            await Wait(() => window.Refresh.IsEnabled && window.Grants.Items.Count > 0);
            window.Grants.SelectedIndex = 1;
            var selected = (window.Connections.SelectedItem as AccessConnection)?.Key;
            var grant = (window.Grants.SelectedItem as AccessGrant)?.Agent;

            // Live switch to Korean: no reload, same selection, saved for this user.
            window.LanguagePicker.SelectedItem = window.LanguagePicker.Items.OfType<ComboBoxItem>().First(i => (string)i.Tag == "ko");
            Assert(Loc.Korean && window.AccessTab.Content as string == "연결과 권한" &&
                window.Grants.Items.Cast<AccessGrant>().First().StatusText == "사용 중" &&
                (window.Connections.SelectedItem as AccessConnection)?.Key == selected && (window.Grants.SelectedItem as AccessGrant)?.Agent == grant &&
                window.Refresh.IsEnabled && window.FontFamily.Source == "Malgun Gothic", "switches to Korean at once, keeping the selection");
            Assert(tray.Menu.Items[0].Text == "일손 관리 열기" && tray.ExitItem.Text == "관리 앱 종료 (서버는 계속 실행)" &&
                tray.RecoveryItem.Text == "서버 자동 복구 (이번 실행)" && tray.ServerLoginItem.Text == "로그인하면 서버 시작" &&
                window.ServerAutoStart.Content as string == "로그인하면 서버 시작", "tray follows the switch");
            Assert(new LanguageSettings(store.Directory).Load() == LanguageChoice.Korean, "Korean choice saved");
            Render(window, "ko-access-after-switch");
            Click(window.AuditTab);
            await Wait(() => window.Refresh.IsEnabled);
            Click(window.AccessTab);
            await Wait(() => window.Refresh.IsEnabled);

            // Back to the system default: English again on English Windows, saved as "system".
            window.LanguagePicker.SelectedItem = window.LanguagePicker.Items.OfType<ComboBoxItem>().First(i => (string)i.Tag == "system");
            Assert(!Loc.Korean && Loc.Choice == LanguageChoice.System && window.AccessTab.Content as string == "Access" &&
                tray.Menu.Items[0].Text == "Open Ilson Manager", "system default returns to English");
            Assert(new LanguageSettings(store.Directory).Load() == LanguageChoice.System, "system default saved");
            NoKorean(window, "access page after switching back");
            var statusAfter = await api.Status();
            Assert(statusAfter.Live == statusBefore.Live && statusAfter.Paused == statusBefore.Paused, "switching language leaves the server alone");

            // A failed save still switches for this run and says so.
            var saved = LanguageSettings.Current;
            var blocked = Path.Combine(root, "blocked-current");
            File.WriteAllText(blocked, "");
            LanguageSettings.Current = new LanguageSettings(blocked);
            window.LanguagePicker.SelectedItem = window.LanguagePicker.Items.OfType<ComboBoxItem>().First(i => (string)i.Tag == "ko");
            Assert(Loc.Korean && window.Notice.Text.Contains("이번 실행에만 적용"), "failed save applies for this run and says so");
            LanguageSettings.Current = saved;
            window.LanguagePicker.SelectedItem = window.LanguagePicker.Items.OfType<ComboBoxItem>().First(i => (string)i.Tag == "en");
            Assert(!Loc.Korean && Loc.Choice == LanguageChoice.English && new LanguageSettings(store.Directory).Load() == LanguageChoice.English,
                "explicit English saved");

            // Korean Windows with an explicit English choice stays English; with the system default it shows Korean.
            Loc.SystemCulture = CultureInfo.GetCultureInfo("ko-KR");
            Loc.Apply(new LanguageSettings(store.Directory).Load());
            Assert(!Loc.Korean, "manual English kept on Korean Windows after restart");
            Loc.Apply(LanguageChoice.System);
            Assert(Loc.Korean && tray.Menu.Items[0].Text == "일손 관리 열기", "system default on Korean Windows is Korean");
            Loc.SystemCulture = CultureInfo.GetCultureInfo("en-US");
            Loc.Apply(LanguageChoice.English);

            // Exercise the same dialogs in both languages, including the replacement review.
            var details = AccessConnection.ParseDetails(await api.Connection("inspect", new { action = "details", key = selected }));
            var active = details.Grants.First(g => g.Code == "issued" && !g.Masked);
            Window[] Dialogs() => [
                new ConnectionManager(api, ConnectionMode.Enroll), new ConnectionManager(api, ConnectionMode.Address),
                new ConnectionManager(api, ConnectionMode.Scope, selected), new ConnectionDetails(api, selected!),
                new ConnectionDetails(api, selected!, true), new GrantManager(api, details), new GrantManager(api, details, active),
                new GrantAction(api, details, active, "renew"), new GrantAction(api, details, active, "end"),
                new CatalogManager(api, details, "add"), new CatalogManager(api, details, "replace"), new CatalogManager(api, details, "remove"),
                new CatalogWizard(api, details), new CatalogWizard(api, details, skills: true),
                new ConfirmDialog(Loc.T("요청 차단", "Block requests"), Loc.T("다시 받을 때까지 요청을 거부합니다.",
                    "Calls are refused until requests are accepted again."), Loc.T("요청 차단", "Block requests")),
            ];
            string[] names = ["enroll", "address", "scope", "details", "revoke", "grant", "change", "renew", "retire",
                "catalog-add", "catalog-replace", "catalog-remove", "wizard-mcp", "wizard-skills", "confirm"];
            foreach (var choice in new[] { LanguageChoice.English, LanguageChoice.Korean }) {
                Loc.Apply(choice);
                var dialogs = Dialogs();
                for (int i = 0; i < dialogs.Length; i++) {
                    var name = (Loc.Korean ? "ko-" : "en-") + names[i];
                    var dialog = Offscreen(dialogs[i]);
                    dialog.Owner = window;
                    dialog.Show();
                    await Task.Delay(400);
                    await Wait(() => dialog.IsLoaded && dialog.FindName("Dismiss") is not Button { IsEnabled: false });
                    if (!Loc.Korean) NoKorean(dialog, $"{names[i]} dialog in English");
                    Render(dialog, name);
                    await FitsAtMinimum(dialog, name + "-minimum");
                    if (names[i] == "change" && dialog is GrantManager change) {
                        await Wait(() => change.Next.IsEnabled);
                        Click(change.Next);
                        await Wait(() => change.Next.IsEnabled);
                        Assert(change.Review.IsVisible && change.Confirmed.IsChecked != true,
                            name + " previews a replacement without approving it: " + change.Feedback.Text);
                        if (!Loc.Korean) NoKorean(dialog, "replacement review in English");
                        change.Review.ScrollToBottom();
                        await FitsAtMinimum(dialog, name + "-review-minimum");
                    }
                    dialog.Close();
                }
            }
            Loc.Apply(LanguageChoice.English);
        } finally {
            Microsoft.Win32.Registry.CurrentUser.DeleteSubKeyTree(key, false);
            tray.ExitItem.PerformClick();
        }
        Assert(Real() == real, "real per-user preference file not touched");
    }
}
