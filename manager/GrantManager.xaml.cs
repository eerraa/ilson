using Microsoft.Win32;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;

namespace IlsonManager;

internal sealed class GrantChoice(string label, bool catalog)
{
    public string Label { get; } = label;
    public bool Catalog { get; } = catalog;
    public string Caption => (Catalog ? Loc.T("카탈로그   ·   ", "Catalog   ·   ") : Loc.T("프로그램   ·   ", "Program   ·   ")) + Label;
    public bool Include { get; set; }
}

// What a lookup after an unclear apply shows. Unknown never means "not applied".
internal enum GrantOutcome { Applied, NotApplied, Unknown }

// Grant (add) or change (atomic replacement under a new id). Review and apply stay separate.
public partial class GrantManager : Window
{
    private readonly Clients api;
    private AccessConnection connection;
    private readonly AccessGrant? existing;
    private readonly string? presetCatalog;
    private string? folder, suggestion, outside, scopeRevision, scopeBaseline;
    private Dictionary<string, object>? reviewed, unresolved;
    // Exactly what the server reviewed: the folder and the names it will grant.
    private (string Folder, string[] Catalogs, string[] Programs)? reviewedScope;
    // Items the owner asked for that the latest scope cannot include. Shown until the owner reviews again.
    private string[]? dropped;
    private bool busy, done, dirty, initializedChoices, expandedScope;
    internal string? Issued { get; private set; }
    private string ReviewLabel => existing == null ? Loc.Key("grant.review") : Loc.T("변경 검토", "Review changes");

    internal GrantManager(Clients api, AccessConnection connection, AccessGrant? existing = null,
        string? folder = null, string? catalog = null)
    {
        if (!connection.Active || (existing != null && (existing.Masked || existing.Code is "ended" ||
            !connection.Grants.Contains(existing)))) throw new ArgumentException();
        this.api = api;
        this.connection = connection;
        this.existing = existing;
        this.folder = folder;
        presetCatalog = catalog;
        InitializeComponent();
        Ui.Fit(this);
        Title = existing == null ? Loc.Key("grant.title") : Loc.T($"권한 변경 · {existing.Agent}", $"Change grant · {existing.Agent}");
        Target.Text = $"{connection.Label}   ·   {connection.Key}";
        Limit.Text = Loc.T("허용 범위(상한)   ·   ", "Scope (upper limit)   ·   ") + connection.Summary;
        if (existing != null) {
            ChangeNote.Visibility = Visibility.Visible;
            ChangeText.Text = Loc.T($"일손은 권한 내용을 직접 고칠 수 없습니다. {existing.Agent}를 회수하고 새 ID로 다시 부여합니다. " +
                    "두 동작은 한 번에 적용되며 하나라도 실패하면 둘 다 취소되어 기존 권한이 그대로 남습니다.",
                $"Ilson cannot edit a grant in place. It retires {existing.Agent} and grants again under a new ID. " +
                    "Both steps apply together; if either fails, both are cancelled and the existing grant stays.");
            Next.Content = Loc.T("변경 검토", "Review changes");
            Agent.Text = Ui.NextId(existing.Agent, Used());
            this.folder ??= existing.Folder;
            (existing.CommandsCode switch { "all" => PresetAll, "named" => PresetNamed, _ => existing.Write ? PresetWrite : PresetRead })
                .IsChecked = true;
            NamedWrite.IsChecked = existing.Write;
        }
        // Granting a registered catalog starts with named programs so the catalog is part of the review.
        // An ordinary new grant keeps read-only as its default.
        else (catalog != null ? PresetNamed : PresetRead).IsChecked = true;
        Say(Loc.T("검토 후 동의해야 적용됩니다.", "Applies only after you review and agree."));
        Closing += (_, e) => {
            if (busy) e.Cancel = true;
            else if (dirty && !done && unresolved == null && !Ui.Confirm(this, Loc.T("작성 중인 내용 버리기", "Discard this draft"),
                Loc.T("작성 중인 권한은 적용되지 않습니다.", "The grant you are writing will not be applied.") +
                    (expandedScope ? Loc.T(" 이미 추가한 허용 폴더는 유지됩니다.", " Folders already added to the scope stay.") : ""),
                Loc.Key("common.close"))) e.Cancel = true;
        };
        Loaded += async (_, _) => await LoadFolders();
    }

    private HashSet<string> Used() => connection.Grants.Select(g => g.Agent).Where(a => a != "—").ToHashSet();
    private void Say(string text, bool error = false) => Ui.Say(Feedback, text, error);
    private static string ApplyAfterReview => Loc.T("검토 후 동의해야 적용됩니다.", "Applies only after you review and agree.");

    private async Task LoadFolders(string? select = null)
    {
        busy = true;
        Pages.IsEnabled = Next.IsEnabled = false;
        Say(Loc.T("허용 폴더를 확인하고 있습니다.", "Checking the allowed folders."));
        try {
            var info = await api.Connection("inspect", new { action = "details", key = connection.Key });
            var row = AccessConnection.ParseDetails(info);
            if (!row.Active || row.Key != connection.Key || row.Label != connection.Label ||
                (existing != null && !row.Grants.Any(g => g.Agent == existing.Agent && g.Code != "ended")))
                throw new InvalidOperationException();
            var wanted = Wanted();
            scopeBaseline = info.GetProperty("baseline").GetString();
            connection = row;
            Limit.Text = Loc.T("허용 범위(상한)   ·   ", "Scope (upper limit)   ·   ") + row.Summary;
            if (existing != null) folder ??= row.Grants.First(g => g.Agent == existing.Agent).Folder;
            if (select != null) folder = select;
            var outsideFolder = ShowRoots();
            var notes = ShowPresets();
            // Never drop a requested catalog or program silently: name it and make the owner look again.
            var kept = Wanted();
            var lost = wanted.Where(x => !kept.Contains(x)).Select(x => x.Label).Distinct().ToArray();
            if (lost.Length > 0) {
                dropped = lost;
                notes.Add(DroppedText);
            }
            Next.IsEnabled = row.HasFolders;
            if (!row.HasFolders) Say(Ui.NoFolders, true);
            else if (notes.Count > 0) Say(string.Join("\n", notes), true);
            else if (outsideFolder == null) Say(ApplyAfterReview);
        } catch (Exception e) {
            Say(e is OperatorError ? e.Message : Loc.T("허용 범위를 확인할 수 없습니다. 창을 닫고 연결 목록을 새로고침하세요.",
                "The scope cannot be read. Close this window and refresh the connection list."), true);
        } finally {
            busy = false;
            Pages.IsEnabled = true;
        }
        AgentChanged(this, null);
    }

