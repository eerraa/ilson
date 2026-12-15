using Microsoft.Win32;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace IlsonManager;

internal class CatalogChoice(string name)
{
    public string Name { get; } = name;
    public bool Include { get; set; }
}

internal sealed class ToolChoice(JsonElement tool) : CatalogChoice(tool.GetProperty("name").GetString()!)
{
    public string Declaration => JsonSerializer.Serialize(tool, new JsonSerializerOptions { WriteIndented = true });
    public bool Restrict { get; set; }
    public string Input { get; set; } = "{}";
    public string Description { get; set; } = "";

    public object Selection()
    {
        if (!Restrict) return Name;
        if (string.IsNullOrWhiteSpace(Description)) throw new OperatorError("고정 입력을 사용할 도구의 설명을 입력하세요.",
            "Enter a description for the tool that uses a fixed input.");
        try {
            var input = JsonSerializer.Deserialize<JsonElement>(Input);
            var keys = new HashSet<string>();
            if (input.ValueKind != JsonValueKind.Object || input.EnumerateObject().Any(p =>
                !keys.Add(p.Name) || p.Value.ValueKind is not (JsonValueKind.String or JsonValueKind.Number or
                    JsonValueKind.True or JsonValueKind.False))) throw new JsonException();
            return new { name = Name, input, description = Description.Trim() };
        } catch (JsonException) {
            throw new OperatorError("고정 입력에는 중복 키 없이 문자열·숫자·참거짓 값으로 된 JSON 객체를 입력하세요.",
                "Enter the fixed input as a JSON object of string, number or true/false values, with no repeated keys.");
        }
    }
}

internal sealed record SkillPreview(string Name, string Body, string Scope)
{
    public static SkillPreview Parse(JsonElement json)
    {
        var files = json.GetProperty("files").EnumerateArray().Select(x => x.GetString()).ToArray();
        var hints = json.GetProperty("mcp").EnumerateArray().Select(x => x.GetString()).ToArray();
        var mcp = hints.Length == 0 ? Loc.T("없음", "none") : string.Join(", ", hints);
        var scope = Loc.T($"기본 문서    SKILL.md\nMCP 의존성 안내    {mcp}" +
                $"\n\n현재 자료    {files.Length}개  ·  파일 이름은 표시되며 UTF-8 텍스트만 읽을 수 있습니다.\n\n",
                $"Main document    SKILL.md\nMCP dependencies (names only)    {mcp}" +
                $"\n\nCurrent files    {Ui.Count(files.Length, "file", "files")}  ·  file names are shown and only UTF-8 text can be read.\n\n") +
            (files.Length == 0 ? Loc.T("현재 공개할 하위 자료가 없습니다.", "There are no files to share at the moment.") : string.Join("\n", files));
        return new(json.GetProperty("name").GetString()!, json.GetProperty("text").GetString()!, scope);
    }
}

public partial class CatalogWizard : Window
{
    private readonly Clients api;
    private readonly AccessConnection connection;
    private readonly Func<bool>? confirmForTest;
    private readonly Func<string?>? saveForTest;
    private bool busy;
    private int step;
    private string label = "";
    private object? source;
    private JsonElement tools;
    private string? reviewedJson;
    private readonly bool skills;
    private string[] selectedSkills = [];
    private string? revision;
    private string? savedFile;
    private bool replacing;
    internal bool ManagementOpened { get; private set; }
    // The catalog the owner chose to give to an agent right after registration.
    internal string? GrantLabel { get; private set; }

