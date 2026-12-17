using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.Json;

namespace IlsonManager;

internal sealed record Settings(string Node, string Ilson)
{
    public const string FileName = "ilson.manager.local.json";

    public static Settings Load(string? directory = null)
    {
        var root = Path.TrimEndingDirectorySeparator(directory ?? AppContext.BaseDirectory);
        var file = Path.Combine(root, FileName);
        var node = Path.Combine(root, "node.exe");
        if (File.Exists(file)) {
            using var config = JsonDocument.Parse(File.ReadAllText(file));
            node = config.RootElement.GetProperty("Node").GetString() ?? throw new InvalidDataException();
        } else if (!File.Exists(node)) {
            node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        }
        if (!Path.IsPathFullyQualified(node) || !Path.IsPathFullyQualified(root)) throw new InvalidDataException();
        return new(node, root);
    }
}

// Harness: the saved server-wide self-verification prompt setting, or null when the CLI does not report it.
// It is what the CLI saved, not proof that the running server serves the prompt.
// HarnessServed: for a live server only, whether that run confirmed it serves the prompt. False can also mean a server
// from before the confirmation, so it is "not confirmed", never "unsupported". Null means stopped or not reported.
internal record Router(bool Live, bool Paused, bool Enrolling, int Workers, DateTimeOffset? StartedAt, string Setup, int? Port,
    bool? Harness = null, bool? HarnessServed = null)
{
    public bool CanStart => Setup == "ready";
    public string Started => StartedAt is { } at ? Ui.Stamp(at) : "—";
    public string Guidance => Setup switch {
        "missing" => Loc.T($"공개 HTTPS 주소로 들어오는 요청을 이 PC의 로컬 서버(http://127.0.0.1:{Port})로 전달하도록 설정하세요.",
            $"Forward requests for the public HTTPS address to this PC's local server (http://127.0.0.1:{Port})."),
        "mismatch" => Loc.T("이 일손 홈에 처음 연결했던 공개 주소를 복원하세요. 다른 주소로 서버를 시작할 수 없습니다.",
            "Restore the public address this Ilson home first used. The server cannot start with a different address."),
        "invalid" => Loc.T("일손 홈의 config.json 형식과 공개 HTTPS 주소, 포트 설정을 확인하세요.",
            "Check the format of config.json in the Ilson home, the public HTTPS address and the port."),
        _ => Loc.T("서버 설정을 확인한 뒤 다시 시도하세요.", "Check the server settings and try again.")
    };
}
internal record StartupState(bool Registered, bool DisabledByWindows, bool Conflict, bool Warning = false);
// Name is the raw event recorded by the server. Event is its display text.
internal record Entry(DateTimeOffset At, string Agent, string Name, string Code, int? Ms, bool Engine)
{
    public string Time => Ui.Stamp(At);
    public string Event => Name switch {
        "Listening" => Loc.T("서버 시작", "Server started"), "Engine shut down" => Loc.T("서버 종료", "Server shut down"),
        "Router exited" => Loc.T("라우터 종료", "Router exited"), "Worker ended" => Loc.T("작업 프로세스 종료", "Worker process ended"),
        "Supervisor lost, restarting" => Loc.T("감시기 중단 · 자동 복구 시도", "Supervisor lost · trying automatic recovery"),
        "Log overflow" => Loc.T("로그 일부 누락", "Some log lines missing"), "Other call" => Loc.T("기타 호출", "Other call"), _ => Name
    };
    public string Result => Code switch {
        "ok" => Loc.T("정상", "OK"), "notice" => Loc.T("알림", "Notice"), "warning" => Loc.T("경고", "Warning"),
        "cancelled" => Loc.T("취소", "Cancelled"), "denied" => Loc.T("거부", "Denied"), "busy" => Loc.T("사용 중", "Busy"),
        "not_found" => Loc.T("찾을 수 없음", "Not found"), _ => Code
    };
    public string Delay => Ms.HasValue ? Ui.Ms(Ms.Value) : "—";
}
// Message follows the display language at the moment it is read. Code identifies the cause for program logic.
internal class OperatorError(string ko, string en, Exception? inner = null) : Exception(null, inner)
{
    public string Code { get; init; } = "";
    public override string Message => Loc.T(ko, en);
}