    private string DroppedText => Loc.T(
        $"다음 항목은 등록이 없어졌거나 지금 선택한 권한에서 쓸 수 없어 빠졌습니다: {string.Join(", ", dropped ?? [])}. 선택을 확인한 뒤 다시 검토하세요.",
        $"These items were left out because their registration is gone or the chosen access cannot include them: {string.Join(", ", dropped ?? [])}. Check the selection, then review again.");

    // The catalogs and programs this draft asks for. Before the first scope read, the current grant's or the preset catalog.
    private HashSet<(string Label, bool Catalog)> Wanted()
    {
        if (!initializedChoices) {
            var wanted = new HashSet<(string, bool)>();
            var known = existing == null ? null : connection.Grants.FirstOrDefault(g => g.Agent == existing.Agent) ?? existing;
            if (known != null) {
                foreach (var label in known.CatalogNames.Split(", ", StringSplitOptions.RemoveEmptyEntries)) wanted.Add((label, true));
                foreach (var label in known.ProgramNames.Split(", ", StringSplitOptions.RemoveEmptyEntries)) wanted.Add((label, false));
            }
            if (presetCatalog != null) wanted.Add((presetCatalog, true));
            return wanted;
        }
        return Mode == "none" ? [] : (Choices.ItemsSource as GrantChoice[] ?? []).Where(x => x.Include).Select(x => (x.Label, x.Catalog)).ToHashSet();
    }

    // Returns a folder that is no longer inside the scope. It is shown, never selected.
    private string? ShowRoots()
    {
        Roots.Children.Clear();
        var options = connection.Folders.ToList();
        string? outsideFolder = null;
        if (folder != null && !options.Any(p => string.Equals(Path(p), Path(folder), StringComparison.OrdinalIgnoreCase))) {
            if (connection.Folders.Any(r => Ui.Within(r, folder))) options.Add(folder);
            else {
                outsideFolder = folder;
                folder = null;
            }
        }
        foreach (var path in options) {
            var root = connection.Folders.Contains(path);
            var option = new RadioButton {
                GroupName = "Root", Margin = new Thickness(0, 3, 0, 3), Tag = path, VerticalContentAlignment = VerticalAlignment.Center,
                Content = new TextBlock { Text = root ? path : path + Loc.T("   (하위 폴더)", "   (subfolder)"), TextWrapping = TextWrapping.Wrap },
                IsChecked = folder != null && string.Equals(path, folder, StringComparison.OrdinalIgnoreCase),
            };
            System.Windows.Automation.AutomationProperties.SetName(option, path);
            option.Checked += (_, _) => Pick(path);
            Roots.Children.Add(option);
        }
        ShowFolder();
        if (outsideFolder != null) ShowOutside(outsideFolder);
        return outsideFolder;
    }

    private void ShowOutside(string path)
    {
        suggestion = path;
        OutsideText.Text = Loc.T($"허용 범위 밖입니다: {path}\n이 연결의 허용 범위에 먼저 추가해야 줄 수 있습니다.",
            $"Outside the scope: {path}\nAdd it to this connection's scope first to grant it.");
        Suggest.Content = Loc.T("허용 범위에 추가…", "Add to scope…");
        Suggest.Visibility = Visibility.Visible;
        OutsideBar.Visibility = Visibility.Visible;
        Say(Loc.T("허용 범위 밖입니다.", "Outside the scope."), true);
    }

    internal RadioButton[] RootOptions => Roots.Children.OfType<RadioButton>().ToArray();

    private void Pick(string path)
    {
        folder = path;
        dirty = true;
        OutsideBar.Visibility = Visibility.Collapsed;
        ShowFolder();
    }

    private void ShowFolder() => FolderNote.Text = folder == null ? Loc.Key("grant.folder.none") :
        Loc.T($"{folder} — 이 폴더와 모든 하위 폴더", $"{folder} — this folder and all its subfolders");

    private void PickSubClick(object sender, RoutedEventArgs e)
    {
        var start = folder ?? connection.Folders.FirstOrDefault();
        var dialog = new OpenFolderDialog { Title = Loc.T("허용 폴더 아래에서 폴더 하나 선택", "Choose one folder inside an allowed folder"),
            Multiselect = true, InitialDirectory = start ?? "" };
        if (dialog.ShowDialog(this) == true) ChooseFolders(dialog.FolderNames);
    }

    private void PickOutsideClick(object sender, RoutedEventArgs e)
    {
        var dialog = new OpenFolderDialog { Title = Loc.T("허용 범위에 추가할 폴더 선택", "Choose a folder to add to the scope") };
        if (dialog.ShowDialog(this) == true) _ = AddOutside(dialog.FolderName);
    }

    // One id, one folder. The app checks the allowed prefix before any server call.
    internal void ChooseFolders(IReadOnlyList<string> paths)
    {
        if (paths.Count == 0 || busy || reviewed != null) return;
        dirty = true;
        if (paths.Count > 1) {
            folder = null;
            ShowRoots();
            suggestion = Ui.CommonParent(paths);
            var inside = suggestion != null && connection.Folders.Any(r => Ui.Within(r, suggestion));
            OutsideText.Text = inside ?
                Loc.T("작업자 ID 하나에는 폴더 하나만 줄 수 있습니다. 두 폴더를 모두 주려면 공통 상위 폴더를 선택하거나 폴더마다 작업자 ID를 따로 만드세요.",
                    "One agent ID can have only one folder. To give both folders, choose their common parent folder or make a separate agent ID for each folder.") :
                Loc.T("작업자 ID 하나에는 폴더 하나만 줄 수 있습니다. 두 폴더를 모두 주려면 공통 상위 폴더를 허용 범위에 추가해 선택하거나 폴더마다 작업자 ID를 따로 만드세요.",
                    "One agent ID can have only one folder. To give both folders, add their common parent folder to the scope and choose it, or make a separate agent ID for each folder.");
            Suggest.Content = suggestion == null ? "" : inside ? Loc.T($"공통 상위 폴더 {suggestion} 선택", $"Choose the common parent folder {suggestion}") :
                Loc.T($"공통 상위 폴더 {suggestion} 추가…", $"Add the common parent folder {suggestion}…");
            Suggest.Visibility = suggestion == null ? Visibility.Collapsed : Visibility.Visible;
            OutsideBar.Visibility = Visibility.Visible;
            Say(Loc.T("폴더를 하나만 선택하세요.", "Choose only one folder."), true);
            return;
        }
        var path = paths[0];
        if (connection.Folders.Any(r => Ui.Within(r, path))) {
            folder = connection.Folders.FirstOrDefault(r => string.Equals(Path(r), Path(path), StringComparison.OrdinalIgnoreCase)) ?? path;
            ShowRoots();
            OutsideBar.Visibility = Visibility.Collapsed;
            Say(ApplyAfterReview);
            return;
        }
        folder = null;
        ShowRoots();
        ShowOutside(path);
    }
    private static string Path(string p) => System.IO.Path.TrimEndingDirectorySeparator(p);