    internal CatalogWizard(Clients api, AccessConnection connection, Func<bool>? confirmForTest = null,
        Func<string?>? saveForTest = null, bool skills = false, string? revisionOf = null)
    {
        if (!connection.CanPrepare) throw new OperatorError("명령 범위와 연결 상태를 확인하세요.", "Check the command scope and the connection state.");
        this.api = api;
        this.connection = connection;
        this.confirmForTest = confirmForTest;
        this.saveForTest = saveForTest;
        this.skills = skills;
        InitializeComponent();
        Ui.Fit(this);
        if (skills) ConfigureSkills();
        else {
            Transport.SelectionChanged += (_, _) => UpdateTransport();
            Authentication.SelectionChanged += (_, _) => { Account.Clear(); UpdateTransport(); };
        }
        if (revisionOf != null) {
            CatalogName.Text = revisionOf;
            CatalogName.IsReadOnly = true;
            Replacing.IsChecked = true;
            Replacing.IsEnabled = false;
            Title = skills ? Loc.T("스킬 카탈로그 수정본 준비", "Prepare skill catalog revision") :
                Loc.T("MCP 카탈로그 수정본 준비", "Prepare MCP catalog revision");
        }
        Target.Text = $"{connection.Label}   ·   {connection.Key}";
        Closing += (_, e) => e.Cancel = busy;
        ShowStep(0);
    }

    private void UpdateTransport()
    {
        bool local = Transport.SelectedIndex == 0, http = Transport.SelectedIndex == 1;
        StdioSetup.Visibility = local ? Visibility.Visible : Visibility.Collapsed;
        HttpSetup.Visibility = http ? Visibility.Visible : Visibility.Collapsed;
        AuthOptions.Visibility = Authentication.SelectedIndex == 0 ? Visibility.Collapsed : Visibility.Visible;
        Login.Visibility = Authentication.SelectedIndex == 1 ? Visibility.Visible : Visibility.Collapsed;
        AccountLabel.Text = Authentication.SelectedIndex == 1
            ? Loc.T("일손 계정 별칭 (예: docs)", "Ilson account alias (e.g. docs)")
            : Loc.T("Windows 환경 변수 이름만 입력 (ILSON_MCP_…)", "Windows variable name only (ILSON_MCP_…)");
        SetupTitle.Text = local ? Loc.Key("wiz.setup.title") : http ? "Streamable HTTP" : "AppSandbox";
        SetupHint.Text = local ? Loc.Key("wiz.setup.hint") : http
            ? Loc.T("OAuth 로그인은 이 PC의 일손에만 저장합니다.", "OAuth sign-in is stored locally for Ilson.")
            : Loc.T("실행 중인 AppSandbox의 로컬 연결 정보를 사용합니다.", "Uses the local connection of the running AppSandbox.");
        if (!local) {
            Next.Content = Loc.T("서버 연결 및 목록 확인…", "Connect and list tools…");
            Feedback.Text = Loc.T("연결 전에 대상과 인증 방식을 확인하세요.", "Review the destination and authentication before connecting.");
        } else {
            Next.Content = Loc.Key("wiz.next.discover");
            Feedback.Text = Loc.T("로컬 stdio 서버 한 개를 준비합니다.", "Prepares one local stdio server.");
        }
    }