internal sealed class Clients(Settings config)
{
    private async Task<string> Run(string file, string[] args, string? input = null)
    {
        if (!Path.IsPathFullyQualified(file) || !File.Exists(file) ||
            !Path.IsPathFullyQualified(config.Node) || !File.Exists(config.Node))
            throw new OperatorError("설치 경로를 찾을 수 없습니다. ilson.manager.local.json을 확인하세요.",
                "The installation path was not found. Check ilson.manager.local.json.");
        var info = new ProcessStartInfo(config.Node) {
            WorkingDirectory = Path.GetDirectoryName(file)!, CreateNoWindow = true, UseShellExecute = false,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
        };
        if (input != null) {
            info.RedirectStandardInput = true;
            info.StandardInputEncoding = new UTF8Encoding(false);
        }
        info.ArgumentList.Add(file);
        foreach (var arg in args) info.ArgumentList.Add(arg);
        using var process = Process.Start(info) ?? throw new OperatorError("Node 실행 실패", "Node could not start");
        var output = process.StandardOutput.ReadToEndAsync();
        var error = process.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(input == null ? 30 : 45));
        try {
            if (input != null) {
                await process.StandardInput.WriteAsync(input.AsMemory(), timeout.Token);
                process.StandardInput.Close();
            }
            await process.WaitForExitAsync(timeout.Token);
        }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: input != null); } catch (InvalidOperationException) { }
            // "timeout": the process has exited, so a later read shows the final state of any change it made.
            // "timeout-running": it has not, and a change may still apply after any later read.
            var ended = false;
            try {
                using var exit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                await process.WaitForExitAsync(exit.Token);
                ended = true;
            } catch (OperationCanceledException) { } catch (InvalidOperationException) { }
            throw new OperatorError("응답 시간이 초과되었습니다. 다시 실행하기 전에 상태를 확인하세요.",
                "The request timed out. Check the current state before you try again.") { Code = ended ? "timeout" : "timeout-running" };
        }
        var text = await output;
        var diagnostics = await error; // Never display raw diagnostics, which can contain local paths.
        if (process.ExitCode != 0 && file == Cli && args is ["inventory", "--json"] &&
            diagnostics.StartsWith("[uninitialized] ", StringComparison.Ordinal)) throw Uninitialized();
        if (process.ExitCode != 0 && input != null) throw new InvalidDataException();
        if (process.ExitCode != 0)
            throw new OperatorError("일손 명령 실패. 설치 경로와 최근 활동을 확인하세요.",
                "The Ilson command failed. Check the installation path and recent activity.");
        return text;
    }

    private static string Text(JsonElement json, string field) => json.GetProperty(field).GetString() ?? "";
    private static OperatorError Fail(string code, string ko, string en) => new(ko, en) { Code = code };
    // No state.db yet: the server has never started in this Ilson home. The management scripts never create it.
    private static OperatorError Uninitialized() => Fail("uninitialized", "일손 홈이 아직 초기화되지 않았습니다. 서버 화면에서 공개 주소를 설정하고 서버를 시작한 뒤 다시 시도하세요.",
        "This Ilson home is not set up yet. Set the public address and start the server on the Server screen, then try again.");
    private string Cli => Path.Combine(config.Ilson, "src", "cli.ts");

    private async Task<(JsonElement Json, string Status)> Management(string script, string step, object request)
    {
        var json = JsonSerializer.Deserialize<JsonElement>(await Run(
            Path.Combine(config.Ilson, "src", script), [step], JsonSerializer.Serialize(request)));
        return (json, Text(json, "status"));
    }

    public async Task<JsonElement> Connection(string step, object request)
    {
        if (step is not ("inspect" or "preview" or "apply")) throw new ArgumentException();
        var (json, status) = await Management("connection-management.ts", step, request);
        return status switch {
            "ok" => json,
            "uninitialized" => throw Uninitialized(),
            "config" => throw Fail(status, "기존 설정을 읽을 수 없습니다. config.json을 확인하세요.",
                "The existing settings cannot be read. Check config.json."),
            "address" => throw Fail(status, "https://로 시작하는 도메인만 입력하세요. 경로와 /mcp는 제외합니다.",
                "Enter a domain that starts with https:// only, without a path or /mcp."),
            "pinned" => throw Fail(status, "이 PC에서 처음 사용한 공개 주소만 복원할 수 있습니다.",
                "Only the public address first used on this PC can be restored."),
            "running" => throw Fail(status, "신규 연결 받기를 중지하고 서버를 종료한 뒤 주소를 설정하세요.",
                "Stop accepting new connections and shut down the server before you set the address."),
            "unavailable" => throw Fail(status, "서버 실행 여부, 공개 주소와 요청 차단 상태를 확인하세요.",
                "Check that the server is running, the public address, and whether requests are blocked."),
            "stale" => throw Fail(status, "서버, 설정 또는 대기 요청이 바뀌었습니다. 새로고침 후 다시 검토하세요.",
                "The server, settings or pending requests changed. Refresh and review again."),
            "changed" => throw Fail(status, "연결, 권한 또는 작업 상태가 바뀌었습니다. 새로고침 후 다시 검토하세요.",
                "The connection, grants or task state changed. Refresh and review again."),
            "code" => throw Fail(status, "일치하는 대기 요청이 없습니다. 로그인 화면의 코드와 유효 시간을 확인하세요.",
                "No pending request matches. Check the code on the sign-in screen and its expiry."),
            "redirect" => throw Fail(status, "현재 허용된 리디렉션 대상이 아닙니다.", "The redirect target is not currently allowed."),
            "duplicate" => throw Fail(status, "이미 사용 중인 연결 이름입니다. 새 이름을 입력하세요.",
                "That connection name is already in use. Enter a new name."),
            "write" => throw Fail(status, "전체 명령은 파일 쓰기 허용이 필요합니다.", "All commands requires file writing to be allowed."),
            "folder" => throw Fail(status, "사용 가능한 작업 폴더를 선택하세요. 보호 폴더와 겹칠 수 없습니다.",
                "Choose a usable work folder. It cannot overlap a protected folder."),
            "duplicateFolder" => throw Fail(status, "같은 폴더를 두 번 선택했습니다. 중복된 항목을 제거하세요.",
                "The same folder was chosen twice. Remove the duplicate."),
            "replaced" => throw Fail(status, "기존 폴더가 교체됐습니다. 해당 경로를 먼저 제외하여 적용한 뒤 새 폴더를 검토하세요.",
                "An existing folder was replaced. Remove that path and apply first, then review the new folder."),
            "unchanged" => throw Fail(status, "현재 허용 범위와 같습니다. 변경할 폴더나 파일·명령 범위를 선택하세요.",
                "This is the same as the current scope. Choose folders or file and command limits to change."),
            _ => throw Fail(status, "연결 이름과 폴더, 입력 내용을 확인하세요.", "Check the connection name, folders and input.")
        };
    }
    private string Activity => Path.Combine(config.Ilson, "src", "activity.ts");
    public async Task<AuditReport> InspectActivity() =>
        JsonSerializer.Deserialize<AuditReport>(await Run(Activity, ["inspect"]), new JsonSerializerOptions(JsonSerializerDefaults.Web))
            ?? throw new InvalidDataException();

    public async Task<bool> StopTask(string key) =>
        JsonSerializer.Deserialize<JsonElement>(await Run(Activity, ["stop"], JsonSerializer.Serialize(new { key })))
            .GetProperty("accepted").GetBoolean();

    public async Task<JsonElement> ManageGrant(string step, object request)
    {
        if (step is not ("preview" or "apply" or "inspect")) throw new ArgumentException();
        var (json, status) = await Management("grant-management.ts", step, request);
        return status switch {
            "ok" => json,
            "uninitialized" => throw Uninitialized(),
            "duplicate" => throw Fail(status, "이 연결에서 이미 사용한 작업자 ID입니다. 새 ID를 입력하세요.",
                "This agent ID was already used on this connection. Enter a new ID."),
            "inactive" => throw Fail(status, "연결이 활성 상태가 아닙니다. 닫고 F5로 확인하세요.",
                "The connection is not active. Close this window and press F5 to check."),
            "stale" => throw Fail(status, "검토한 뒤 연결, 권한, 폴더, 실행 중 작업 또는 서버 상태가 바뀌었습니다. 아무것도 바뀌지 않았습니다. 다시 검토하세요.",
                "The connection, grants, folders, running tasks or server state changed after the review. Nothing was changed. Review again."),
            "folder" => throw Fail(status, "폴더를 쓸 수 없습니다. 존재하는 폴더인지, 보호 폴더나 지정 프로그램 폴더와 겹치지 않는지 확인하세요.",
                "The folder cannot be used. Check that it exists and does not overlap a protected folder or a named program's folder."),
            "ended" => throw Fail(status, "이미 종료됐거나 찾을 수 없는 권한입니다.", "This grant has already ended or cannot be found."),
            "blocked" => throw Fail(status, "기간을 재설정할 수 없습니다. 종료 여부와 폴더, 지정 프로그램, 작업 기록을 확인하세요. 권한 변경이나 회수를 쓰세요.",
                "The period cannot be reset. Check whether the grant ended, its folder, named programs and task records. Use Change or Retire instead."),
            "duration" => throw Fail(status, "파일 읽기 전용은 최대 8,760시간, 쓰기 또는 명령 사용 시 최대 72시간입니다.",
                "Read-only access lasts at most 8,760 hours; with writing or commands, at most 72 hours."),
            "selection" => throw Fail(status, "선택한 항목과 등록 상태를 확인하세요. 가려진 이름은 CLI에서 확인하세요.",
                "Check the selected items and their registrations. Check masked names in the CLI."),
            "catalog" => throw Fail(status, "카탈로그의 파일과 해시, 네임스페이스 중복 및 크기 제한을 확인하세요.",
                "Check the catalog's file, hash, namespace conflicts and size limits."),
            "ceiling" => throw Fail(status, "연결에서 허용한 폴더와 파일·명령 범위를 확인하세요.",
                "Check the folders and file and command limits allowed for the connection."),
            _ => throw Fail(status, "작업자 ID, 폴더와 연결 허용 범위를 확인하세요. 보호 폴더는 사용할 수 없습니다.",
                "Check the agent ID, the folder and the connection's scope. Protected folders cannot be used.")
        };
    }

    public async Task<JsonElement> ManageCatalog(string step, object request)
    {
        if (step is not ("preview" or "apply")) throw new ArgumentException();
        var (json, status) = await Management("catalog-management.ts", step, request);
        return status switch {
            "ok" => json,
            "uninitialized" => throw Uninitialized(),
            "duplicate" => throw Fail(status, "이미 등록된 이름입니다. 바꾸려면 ‘수정본 등록…’을 쓰세요.",
                "That name is already registered. To change it, use “Register revision…”."),
            "missing" => throw Fail(status, "해당 등록을 찾을 수 없습니다. 일반 프로그램은 변경할 수 없습니다.",
                "That registration was not found. Regular programs cannot be changed here."),
            "in-use" => throw Fail(status, "이 카탈로그를 참조하는 권한이 남아 있습니다. 기간 재설정이 불가능한 만료 권한도 포함됩니다. 회수 전에 관련 권한을 확인하세요.",
                "A grant still refers to this catalog. This includes expired grants even if they cannot be renewed. Check the affected grants before retiring them."),
            "same-file" => throw Fail(status, "수정본은 내용이 다른 새 파일로 준비하세요.", "Prepare a revision as a new file with different content."),
            "old-file" => throw Fail(status, "기존 매니페스트를 검증할 수 없습니다. 원본을 복구한 후 다시 비교하세요.",
                "The existing manifest cannot be verified. Restore the original and compare again."),
            "skills-changed" => throw Fail(status, "스킬 자료가 변경되었습니다. 마법사에서 다시 준비하세요.",
                "The skill files changed. Prepare them again in the wizard."),
            "inactive" or "restricted" or "stale" => throw Fail(status, "연결 또는 등록이 변경되었습니다. F5로 새로고침 후 다시 검토하세요.",
                "The connection or registration changed. Press F5 to refresh and review again."),
            _ => throw Fail(status, "파일과 SHA-256, 설치 경로를 확인하세요. 이 버전의 마법사에서 준비한 파일이 필요합니다.",
                "Check the file, SHA-256 and installation path. The file must be prepared with this version's wizard.")
        };
    }

    public async Task SignIn(string address, string account)
    {
        var start = new ProcessStartInfo(config.Node) {
            WorkingDirectory = config.Ilson, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8
        };
        foreach (var arg in new[] { Path.Combine(config.Ilson, "src", "worker", "mcp-oauth.ts"), "login-ui", address, account })
            start.ArgumentList.Add(arg);
        using var child = Process.Start(start) ?? throw new InvalidOperationException();
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(5));
        try {
            var errors = child.StandardError.ReadToEndAsync();
            var link = await child.StandardOutput.ReadLineAsync(timeout.Token);
            if (!Uri.TryCreate(link, UriKind.Absolute, out var url) || url.UserInfo.Length != 0 ||
                !(url.Scheme == "https" || (url.Scheme == "http" && url.IsLoopback))) throw new InvalidDataException();
            Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })?.Dispose();
            await child.WaitForExitAsync(timeout.Token);
            await errors;
            if (child.ExitCode != 0) throw new InvalidDataException();
        } finally {
            if (!child.HasExited) child.Kill(entireProcessTree: true);
        }
    }

    public async Task<JsonElement> CatalogStep(string step, object request)
    {
        if (step is not ("discover" or "review" or "check" or "skills-list" or "skills-review" or "skills-check"))
            throw new ArgumentException();
        var (json, status) = await Management("catalog-wizard.ts", step, request);
        return status switch {
            "ok" => json,
            "uninitialized" => throw Uninitialized(),
            "duplicate" => throw Fail(status, "이미 등록된 이름입니다. 다른 카탈로그 이름을 사용하세요.",
                "That name is already registered. Use another catalog name."),
            "missing" => throw Fail(status, "수정할 등록을 찾을 수 없습니다. 기존 카탈로그 이름을 확인하세요.",
                "The registration to revise was not found. Check the existing catalog name."),
            "inactive" or "restricted" => throw Fail(status, "연결 상태 또는 명령 범위가 바뀌었습니다. 닫고 F5로 확인하세요.",
                "The connection state or command limit changed. Close this window and press F5 to check."),
            "invalid-list" => throw Fail(status, "도구가 없거나 이름이 중복되었거나 지원되지 않습니다.",
                "There are no tools, or tool names are duplicated or unsupported."),
            "empty-folder" => throw Fail(status, "SKILL.md가 있는 하위 폴더가 없습니다. 스킬의 상위 폴더를 선택하세요.",
                "No subfolder contains a SKILL.md. Choose the folder that contains the skills."),
            "invalid-skills" => throw Fail(status, "폴더와 UTF-8 문서, 스킬 이름을 확인하세요. 링크는 사용할 수 없습니다.",
                "Check the folders, UTF-8 documents and skill names. Links cannot be used."),
            "skills-limit" => throw Fail(status, "검토 한도를 넘었습니다. 더 작은 폴더를 선택하거나 스킬 수를 줄이세요.",
                "The review limit was exceeded. Choose a smaller folder or fewer skills."),
            "skills-changed" => throw Fail(status, "문서 또는 자료가 바뀌었거나 확인할 수 없습니다. 이전 단계에서 다시 검토하세요.",
                "Documents or files changed or cannot be checked. Review them again from the previous step."),
            "inside-root" => throw Fail(status, "스킬 상위 폴더 밖의 개인 폴더에 저장하세요.", "Save in a private folder outside the skills folder."),
            _ => throw Fail(status, "서버 정보와 네임스페이스를 확인하세요.", "Check the server details and the namespace.")
        };
    }

    public async Task<AccessConnection[]> Inventory()
    {
        try {
            return AccessConnection.Parse(await Run(Cli, ["inventory", "--json"]));
        }
        catch (OperatorError e) when (e.Code == "uninitialized") { throw; }
        catch {
            throw new OperatorError("연결 조회 실패 · 일손 설치 경로와 inventory --json 지원 여부를 확인하세요.",
                "Could not list connections · Check the Ilson installation path and support for inventory --json.");
        }
    }

    public async Task<(string Run, int Pid)?> Observe()
    {
        var json = JsonSerializer.Deserialize<JsonElement>(await Run(Cli, ["observe", "--json"]));
        if (!json.TryGetProperty("run", out var run)) return null;
        return (run.GetString()!, json.GetProperty("pid").GetInt32());
    }

    public Task Recover(string observed) => Run(Cli, ["recover", observed]);

    public async Task<StartupState> Logon(string action)
    {
        if (action is not ("status" or "on" or "off")) throw new ArgumentException();
        var json = JsonSerializer.Deserialize<JsonElement>(await Run(Cli, ["logon", action, "--json"]));
        if (!json.TryGetProperty("registered", out var registered))
            throw new OperatorError("로그인 시작 상태 조회를 지원하는 일손 서버와 관리 앱을 함께 설치한 뒤 다시 시도하세요.",
                "Install an Ilson server and manager that both support the login startup status, then try again.");
        return new(registered.GetBoolean(), json.GetProperty("disabledByWindows").GetBoolean(),
            json.GetProperty("conflict").GetBoolean(), json.TryGetProperty("warning", out _));
    }

    public async Task<Router> Status()
    {
        var json = JsonSerializer.Deserialize<JsonElement>(await Run(Cli, ["status", "--manager", "--json"]));
        var setup = json.GetProperty("setup");
        var r = json.GetProperty("router");
        bool live = r.GetProperty("live").GetBoolean();
        return new(live, json.GetProperty("stopped").GetBoolean(), json.GetProperty("enrolling").GetBoolean(),
            live ? r.GetProperty("workers").GetInt32() : 0,
            live ? DateTimeOffset.FromUnixTimeMilliseconds(r.GetProperty("started").GetInt64()) : null,
            Text(setup, "state"), setup.TryGetProperty("port", out var port) ? port.GetInt32() : null, HarnessSetting(json),
            HarnessServed(json, live));
    }

    // Older CLIs may omit these fields. A missing or non-boolean value means unknown.
    private static bool? BooleanField(JsonElement json, string field) =>
        json.ValueKind == JsonValueKind.Object && json.TryGetProperty(field, out var value) &&
            (value.ValueKind == JsonValueKind.True || value.ValueKind == JsonValueKind.False) ? value.GetBoolean() : null;

    // A saved setting is independent of confirmation from a live server.
    internal static bool? HarnessServed(JsonElement json, bool live) => live ? BooleanField(json, "harnessSupported") : null;
    internal static bool? HarnessSetting(JsonElement json) => BooleanField(json, "harnessEnabled");

    // Saves the server-wide setting and returns what the CLI says is saved now. Access, tools and tasks do not change.
    public async Task<bool> Harness(bool enabled) =>
        HarnessSetting(JsonSerializer.Deserialize<JsonElement>(await Run(Cli, ["harness", enabled ? "on" : "off", "--json"]))) ??
            throw HarnessUnconfirmed();
    internal static OperatorError HarnessUnconfirmed() => new("자체 검증 프롬프트 설정이 요청대로 저장됐는지 확인하지 못했습니다.",
        "Could not confirm that the self-verification prompt setting was saved as requested.");

    public async Task Control(string action)
    {
        if (action is not ("up" or "shutdown" or "stop" or "resume")) throw new ArgumentException();
        var result = await Run(Cli, [action]);
        if (action == "stop" && result.Contains("unconfirmed"))
            throw new OperatorError("요청 차단을 지시했지만 작업 프로세스 종료를 확인하지 못했습니다. 새로고침하세요.",
                "Blocking was requested, but the end of the worker processes was not confirmed. Refresh.");
    }

    public async Task<(Entry[] Items, int Skipped)> Logs()
    {
        var json = JsonSerializer.Deserialize<JsonElement>(await Run(Activity, []));
        return (json.GetProperty("rows").EnumerateArray().Select(r => {
            string name = Text(r, "event");
            return new Entry(r.GetProperty("time").GetDateTimeOffset(), Text(r, "agent"), name,
                Text(r, "result"), r.TryGetProperty("ms", out var ms) ? ms.GetInt32() : null,
                !name.StartsWith("pc_") && name is not ("Other call" or "Worker ended"));
        }).ToArray(), json.GetProperty("skipped").GetInt32());
    }
}