    private async void SuggestClick(object sender, RoutedEventArgs e)
    {
        if (suggestion == null) return;
        if (connection.Folders.Any(r => Ui.Within(r, suggestion))) ChooseFolders([suggestion]);
        else await AddOutside(suggestion);
    }

    // A separate, reviewed ceiling change. It never widens any existing grant.
    internal async Task AddOutside(string path)
    {
        if (busy || reviewed != null || scopeBaseline == null) return;
        busy = true;
        Next.IsEnabled = false;
        Say(Loc.T("허용 범위 추가를 검토하는 중…", "Reviewing the scope addition…"));
        try {
            var plan = await api.Connection("preview", new Dictionary<string, object> {
                ["action"] = "scope", ["key"] = connection.Key, ["baseline"] = scopeBaseline,
                ["folders"] = connection.Folders.Append(path).ToArray(), ["write"] = connection.AllowWrite,
                ["commands"] = connection.CommandsCode,
            });
            var added = plan.GetProperty("added").EnumerateArray().Select(p => p.GetString()!).ToArray();
            if (plan.GetProperty("affected").GetArrayLength() != 0 || added.Length != 1)
                throw new OperatorError("이 변경은 다른 권한에 영향을 줍니다. 허용 범위 탭에서 검토하세요.",
                    "This change affects other grants. Review it on the Scope tab.");
            outside = added[0];
            scopeRevision = plan.GetProperty("revision").GetString();
            ScopeText.Text = Loc.T($"추가할 폴더   {outside}\n종료되는 권한   0건   ·   다른 작업자 권한은 늘지 않습니다.\n" +
                    "이 변경은 지금 별도로 적용됩니다. 이후 권한 부여를 취소해도 허용 범위는 남습니다.",
                $"Folder to add   {outside}\nGrants that end   0   ·   Other agent grants are not widened.\n" +
                    "This change applies now, on its own. The scope stays even if you then cancel the grant.");
            ScopeConfirm.IsChecked = false;
            ScopePanel.Visibility = Visibility.Visible;
            OutsideBar.Visibility = Visibility.Collapsed;
            Say(Loc.T("허용 범위 추가를 확인하세요. 아직 적용되지 않았습니다.", "Confirm the scope addition. Nothing has been applied yet."));
            ScopePanel.BringIntoView();
        } catch (Exception ex) {
            Say(ex is OperatorError ? ex.Message : Loc.T("허용 범위 추가를 검토할 수 없습니다.", "The scope addition cannot be reviewed."), true);
        } finally {
            busy = false;
            Next.IsEnabled = connection.HasFolders;
        }
    }

    private void ScopeCancelClick(object sender, RoutedEventArgs e)
    {
        ScopePanel.Visibility = Visibility.Collapsed;
        outside = scopeRevision = null;
        Say(Loc.T("허용 범위는 바뀌지 않았습니다.", "The scope did not change."));
    }

    private async void ScopeApplyClick(object sender, RoutedEventArgs e)
    {
        if (busy || scopeRevision == null || outside == null) return;
        if (ScopeConfirm.IsChecked != true) { Say(Loc.T("확인란을 선택해야 허용 범위에 추가됩니다.", "Select the check box to add it to the scope."), true); return; }
        busy = true;
        Next.IsEnabled = false;
        var target = outside;
        try {
            var result = await api.Connection("apply", new Dictionary<string, object> {
                ["action"] = "scope", ["key"] = connection.Key, ["baseline"] = scopeBaseline!,
                ["folders"] = connection.Folders.Append(target).ToArray(), ["write"] = connection.AllowWrite,
                ["commands"] = connection.CommandsCode, ["revision"] = scopeRevision,
            });
            if (!result.GetProperty("applied").GetBoolean()) throw new JsonException();
        } catch (Exception ex) {
            busy = false;
            Next.IsEnabled = true;
            ScopePanel.Visibility = Visibility.Collapsed;
            outside = scopeRevision = null;
            Say(ex is OperatorError ? ex.Message : Loc.T("허용 범위 추가 결과를 확인할 수 없습니다. 목록을 새로고침하세요.",
                "The result of the scope addition cannot be confirmed. Refresh the list."), true);
            return;
        }
        ScopePanel.Visibility = Visibility.Collapsed;
        outside = scopeRevision = null;
        expandedScope = true;
        busy = false;
        await LoadFolders(target);
        Say(Loc.T($"허용 범위에 추가했습니다: {target}. 권한은 아직 부여되지 않았습니다.",
            $"Added to the scope: {target}. No access has been granted yet."));
    }

    private string Mode => PresetAll.IsChecked == true ? "all" : PresetNamed.IsChecked == true ? "named" : "none";
    private bool Writes => PresetWrite.IsChecked == true || PresetAll.IsChecked == true || (PresetNamed.IsChecked == true && NamedWrite.IsChecked == true);
    private double Longest => Writes || Mode != "none" ? 72 : 8760;