    private object HttpConfiguration()
    {
        if (Transport.SelectedIndex == 2) return new { appSandbox = true };
        var address = Endpoint.Text.Trim();
        if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) || uri.UserInfo.Length != 0 ||
            address.IndexOfAny(['?', '#', '\\']) >= 0 || address.Any(char.IsControl) ||
            !(uri.Scheme == "https" || (uri.Scheme == "http" && uri.Host is "127.0.0.1" or "[::1]")))
            throw new OperatorError("HTTPS 또는 루프백 HTTP 주소를 확인하세요.", "Check the HTTPS or loopback HTTP URL.");
        var url = uri.AbsoluteUri;
        var name = Account.Text.Trim();
        return Authentication.SelectedIndex switch {
            0 => new { url },
            1 when Regex.IsMatch(name, @"\A[a-z][a-z0-9_-]{0,39}\z") => new { url, auth = new { oauth = name } },
            2 when Regex.IsMatch(name, @"\AILSON_MCP_[A-Z0-9_]{1,80}\z") ||
                (url == "https://mcp.exa.ai/mcp" && name is "EXA_API_KEY" or "EXA_API_KEY_2")
                => new { url, auth = new { apiKeyEnv = name } },
            _ => throw new OperatorError("계정 별칭 또는 환경 변수 이름을 확인하세요. 키는 입력하지 마세요.",
                "Check the account alias or environment variable name. Never enter a key.")
        };
    }

    private async void LoginClick(object sender, RoutedEventArgs e)
    {
        if (busy || Transport.SelectedIndex != 1 || Authentication.SelectedIndex != 1) return;
        try {
            _ = HttpConfiguration();
            var address = new Uri(Endpoint.Text.Trim()).AbsoluteUri;
            if (!Ui.Confirm(this, "OAuth", Loc.T($"이 서버에 일손을 등록하고 브라우저에서 로그인합니다.\n{address}",
                $"Register Ilson with this server and sign in via your browser.\n{address}"), Loc.T("로그인", "Sign in"))) return;
            busy = true;
            Pages.IsEnabled = Next.IsEnabled = Dismiss.IsEnabled = false;
            Feedback.Text = Loc.T("브라우저에서 로그인을 완료하세요. 5분간 기다립니다.", "Finish sign-in in your browser within five minutes.");
            await api.SignIn(address, Account.Text.Trim());
            Feedback.Text = Loc.T("로그인 완료. 목록을 확인하세요.", "Signed in. You can now list tools.");
        } catch (Exception ex) {
            Ui.Say(Feedback, ex is OperatorError ? ex.Message : Loc.T("로그인 실패 또는 시간 초과. 서버와 계정을 확인하세요.",
                "Sign-in failed or timed out. Check the server and account."), true);
        } finally {
            busy = false;
            Pages.IsEnabled = Next.IsEnabled = Dismiss.IsEnabled = true;
        }
    }

    private void ConfigureSkills()
    {
        Title = Loc.T("스킬 카탈로그 준비", "Prepare skill catalog");
        SetupTitle.Text = Loc.T("로컬 스킬 폴더", "Local skills folder");
        SetupHint.Text = Loc.T("직접 선택한 폴더만 확인합니다. Codex와 Claude Code의 스킬 설정을 가져오거나 변경하지 않습니다.",
            "Only the folder you choose is read. Skill settings of Codex and Claude Code are not used or changed.");
        McpSetup.Visibility = McpEditor.Visibility = Visibility.Collapsed;
        McpEditor.Content = null;
        SkillSetup.Visibility = SkillHint.Visibility = SkillReview.Visibility = Visibility.Visible;
        PickTitle.Text = Loc.T("일손에 제공할 스킬을 선택하세요", "Choose the skills to give to Ilson");
        PickHint.Text = Loc.T("체크한 스킬만 검토합니다. 제외된 폴더의 문서와 하위 자료는 열지 않습니다.",
            "Only checked skills are reviewed. Documents and files in other folders are not opened.");
        System.Windows.Automation.AutomationProperties.SetName(Choices, Loc.T("선택 가능한 스킬", "Available skills"));
        DigestLabel.Text = Loc.T("매니페스트 SHA-256  ·  문서와 자료 목록, 파일별 해시 고정",
            "Manifest SHA-256  ·  fixes the documents, the file list and each file's hash");
        ReviewHint.Text = Loc.T("새 파일은 공개되지 않으며 변경된 자료는 읽을 수 없습니다. MCP 의존성 안내는 권한을 부여하지 않습니다.",
            "New files are not shared, and changed files cannot be read. MCP dependency notes grant no access.");
        Reviewed.Content = Loc.T("선택한 스킬의 문서와 공개 범위, 매니페스트를 검토했습니다.",
            "I have reviewed the documents, shared scope and manifest of the chosen skills.");
    }

    private void ShowPreview(object sender, SelectionChangedEventArgs e)
    {
        if (SkillList.SelectedItem is not SkillPreview preview) return;
        SkillList.IsEnabled = SkillView.SelectedIndex != 2;
        Manifest.Text = SkillView.SelectedIndex switch {
            1 => preview.Body, 2 => reviewedJson ?? "", _ => preview.Scope
        };
        Manifest.ScrollToHome();
    }

    private void ShowStep(int index)
    {
        step = index;
        Setup.Visibility = step == 0 ? Visibility.Visible : Visibility.Collapsed;
        Pick.Visibility = step == 1 ? Visibility.Visible : Visibility.Collapsed;
        Review.Visibility = step == 2 ? Visibility.Visible : Visibility.Collapsed;
        Done.Visibility = step == 3 ? Visibility.Visible : Visibility.Collapsed;
        Back.Visibility = step is 1 or 2 ? Visibility.Visible : Visibility.Collapsed;
        Next.Visibility = step == 3 ? Visibility.Collapsed : Visibility.Visible;
        Steps.Text = step switch {
            0 => Loc.T("1 / 3    서버 설정", "1 / 3    Server settings"), 1 => Loc.T("2 / 3    도구 선택", "2 / 3    Choose tools"),
            2 => Loc.T("3 / 3    검토 및 저장", "3 / 3    Review and save"), _ => Loc.T("준비 완료   ·   미적용", "Prepared   ·   not applied")
        };
        Next.Content = step switch {
            0 => Loc.Key("wiz.next.discover"), 1 => Loc.T("매니페스트 원문 검토", "Review manifest text"), _ => Loc.T("새 파일로 저장", "Save as new file")
        };
        Feedback.Foreground = Brushes.DarkSlateGray;
        Feedback.Text = step switch {
            0 => Loc.T("로컬 stdio 서버 한 개를 준비합니다.", "Prepares one local stdio server."),
            1 => Loc.T("선택과 검토 중에는 서버를 다시 실행하지 않습니다.", "The server is not run again while you choose and review."),
            2 => Loc.T("파일 저장만 진행합니다. 연결은 변경되지 않습니다.", "Only saves a file. The connection does not change."),
            _ => Loc.T("파일만 저장했습니다. 등록과 작업자 부여는 별도 절차입니다.", "Only the file was saved. Registering and granting are separate steps.")
        };
        if (!skills && step == 0) UpdateTransport();
        if (skills && step == 0) {
            Steps.Text = Loc.T("1 / 3    폴더 설정", "1 / 3    Folder settings");
            Next.Content = Loc.T("스킬 목록 확인", "List skills");
            Feedback.Text = Loc.T("선택한 상위 폴더에서 스킬 이름만 찾습니다.", "Only looks for skill names in the chosen parent folder.");
        } else if (skills && step == 1) {
            Steps.Text = Loc.T("2 / 3    스킬 선택", "2 / 3    Choose skills");
            Next.Content = Loc.T("문서 및 공개 범위 검토", "Review documents and shared scope");
            Feedback.Text = Loc.T("스크립트와 MCP 서버를 실행하지 않습니다.", "Scripts and MCP servers are not run.");
        }
    }

    private void ChooseProgram(object sender, RoutedEventArgs e)
    {
        var picker = new OpenFileDialog { Filter = Loc.T("실행 파일 (*.exe)|*.exe", "Programs (*.exe)|*.exe"), CheckFileExists = true };
        if (picker.ShowDialog(this) == true) ProgramPath.Text = picker.FileName;
    }

    private void ChooseFolder(object sender, RoutedEventArgs e)
    {
        var picker = new OpenFolderDialog { Title = skills ? Loc.T("스킬 상위 폴더 선택", "Choose the skills parent folder") :
            Loc.T("신뢰하는 서버의 작업 폴더 선택", "Choose the working folder of a trusted server") };
        if (picker.ShowDialog(this) == true) (skills ? SkillRoot : WorkingFolder).Text = picker.FolderName;
    }

    private void SelectTool(object sender, RoutedEventArgs e) =>
        Choices.SelectedItem = ((CheckBox)sender).DataContext;

    private void EditedInput(object sender, TextChangedEventArgs e)
    {
        if (step == 1 && !busy) ShowStep(1);
    }

    private void DismissClick(object sender, RoutedEventArgs e) => Close();

    private void BackClick(object sender, RoutedEventArgs e)
    {
        if (busy || step is not (1 or 2)) return;
        reviewedJson = null;
        selectedSkills = [];
        revision = null;
        SkillList.ItemsSource = null;
        Reviewed.IsChecked = false;
        Manifest.Clear();
        Digest.Clear();
        if (step == 1) {
            source = null;
            tools = default;
            Choices.ItemsSource = null;
        }
        ShowStep(step - 1);
    }

    private static bool LocalPath(string path) => Regex.IsMatch(path, @"\A[A-Za-z]:[\\/]") &&
        !path[2..].Contains(':') && !path.Any(char.IsControl);

    private async Task Discover()
    {
        label = CatalogName.Text.Trim();
        replacing = Replacing.IsChecked == true;
        var ns = Space.Text.Trim();
        if (!Regex.IsMatch(label, @"\A[a-z][a-z0-9-]{0,39}\z"))
            throw new OperatorError("카탈로그 이름은 영문 소문자로 시작하고 소문자·숫자·하이픈만 사용하세요.",
                "A catalog name starts with a lowercase letter and uses only lowercase letters, digits and hyphens.");
        if (!Regex.IsMatch(ns, @"\A[a-z][a-z0-9_]{0,47}\z") || ns == "ilson" || ns.Contains("__") || ns.EndsWith('_'))
            throw new OperatorError("네임스페이스는 소문자로 시작하고 소문자·숫자·밑줄을 사용하세요. ilson, 연속·끝 밑줄은 제외합니다.",
                "A namespace starts with a lowercase letter and uses lowercase letters, digits and underscores. Not ilson, and no double or trailing underscores.");
        if (skills) {
            var root = SkillRoot.Text.Trim();
            if (!LocalPath(root)) throw new OperatorError("로컬 스킬 상위 폴더의 절대 경로를 입력하세요.", "Enter the full path of a local skills parent folder.");
            source = new { root, @namespace = ns };
            Feedback.Text = Loc.T("스킬 폴더를 확인하는 중…", "Checking the skills folder…");
            var listing = await api.CatalogStep("skills-list", new { key = connection.Key, label, replacing, source });
            Choices.ItemsSource = listing.GetProperty("names").EnumerateArray()
                .Select(x => new CatalogChoice(x.GetString()!)).ToArray();
            ShowStep(1);
            return;
        }
        if (string.IsNullOrWhiteSpace(Summary.Text)) throw new OperatorError("용도 설명을 입력하세요.", "Enter the purpose.");
        if (Transport.SelectedIndex != 0) {
            source = new { http = HttpConfiguration(), @namespace = ns, summary = Summary.Text.Trim() };
            var address = Transport.SelectedIndex == 2 ? "AppSandbox (127.0.0.1)" : new Uri(Endpoint.Text.Trim()).AbsoluteUri;
            var action = Loc.T("목록 요청", "Request tool list");
            if (!(confirmForTest?.Invoke() ?? Ui.Confirm(this, action,
                Loc.T($"이 서버에 선택한 인증 방식으로 연결합니다. 신뢰하는 주소인지 확인하세요.\n{address}",
                    $"Connect using the selected authentication method. Verify that you trust this address.\n{address}"), action))) {
                Feedback.Text = Loc.T("연결을 취소했습니다.", "Connection cancelled.");
                return;
            }
        } else {
        var command = ProgramPath.Text.Trim();
        var cwd = WorkingFolder.Text.Trim();
        if (!LocalPath(command) || !command.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
            !LocalPath(cwd) || !File.Exists(command) || !Directory.Exists(cwd))
            throw new OperatorError("로컬 실행 파일(.exe)과 작업 폴더의 절대 경로를 확인하세요.",
                "Check the full paths of the local program (.exe) and the working folder.");
        var args = Arguments.Text.ReplaceLineEndings("\n").Split('\n', StringSplitOptions.RemoveEmptyEntries);
        source = new { command, cwd, args, @namespace = ns, summary = Summary.Text.Trim() };
        var run = Loc.T("서버 실행", "Run server");
        if (!(confirmForTest?.Invoke() ?? Ui.Confirm(this, run,
            Loc.T($"대상: {command}\n이 서버를 현재 Windows 사용자 권한으로 실제 실행해 도구 목록을 요청합니다. " +
                "파일 변경과 외부 통신이 가능합니다. 별도 홈은 운영체제 격리를 제공하지 않습니다.\n\n" +
                "실행 파일·인자·작업 폴더를 확인했고 이 서버를 신뢰할 때만 실행하세요.",
                $"Program: {command}\nThis really runs the server with your current Windows user rights and asks it for its tool list. " +
                "It can change files and talk to outside services. The separate home is not operating-system isolation.\n\n" +
                "Run it only if you have checked the program, arguments and working folder, and you trust this server."), run))) {
            Ui.Say(Feedback, Loc.T("실행을 취소했습니다. 아무것도 실행하지 않았습니다.", "Cancelled. Nothing was run."));
            return;
        }
        }
        Feedback.Text = Loc.T("연결 확인 후 서버에서 목록을 가져오는 중…", "Checking the connection, then getting the list from the server…");
        var reply = await api.CatalogStep("discover", new { key = connection.Key, label, replacing, source });
        tools = reply.GetProperty("tools");
        Choices.ItemsSource = tools.EnumerateArray().Select(x => new ToolChoice(x)).ToArray();
        Choices.SelectedIndex = 0;
        ShowStep(1);
    }

    private static string Hash(byte[] data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    private async Task BuildReview()
    {
        var selected = Choices.Items.Cast<CatalogChoice>().Where(x => x.Include).ToArray();
        if (selected.Length is < 1 or > 1024)
            throw skills ? new OperatorError("스킬을 1~1,024개 선택하세요.", "Choose 1 to 1,024 skills.") :
                new OperatorError("도구를 1~1,024개 선택하세요.", "Choose 1 to 1,024 tools.");
        Feedback.Text = Loc.T("공개 범위와 매니페스트를 확인하는 중…", "Checking the shared scope and the manifest…");
        JsonElement reply;
        if (skills) {
            selectedSkills = selected.Select(x => x.Name).ToArray();
            reply = await api.CatalogStep("skills-review", new { key = connection.Key, label, replacing, source, selected = selectedSkills });
        } else {
            var items = selected.Cast<ToolChoice>().Select(x => x.Selection()).ToArray();
            reply = await api.CatalogStep("review", new { key = connection.Key, label, replacing, source, tools, selected = items });
        }
        var json = reply.GetProperty("json").GetString()!;
        var digest = reply.GetProperty("digest").GetString();
        if (reply.GetProperty("count").GetInt32() != selected.Length || Hash(Encoding.UTF8.GetBytes(json)) != digest)
            throw new OperatorError("준비된 파일의 개수 또는 SHA-256이 일치하지 않습니다.", "The prepared file's entry count or SHA-256 does not match.");
        reviewedJson = json;
        Digest.Text = digest;
        if (skills) {
            var previews = reply.GetProperty("previews").EnumerateArray().Select(SkillPreview.Parse).ToArray();
            if (!previews.Select(x => x.Name).SequenceEqual(selectedSkills)) throw new InvalidDataException();
            revision = reply.GetProperty("revision").GetString();
            ReviewTitle.Text = $"catalog-{label}   ·   " + Loc.T($"스킬 {selected.Length}개   ·   미적용",
                $"{Ui.Count(selected.Length, "skill", "skills")}   ·   not applied");
            SkillList.ItemsSource = previews;
            SkillView.SelectedIndex = 0;
            SkillList.SelectedIndex = 0;
        } else {
            Manifest.Text = json;
            ReviewTitle.Text = $"catalog-{label}   ·   " + Loc.T($"도구 {selected.Length}개   ·   일손 전용 홈   ·   미적용",
                $"{Ui.Count(selected.Length, "tool", "tools")}   ·   Ilson's own home   ·   not applied");
        }
        Reviewed.IsChecked = false;
        ShowStep(2);
    }

    private string? SavePath()
    {
        if (saveForTest != null) return saveForTest();
        var dialog = new SaveFileDialog {
            Title = Loc.T("개인 폴더에 새 매니페스트 저장", "Save a new manifest in a private folder"), FileName = label + ".json",
            Filter = Loc.T("매니페스트 (*.json)|*.json", "Manifest (*.json)|*.json"), DefaultExt = ".json", OverwritePrompt = false
        };
        return dialog.ShowDialog(this) == true ? dialog.FileName : null;
    }

    private async Task Save()
    {
        if (Reviewed.IsChecked != true || reviewedJson == null) throw new OperatorError("원문을 검토한 뒤 확인란을 선택하세요.", "Review the text, then select the check box.");
        var file = SavePath();
        if (file == null) { Feedback.Text = Loc.T("저장을 취소했습니다.", "Saving was cancelled."); return; }
        if (!LocalPath(file) || !file.EndsWith(".json", StringComparison.OrdinalIgnoreCase) || File.Exists(file))
            throw new OperatorError("기존 파일은 덮어쓰지 않습니다. 로컬 폴더의 새 JSON 파일을 선택하세요.",
                "Existing files are never overwritten. Choose a new JSON file in a local folder.");
        var bytes = Encoding.UTF8.GetBytes(reviewedJson);
        if (Hash(bytes) != Digest.Text) throw new OperatorError("검토한 파일과 SHA-256이 다릅니다.", "The SHA-256 differs from the reviewed file.");
        if (skills) {
            Feedback.Text = Loc.T("문서와 공개 범위가 그대로인지 확인하는 중…", "Checking that the documents and shared scope are unchanged…");
            await api.CatalogStep("skills-check", new { key = connection.Key, label, replacing, source, selected = selectedSkills, revision, file });
        } else {
            await api.CatalogStep("check", new { key = connection.Key, label, replacing });
        }
        using (var output = new FileStream(file, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None)) {
            await output.WriteAsync(bytes);
            output.Position = 0;
            if (Convert.ToHexString(SHA256.HashData(output)).ToLowerInvariant() != Digest.Text)
                throw new OperatorError("저장 결과가 검토한 원문과 일치하지 않습니다. 파일을 사용하지 마세요.",
                    "The saved file does not match the reviewed text. Do not use the file.");
        }
        savedFile = file;
        Saved.Text = $"{Path.GetFileName(file)}   ·   catalog-{label}";
        SavedHash.Text = Digest.Text;
        ShowStep(3);
    }

    private void ManageSavedClick(object sender, RoutedEventArgs e)
    {
        if (busy || savedFile == null || ManagementOpened) return;
        ManagementOpened = true;
        var manager = new CatalogManager(api, connection, replacing ? "replace" : "add", label, savedFile, SavedHash.Text) { Owner = this };
        manager.ShowDialog();
        GrantLabel = manager.GrantLabel;
        Close();
    }

    private async void NextClick(object sender, RoutedEventArgs e)
    {
        if (busy || step == 3) return;
        busy = true;
        Pages.IsEnabled = Next.IsEnabled = Back.IsEnabled = Dismiss.IsEnabled = false;
        Feedback.Foreground = Brushes.DarkSlateGray;
        try {
            if (step == 0) await Discover();
            else if (step == 1) await BuildReview();
            else await Save();
        } catch (Exception ex) {
            Ui.Say(Feedback, ex is OperatorError ? ex.Message : step switch {
                0 when skills => Loc.T("목록 조회 실패 · 스킬 상위 폴더와 일손 설치를 확인하세요.",
                    "Listing failed · Check the skills parent folder and the Ilson installation."),
                1 when skills => Loc.T("검토 실패 · 문서와 공개 자료를 확인하세요.", "Review failed · Check the documents and shared files."),
                0 when Transport.SelectedIndex != 0 => Loc.T("목록 조회 실패 · 서버 주소와 인증을 확인하세요.", "Listing failed · Check the endpoint and authentication."),
                0 => Loc.T("목록 조회 실패 · 실행 경로와 인자, stdio 지원 여부를 확인하세요.",
                    "Listing failed · Check the program path, arguments and stdio support."),
                1 => Loc.T("검토 실패 · 도구 이름과 입력 형식을 확인하세요.", "Review failed · Check the tool names and input formats."),
                _ => Loc.T("저장 실패 · 새 파일 이름과 폴더의 쓰기 권한을 확인하세요.",
                    "Saving failed · Check the new file name and write access to the folder.")
            }, true);
        } finally {
            busy = false;
            Pages.IsEnabled = Next.IsEnabled = Back.IsEnabled = Dismiss.IsEnabled = true;
        }
    }
}