    // Returns what the latest scope changed in the draft, for the owner to read.
    private List<string> ShowPresets()
    {
        var notes = new List<string>();
        void Off(RadioButton option, TextBlock note, string? why)
        {
            Ui.Reason(option, why == null, why);
            note.Text = why ?? "";
            note.Visibility = why == null ? Visibility.Collapsed : Visibility.Visible;
            if (why != null && option.IsChecked == true) {
                PresetRead.IsChecked = true;
                var name = System.Windows.Automation.AutomationProperties.GetName(option);
                notes.Add(Loc.T($"‘{name}’ 권한을 쓸 수 없어 읽기 전용으로 바꿨습니다. {why}", $"“{name}” cannot be used, so read-only access was chosen instead. {why}"));
            }
        }
        var choices = connection.Catalogs.Concat(connection.Named).Any(x => x.Label != "—");
        var writeOff = Loc.T("연결 허용 범위에서 파일 쓰기가 꺼져 있습니다.", "File writing is turned off in the connection's scope.");
        Off(PresetWrite, WriteOff, connection.AllowWrite ? null : writeOff + Loc.T(" 허용 범위 탭에서 바꿀 수 있습니다.", " It can be changed on the Scope tab."));
        Off(PresetNamed, NamedOff, connection.CommandsCode == "none" ? Ui.NoCommands :
            !choices ? Loc.T("이 연결에 등록된 카탈로그나 프로그램이 없습니다.", "No catalogs or programs are registered on this connection.") : null);
        Off(PresetAll, AllOff, !connection.AllowAll ? Loc.T("연결 허용 범위에서 전체 명령이 꺼져 있습니다.", "All commands is turned off in the connection's scope.") :
            !connection.AllowWrite ? Loc.T("전체 명령에는 허용 범위의 파일 쓰기가 필요합니다.", "All commands requires file writing in the scope.") : null);
        Ui.Reason(NamedWrite, connection.AllowWrite, writeOff);
        // A disabled check box must not keep asking for writing that the scope no longer allows.
        if (!connection.AllowWrite && NamedWrite.IsChecked == true) {
            NamedWrite.IsChecked = false;
            if (PresetNamed.IsChecked == true)
                notes.Add(Loc.T("허용 범위에서 파일 쓰기가 꺼져 ‘파일 쓰기도 허용’ 선택을 해제했습니다.",
                    "File writing is turned off in the scope, so “Also allow file writing” was cleared."));
        }
        PresetChanged(this, new RoutedEventArgs());
        return notes;
    }

    private void PresetChanged(object sender, RoutedEventArgs e)
    {
        if (!IsInitialized || Choices == null) return;
        if (e.Source != null && IsLoaded) dirty = true;
        var mode = Mode;
        Selection.Visibility = mode == "none" ? Visibility.Collapsed : Visibility.Visible;
        NamedWrite.Visibility = mode == "named" ? Visibility.Visible : Visibility.Collapsed;
        var previous = (Choices.ItemsSource as GrantChoice[] ?? []).Where(x => x.Include).Select(x => (x.Label, x.Catalog)).ToHashSet();
        var known = existing == null ? null : connection.Grants.FirstOrDefault(g => g.Agent == existing.Agent) ?? existing;
        if (!initializedChoices && known != null) {
            foreach (var label in known.CatalogNames.Split(", ", StringSplitOptions.RemoveEmptyEntries)) previous.Add((label, true));
            foreach (var label in known.ProgramNames.Split(", ", StringSplitOptions.RemoveEmptyEntries)) previous.Add((label, false));
        }
        if (!initializedChoices && presetCatalog != null) previous.Add((presetCatalog, true));
        if (IsLoaded && scopeBaseline != null) initializedChoices = true;
        var choices = connection.Catalogs.Select(x => new GrantChoice(x.Label, true));
        if (mode == "named") choices = choices.Concat(connection.Named.Select(x => new GrantChoice(x.Label, false)));
        var list = choices.Where(x => x.Label != "—").ToArray();
        foreach (var choice in list) choice.Include = previous.Contains((choice.Label, choice.Catalog));
        Choices.ItemsSource = list;
        PickHint.Text = list.Length == 0 ? Loc.T("선택 가능한 등록 항목이 없습니다.", "No registered items can be chosen.") :
            mode == "all" ? Loc.T("검색에 추가할 카탈로그 (선택 사항). 전체 명령을 제한하지 않습니다.",
                "Catalogs to add to search (optional). They do not limit all commands.") :
            Loc.T("허용할 카탈로그와 프로그램을 하나 이상 선택하세요.", "Choose at least one catalog or program to allow.");
        H720.Visibility = H8760.Visibility = Longest > 72 ? Visibility.Visible : Visibility.Collapsed;
        ClampDuration();
    }

    private void AccessChanged(object sender, RoutedEventArgs e) { dirty = true; PresetChanged(sender, e); }

    private double? SelectedHours()
    {
        if (Durations.Children.OfType<RadioButton>().FirstOrDefault(x => x.IsChecked == true) is not { } chip) return null;
        if (chip != HCustom) return double.Parse((string)chip.Tag, CultureInfo.InvariantCulture);
        return double.TryParse(Hours.Text.Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var h)
            && double.IsFinite(h) && h * 3600000 >= 1 ? h : null;
    }

    private string ModeName(bool read) => read ? Loc.T("읽기 전용", "Read-only access") :
        Mode == "none" ? Loc.T("읽기·쓰기", "Read and write") : Loc.T("명령 실행", "Running commands");

    private void ClampDuration(string? note = null)
    {
        if (ExpiryNote == null) return;
        var hours = SelectedHours();
        if (hours > Longest && HCustom.IsChecked == true) {
            // A typed value is the owner's own: say why it is refused instead of replacing it.
            CustomRow.Visibility = Visibility.Visible;
            var limit = Longest.ToString("N0", Loc.Culture);
            ExpiryNote.Text = Loc.T($"{ModeName(Mode == "none" && !Writes)}는 최대 {limit}시간까지 입력할 수 있습니다.",
                $"{ModeName(Mode == "none" && !Writes)} can be set to at most {limit} hours.");
            return;
        }
        if (hours > Longest) {
            H72.IsChecked = true;
            var name = Mode == "none" ? Loc.T("읽기·쓰기", "Read and write") : Loc.T("명령 실행", "Running commands");
            note = Loc.T($"{name}는 최대 72시간이라 72시간으로 줄였습니다. ", $"{name} lasts at most 72 hours, so the period was reduced to 72 hours. ");
            hours = 72;
        }
        CustomRow.Visibility = HCustom.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        ExpiryNote.Text = (note ?? "") + (hours is double h ?
            Loc.T($"적용 시점부터 {Ui.Hours(h)}   ·   예상 만료 {Ui.Clock(DateTimeOffset.Now.AddHours(h))}",
                $"{Ui.Hours(h)} from when it applies   ·   expected expiry {Ui.Clock(DateTimeOffset.Now.AddHours(h))}") :
            Loc.T("0보다 크고 최대 기간 이하인 시간을 입력하세요.", "Enter a number of hours above 0 and within the longest period."));
    }

    private void DurationChanged(object sender, RoutedEventArgs e) { if (IsLoaded) dirty = true; ClampDuration(); }
    private void HoursChanged(object sender, TextChangedEventArgs e) { if (IsLoaded) dirty = true; ClampDuration(); }

    private void AgentChanged(object sender, TextChangedEventArgs? e)
    {
        if (AgentState == null) return;
        if (e != null && IsLoaded) dirty = true;
        var id = Agent.Text.Trim();
        var used = Used();
        var (text, ok) = id.Length == 0 ? (Loc.T("ID를 입력하세요.", "Enter an ID."), false) :
            !Regex.IsMatch(id, @"\A[a-z0-9-]{1,40}\z") ? (Loc.T("영문 소문자·숫자·하이픈 1~40자만 씁니다.", "Use 1–40 lowercase letters, digits and hyphens only."), false) :
            used.Contains(id) ? (Loc.T($"이 연결에서 이미 사용한 ID입니다. 예: {Ui.NextId(id, used)}",
                $"This ID was already used on this connection. For example: {Ui.NextId(id, used)}"), false) :
            (Loc.T("✓ 사용할 수 있는 ID", "✓ This ID is available"), true);
        AgentState.Text = text;
        AgentState.Foreground = ok ? (System.Windows.Media.Brush)FindResource("Accent") : System.Windows.Media.Brushes.Firebrick;
    }

    private Dictionary<string, object> Request()
    {
        var agent = Agent.Text.Trim();
        if (!Regex.IsMatch(agent, @"\A[a-z0-9-]{1,40}\z")) throw new OperatorError("작업자 ID 형식을 확인하세요.", "Check the format of the agent ID.");
        if (Used().Contains(agent)) throw new OperatorError($"이 연결에서 이미 사용한 작업자 ID입니다. 예: {Ui.NextId(agent, Used())}",
            $"This agent ID was already used on this connection. For example: {Ui.NextId(agent, Used())}");
        if (folder == null) throw new OperatorError("폴더를 하나 선택하세요.", "Choose one folder.");
        if (SelectedHours() is not double hours || hours > Longest)
            throw new OperatorError($"기간은 0보다 크고 최대 {Longest:N0}시간 이하로 정하세요.",
                $"Set a period above 0 and at most {Longest.ToString("N0", Loc.Culture)} hours.");
        var selected = (Choices.ItemsSource as GrantChoice[] ?? []).Where(x => x.Include && Mode != "none").ToArray();
        if (Mode == "named" && selected.Length == 0) throw new OperatorError("허용할 카탈로그나 프로그램을 하나 이상 선택하세요.",
            "Choose at least one catalog or program to allow.");
        // Said once more before the first review after items were left out. The next press reviews the current selection.
        if (dropped != null) {
            var text = DroppedText;
            dropped = null;
            throw new OperatorError(text, text);
        }
        var request = new Dictionary<string, object> {
            ["key"] = connection.Key, ["hours"] = hours, ["folder"] = folder, ["write"] = Writes, ["commands"] = Mode,
            ["catalogs"] = selected.Where(x => x.Catalog).Select(x => x.Label).ToArray(),
            ["programs"] = selected.Where(x => !x.Catalog).Select(x => x.Label).ToArray(),
        };
        if (existing == null) { request["action"] = "add"; request["agent"] = agent; }
        else { request["action"] = "replace"; request["agent"] = existing.Agent; request["next"] = agent; }
        return request;
    }

    private static string Local(JsonElement value) => Ui.Full(DateTimeOffset.FromUnixTimeMilliseconds(value.GetInt64()));
    private static string List(JsonElement result, string key, string separator = ", ")
    {
        var items = result.GetProperty(key).EnumerateArray().Select(x => x.GetString()).ToArray();
        return items.Length == 0 ? Loc.T("없음", "none") : string.Join(separator, items);
    }
    private static int Rank(bool write, string commands) => commands switch { "all" => 3, "named" => 2, _ => write ? 1 : 0 };
    private static string RightsOf(JsonElement r) =>
        Ui.Rights(r.GetProperty("write").GetBoolean(), r.GetProperty("commands").GetString()!,
            r.GetProperty("catalogs").GetArrayLength() + r.GetProperty("programs").GetArrayLength());
    private string ServerState(JsonElement result) =>
        !result.GetProperty("live").GetBoolean() ? Loc.T("서버가 꺼져 있어 호출은 서버 시작 뒤 가능합니다. 실행 중 작업은 미확인입니다.",
            "The server is off, so calls work only after it starts. Running tasks are unknown.") :
        result.GetProperty("paused").GetBoolean() ? Loc.T("요청 차단 중이라 호출은 요청 다시 받기 뒤 가능합니다.",
            "Requests are blocked, so calls work only after requests are accepted again.") : "";

    private static string[] Names(JsonElement value, string key) =>
        value.GetProperty(key).EnumerateArray().Select(x => x.GetString() ?? "").ToArray();
    private static bool Same(IEnumerable<string> a, IEnumerable<string> b) => a.Order(StringComparer.Ordinal).SequenceEqual(b.Order(StringComparer.Ordinal));

    private async Task Preview()
    {
        var request = Request();
        var result = await api.ManageGrant("preview", request);
        // The review must name exactly the catalogs and programs that were chosen, no more and no fewer.
        var granted = existing == null ? result : result.GetProperty("next");
        string[] catalogs = Names(granted, "catalogs"), programs = Names(granted, "programs");
        if (!Same(catalogs, (string[])request["catalogs"]) || !Same(programs, (string[])request["programs"]))
            throw new OperatorError("검토 결과의 카탈로그나 프로그램이 선택과 다릅니다. 등록 목록을 새로고침한 뒤 다시 검토하세요.",
                "The catalogs or programs in the review differ from the selection. Refresh the registrations and review again.");
        reviewedScope = (granted.GetProperty("folder").GetString() ?? throw new JsonException(), catalogs, programs);
        var others = connection.Grants.Count(g => g.Code == "issued" && g.Agent != (existing?.Agent ?? ""));
        string risk(string mode) => mode == "all" ? Ui.AllWarning : mode == "named" ? Ui.NamedWarning : "";
        if (existing == null) {
            var mode = result.GetProperty("commands").GetString()!;
            var files = result.GetProperty("write").GetBoolean() ? Loc.T("파일 읽기·쓰기", "read and write files") : Loc.T("파일 읽기 전용", "read files only");
            Summary.Text = $"{request["agent"]}   ·   " + Loc.T("권한 부여 검토", "review new grant");
            Compare.Visibility = Visibility.Collapsed;
            Details.Text = Loc.T($"대상   {connection.Label} · {connection.Key}   /   작업자 {request["agent"]}\n" +
                    $"폴더   {result.GetProperty("folder").GetString()}   (하위 폴더 포함)\n" +
                    $"할 수 있는 일   {RightsOf(result)}   ·   {files}   ·   {Ui.Commands(mode)}\n" +
                    $"기간   적용 시점부터 {Ui.Hours((double)request["hours"])}   ·   예상 만료 {Local(result.GetProperty("expires"))}\n\n" +
                    $"등록 카탈로그\n{List(result, "catalogs")}\n\n지정 프로그램\n{List(result, "programs")}" +
                    (mode == "none" ? "" : $"\n\n카탈로그 도구와 스킬\n{List(result, "tools", "\n")}"),
                $"Target   {connection.Label} · {connection.Key}   /   agent {request["agent"]}\n" +
                    $"Folder   {result.GetProperty("folder").GetString()}   (with subfolders)\n" +
                    $"Allowed   {RightsOf(result)}   ·   {files}   ·   {Ui.Commands(mode)}\n" +
                    $"Period   {Ui.Hours((double)request["hours"])} from when it applies   ·   expected expiry {Local(result.GetProperty("expires"))}\n\n" +
                    $"Registered catalogs\n{List(result, "catalogs")}\n\nNamed programs\n{List(result, "programs")}" +
                    (mode == "none" ? "" : $"\n\nCatalog tools and skills\n{List(result, "tools", "\n")}"));
            Warning.Text = string.Join("\n", new[] {
                Loc.T($"바뀌는 것: {request["agent"]}에게 위 권한만 새로 생깁니다.", $"What changes: {request["agent"]} gets only the access above."),
                Loc.T($"바뀌지 않는 것: 다른 작업자 {others}명, 허용 범위, 다른 연결, 등록 카탈로그.",
                    $"What does not change: the other {Ui.Count(others, "agent", "agents")}, the scope, other connections, registered catalogs."),
                Loc.T("되돌리기: 회수로만 끝낼 수 있으며 회수한 ID는 다시 쓸 수 없습니다.", "Undo: only by retiring it, and a retired ID cannot be used again."),
                Loc.T("원격 에이전트가 할 일: 이 ID로 호출하도록 알려 주세요.", "For the remote agent: tell it to call with this ID."),
                ServerState(result), risk(mode),
            }.Where(x => x.Length > 0));
            ConfirmAll.Visibility = mode == "all" ? Visibility.Visible : Visibility.Collapsed;
            Confirmed.Content = Loc.T("대상 연결과 작업자, 폴더와 할 수 있는 일을 확인했으며 권한 부여에 동의합니다.",
                "I have checked the connection, agent, folder and allowed actions, and I agree to this grant.");
            Next.Content = Loc.T("권한 부여", "Grant access");
        } else {
            var before = result.GetProperty("previous");
            var after = result.GetProperty("next");
            var mode = after.GetProperty("commands").GetString()!;
            int a = Rank(before.GetProperty("write").GetBoolean(), before.GetProperty("commands").GetString()!),
                b = Rank(after.GetProperty("write").GetBoolean(), mode);
            var trend = b > a ? Loc.T("   ▲ 확대", "   ▲ wider") : b < a ? Loc.T("   ▼ 축소", "   ▼ narrower") : "";
            var sameFolder = before.GetProperty("folder").GetString() == after.GetProperty("folder").GetString();
            var running = before.GetProperty("running");
            var next = after.GetProperty("agent").GetString();
            var runningText = running.ValueKind == JsonValueKind.Number ?
                Loc.T($"실행 중 작업 {running.GetInt32()}건이 중단될 수 있습니다", $"{Ui.Count(running.GetInt32(), "running task", "running tasks")} may stop") :
                Loc.T("실행 중 작업은 미확인입니다(서버 꺼짐 또는 확인 불가). 있으면 중단될 수 있습니다",
                    "Ilson cannot check for running tasks. Any running tasks may stop");
            Summary.Text = $"{existing.Agent} → {next}   ·   " + Loc.T("권한 변경 검토", "review grant change");
            Compare.Visibility = Visibility.Visible;
            CompareBefore.Text = Loc.T($"기존  {existing.Agent}\n폴더 (하위 포함)   {before.GetProperty("folder").GetString()}\n권한   {RightsOf(before)}\n",
                    $"Now  {existing.Agent}\nFolder (with subfolders)   {before.GetProperty("folder").GetString()}\nAccess   {RightsOf(before)}\n") +
                (before.GetProperty("wasExpired").GetBoolean() ? Loc.T("만료됨", "Expired") : Loc.T("만료 ", "Expires ") + Local(before.GetProperty("current")));
            var folderText = sameFolder ? Loc.T("같음", "same") : after.GetProperty("folder").GetString() + Loc.T("   ● 변경", "   ● changed");
            CompareAfter.Text = Loc.T($"새  {next}\n폴더 (하위 포함)   {folderText}\n권한   {RightsOf(after)}{trend}\n기간   {Ui.Hours((double)request["hours"])} (만료 {Local(result.GetProperty("expires"))})",
                $"New  {next}\nFolder (with subfolders)   {folderText}\nAccess   {RightsOf(after)}{trend}\nPeriod   {Ui.Hours((double)request["hours"])} (expires {Local(result.GetProperty("expires"))})");
            Details.Text = Loc.T($"새 권한의 등록 카탈로그\n{List(after, "catalogs")}\n\n새 권한의 지정 프로그램\n{List(after, "programs")}" +
                    (mode == "none" ? "" : $"\n\n카탈로그 도구와 스킬\n{List(after, "tools", "\n")}") +
                    $"\n\n기존 권한의 카탈로그   {List(before, "catalogs")}\n기존 권한의 지정 프로그램   {List(before, "programs")}",
                $"Registered catalogs of the new grant\n{List(after, "catalogs")}\n\nNamed programs of the new grant\n{List(after, "programs")}" +
                    (mode == "none" ? "" : $"\n\nCatalog tools and skills\n{List(after, "tools", "\n")}") +
                    $"\n\nCatalogs of the current grant   {List(before, "catalogs")}\nNamed programs of the current grant   {List(before, "programs")}");
            Warning.Text = string.Join("\n", new[] {
                Loc.T($"· {existing.Agent}는 회수되어 이 연결에서 다시 쓸 수 없습니다. 기존 ID를 다시 쓰지 않고 새 ID {next}로 바뀝니다.",
                    $"· Applying this change permanently retires {existing.Agent} on this connection and grants access to {next}."),
                Loc.T($"· {existing.Agent}의 {runningText}. 작업 기록은 약 1초 간격으로 갱신되어 방금 시작한 작업은 빠질 수 있습니다. 검토 뒤 새 작업이 확인되면 적용하지 않고 다시 검토하게 합니다.",
                    $"· For {existing.Agent}, {runningText}. Task records update about once a second, so a task that just started may be missing. If a new task appears after the review, nothing is applied and you review again."),
                Loc.T($"· 원격 에이전트가 앞으로 {next}로 호출해야 합니다.", $"· After the change, the remote agent must use {next} for every call."),
                Loc.T($"· 다른 작업자 {others}명, 허용 범위, 등록 카탈로그, 이미 바뀐 파일은 그대로입니다.",
                    $"· The other {Ui.Count(others, "agent", "agents")}, the scope, registered catalogs and files already changed stay as they are."),
                Loc.T("· 한 번에 적용합니다. 회수와 부여가 함께 성공하거나 함께 취소됩니다. 검토 뒤 상태가 바뀌면 아무것도 바뀌지 않고 기존 권한이 남습니다.",
                    "· Both steps must succeed together. If either fails or the reviewed settings change, Ilson keeps the current grant."),
                ServerState(result), b > a ? Loc.T("· 권한이 넓어집니다. ", "· Access becomes wider. ") + risk(mode) : risk(mode),
            }.Where(x => x.Length > 0));
            ConfirmAll.Visibility = mode == "all" ? Visibility.Visible : Visibility.Collapsed;
            Confirmed.Content = Loc.T("위 내용을 확인했으며 권한 변경(기존 ID 회수와 새 ID 부여)에 동의합니다.",
                "I have checked the above and agree to the change (retire the current ID and grant the new ID).");
            Next.Content = Loc.T("권한 변경", "Change grant");
        }
        request["revision"] = result.GetProperty("revision").GetString()!;
        // The running tasks this review showed go back with the apply step. A task not shown here blocks the change.
        if (existing != null) request["tasks"] = result.GetProperty("tasks") is { ValueKind: JsonValueKind.Array } tasks ?
            tasks.EnumerateArray().Select(x => x.GetString()!).ToArray() : null!;
        Confirmed.IsChecked = ConfirmAll.IsChecked = false;
        Edit.Visibility = Visibility.Collapsed;
        Review.Visibility = Back.Visibility = Visibility.Visible;
        Review.ScrollToTop();
        Next.IsDefault = false;
        Say(Loc.T("아직 적용되지 않았습니다.", "Nothing has been applied yet."));
        reviewed = request;
    }

    private void DismissClick(object sender, RoutedEventArgs e) => Close();

    private void BackClick(object sender, RoutedEventArgs e)
    {
        if (busy) return;
        ResetReview();
        Say(Loc.T("입력값을 고친 뒤 다시 검토하세요.", "Correct the input and review again."));
    }

    private void ResetReview()
    {
        reviewed = null;
        Review.Visibility = Back.Visibility = Visibility.Collapsed;
        Edit.Visibility = Visibility.Visible;
        Details.Clear();
        ConfirmAll.IsChecked = Confirmed.IsChecked = false;
        Confirmed.IsEnabled = ConfirmAll.IsEnabled = true;
        reviewedScope = null;
        Next.Content = ReviewLabel;
        Next.IsDefault = true;
    }

    private void Finish(string agent, string expires)
    {
        done = true;
        Issued = agent;
        Next.Visibility = Back.Visibility = Visibility.Collapsed;
        Review.Visibility = Edit.Visibility = Visibility.Collapsed;
        Done.Visibility = Visibility.Visible;
        Another.Visibility = existing == null ? Visibility.Visible : Visibility.Collapsed;
        DoneTitle.Text = existing == null ? Loc.T($"✓ {agent}에게 권한을 부여했습니다", $"✓ Access granted to {agent}") :
            Loc.T($"✓ {existing.Agent}를 회수하고 {agent}에게 부여했습니다", $"✓ {existing.Agent} retired and access granted to {agent}");
        DoneBody.Text = Loc.T($"만료 {expires}\n원격 에이전트가 {agent} ID로 호출하도록 알려 주세요. ", $"Expires {expires}\nTell the remote agent to call with the ID {agent}. ") +
            (existing == null ? "" : Loc.T($"{existing.Agent}로 호출하면 거부됩니다. ", $"Calls as {existing.Agent} are refused. ")) +
            Loc.T("ID는 비밀이 아니며 복사하면 ID만 클립보드에 들어갑니다.", "The ID is not a secret; copying puts only the ID on the clipboard.");
        Dismiss.Content = Loc.Key("common.close");
        Say(Loc.T("창을 닫으면 목록을 새로고침합니다.", "Closing the window refreshes the list."));
        Dismiss.Focus();
    }

    private void CopyClick(object sender, RoutedEventArgs e)
    {
        if (Issued == null) return;
        try { Clipboard.SetText(Issued); Say(Loc.T($"{Issued}를 복사했습니다.", $"Copied {Issued}.")); }
        catch { Say(Loc.T("클립보드를 사용할 수 없습니다. ID를 직접 입력하세요.", "The clipboard is not available. Type the ID yourself."), true); }
    }

    private void AnotherClick(object sender, RoutedEventArgs e)
    {
        if (busy || existing != null) return;
        done = dirty = false;
        Issued = null;
        reviewed = null;
        Done.Visibility = Another.Visibility = Visibility.Collapsed;
        Edit.Visibility = Next.Visibility = Visibility.Visible;
        Next.Content = Loc.Key("grant.review");
        Next.IsDefault = true;
        Agent.Clear();
        folder = null;
        PresetRead.IsChecked = true;
        NamedWrite.IsChecked = false;
        Choices.ItemsSource = null;
        H12.IsChecked = true;
        Edit.ScrollToTop();
        dirty = false;
        _ = LoadFolders();
    }

    // Judges an unclear apply from one owner-only snapshot of the connection. Agent IDs are never reused, and an add or a
    // replacement commits in one transaction, so a missing new ID means nothing was applied, but only if the apply process
    // has ended. The reviewed rights must match exactly to call it applied; anything else stays unknown.
    internal static (GrantOutcome Outcome, AccessGrant? Grant) Judge(AccessConnection? row, string target, string? retired,
        bool write, string commands, (string Folder, string[] Catalogs, string[] Programs) scope, bool ended)
    {
        if (row is not { Detailed: true }) return (GrantOutcome.Unknown, null);
        var issued = row.Grants.Where(g => g.Agent == target).ToArray();
        var old = retired == null ? null : row.Grants.Where(g => g.Agent == retired).ToArray();
        if (issued.Length == 0) {
            var unchanged = old == null || (old.Length == 1 && old[0].Code != "ended");
            return (ended && unchanged ? GrantOutcome.NotApplied : GrantOutcome.Unknown, null);
        }
        if (issued.Length != 1) return (GrantOutcome.Unknown, null);
        var g = issued[0];
        string[] Split(string names) => names.Split(", ", StringSplitOptions.RemoveEmptyEntries);
        var same = g.Code == "issued" && g.Write == write && g.CommandsCode == commands && g.Folder != null &&
            string.Equals(System.IO.Path.TrimEndingDirectorySeparator(g.Folder), System.IO.Path.TrimEndingDirectorySeparator(scope.Folder),
                StringComparison.OrdinalIgnoreCase) &&
            Same(Split(g.CatalogNames), scope.Catalogs) && Same(Split(g.ProgramNames), scope.Programs) &&
            (old == null || (old.Length == 1 && old[0].Code == "ended"));
        return same ? (GrantOutcome.Applied, g) : (GrantOutcome.Unknown, null);
    }

    // Look the outcome up instead of inviting a retry. A failed lookup is unknown, never "not applied".
    private async Task<(GrantOutcome, AccessGrant?)> Verify(Dictionary<string, object> request, bool ended)
    {
        try {
            if (reviewedScope is not { } scope) return (GrantOutcome.Unknown, null);
            var info = await api.Connection("inspect", new { action = "details", key = connection.Key });
            var row = AccessConnection.ParseDetails(info);
            if (row.Key != connection.Key) return (GrantOutcome.Unknown, null);
            return Judge(row, (string)(existing == null ? request["agent"] : request["next"]), existing?.Agent,
                (bool)request["write"], (string)request["commands"], scope, ended);
        } catch { return (GrantOutcome.Unknown, null); }
    }

    private static string Unresolved => Loc.T("적용 여부를 확인하지 못했습니다. 다시 적용하지 마세요. ‘적용 여부 다시 확인’을 누르거나 창을 닫고 F5로 작업자 권한을 확인하세요.",
        "Ilson could not confirm whether it applied. Do not apply it again. Press “Check again” or close this window and press F5 to check the agent grants.");

    // After an unclear apply: report what a lookup shows, and keep the window from applying the same review again.
    private async Task Settle(Dictionary<string, object> request, bool ended)
    {
        var target = (string)(existing == null ? request["agent"] : request["next"]);
        Say(Loc.T("적용 여부를 확인하는 중…", "Checking whether it was applied…"));
        var (outcome, grant) = await Verify(request, ended);
        if (outcome == GrantOutcome.Applied) {
            unresolved = null;
            Finish(target, Ui.Full(grant!.Expires));
            return;
        }
        if (outcome == GrantOutcome.NotApplied) {
            unresolved = null;
            ResetReview();
            Say(Loc.T("확인 결과 적용되지 않았고 아무것도 바뀌지 않았습니다. 목록을 새로고침한 뒤 다시 검토하세요.",
                "A check shows it was not applied and nothing changed. Refresh the list and review again."), true);
            return;
        }
        unresolved = request;
        Confirmed.IsEnabled = ConfirmAll.IsEnabled = false;
        Back.Visibility = Visibility.Collapsed;
        Next.Content = Loc.T("적용 여부 다시 확인", "Check again");
        Say(Unresolved, true);
    }

    private async void NextClick(object sender, RoutedEventArgs e)
    {
        if (busy || done) return;
        if (unresolved != null) {
            // Only a lookup. The reviewed change is never sent again from this window.
            busy = true;
            Pages.IsEnabled = Next.IsEnabled = Dismiss.IsEnabled = false;
            try { await Settle(unresolved, false); }
            finally {
                busy = false;
                Pages.IsEnabled = Next.IsEnabled = Dismiss.IsEnabled = true;
                Back.IsEnabled = true;
            }
            return;
        }
        if (reviewed != null && (Confirmed.IsChecked != true || ConfirmAll.Visibility == Visibility.Visible && ConfirmAll.IsChecked != true)) {
            Review.ScrollToBottom();
            Say(Loc.T("내용을 검토하고 확인란을 선택하세요.", "Review the details and select the check box."), true);
            return;
        }
        if (ScopePanel.Visibility == Visibility.Visible) {
            Say(Loc.T("허용 범위 추가를 먼저 적용하거나 취소하세요.", "Apply or cancel the scope addition first."), true);
            return;
        }
        busy = true;
        Pages.IsEnabled = Next.IsEnabled = Back.IsEnabled = Dismiss.IsEnabled = false;
        var request = reviewed;
        Say(request == null ? Loc.T("검토하는 중…", "Reviewing…") : existing == null ?
            Loc.T($"{request["agent"]}에게 권한을 부여하는 중…", $"Granting access to {request["agent"]}…") :
            Loc.T($"{existing.Agent}를 {request["next"]}로 바꾸는 중…", $"Replacing {existing.Agent} with {request["next"]}…"));
        try {
            if (request == null) await Preview();
            else {
                var target = (string)(existing == null ? request["agent"] : request["next"]);
                try {
                    var result = await api.ManageGrant("apply", request);
                    Finish(target, Local(result.GetProperty("expires")));
                } catch (OperatorError ex) when (!ex.Code.StartsWith("timeout") && ex.Code.Length > 0) {
                    // The server answered with a refusal. Its transaction rolled back.
                    throw;
                } catch (Exception ex) {
                    // A timeout or an unreadable reply leaves the outcome unclear. Look it up; never apply again by itself.
                    // Only "timeout-running" means the apply process may still be running.
                    await Settle(request, ex is not OperatorError { Code: "timeout-running" });
                }
            }
        } catch (Exception ex) {
            ResetReview();
            Say(ex is OperatorError ? ex.Message : Loc.T("결과를 확인할 수 없습니다. 창을 닫고 작업자 권한을 확인하세요.",
                "The result cannot be confirmed. Close this window and check the agent grants."), true);
        } finally {
            busy = false;
            Pages.IsEnabled = Next.IsEnabled = Back.IsEnabled = Dismiss.IsEnabled = true;
        }
    }
}
