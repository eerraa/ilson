using System.Text.Json;
using System.Text.RegularExpressions;

namespace IlsonManager;

// Inventory fields always. Folder, catalogs, running tasks and the end reason come only from
// the owner-only connection details of the same snapshot. Display texts are computed on read,
// so a language change shows them again without another query.
internal sealed record AccessGrant(string Agent, string Code, bool Write, string CommandsCode, int Programs, DateTimeOffset Expires)
{
    public bool Detailed { get; init; }
    public string? Folder { get; init; }
    public int? Running { get; init; }
    public string? ReasonCode { get; init; }
    public string CatalogNames { get; init; } = "";
    public string ProgramNames { get; init; } = "";

    public string Status => Ui.Status(Code);
    public string Files => Write ? Loc.T("읽기·쓰기", "read and write") : Loc.T("읽기 전용", "read only");
    public string Commands => Ui.Commands(CommandsCode);
    public string Rights => Ui.Rights(Write, CommandsCode, Programs);
    public string LocalExpiry => Ui.Full(Expires);
    public string Left => Code == "issued" ? Ui.Left(Expires, DateTimeOffset.Now) : "—";
    public string FolderText => !Detailed ? Loc.T("확인 중", "checking") : Folder ?? "—";
    public string RunningText => Code == "ended" ? "—" : Running is int n ? (n == 0 ? Loc.T("없음", "none") : Ui.Items(n)) :
        Loc.T("미확인", "unknown");
    public string Reason => Ui.Reason(ReasonCode);
    public string StatusText => Code == "ended" && ReasonCode != null ? $"{Loc.T("종료", "Ended")} · {Reason}" : Status;
    public bool Masked => Agent == "—";
    // Sort: in use, renewable, blocked, ended.
    public int Order => Code switch { "issued" => 0, "expired" => 1, "blocked" => 2, _ => 3 };
}

// Names lists the agents granted the tool, comma-separated; empty when none.
internal sealed record ToolRegistration(string Label, string Names)
{
    public string Agents => Names.Length == 0 ? Loc.T("미부여", "Not granted") : Names;
}

internal sealed record AccessConnection(string Key, string Label, string StateCode, bool CanPrepare, int FolderCount, int ProgramCount,
    bool AllowWrite, bool AllowAll, AccessGrant[] Grants, ToolRegistration[] Catalogs, ToolRegistration[] Named)
{
    public string CommandsCode { get; init; } = "none";
    public string[] Folders { get; init; } = [];
    public bool Detailed { get; init; }
    public string Client { get; init; } = "";
    public bool Active => StateCode == "active";
    public bool Revoked => StateCode == "revoked";
    public bool HasFolders => FolderCount > 0;
    public string State => Ui.ConnectionState(StateCode);
    public string Summary => Loc.T($"폴더 {FolderCount}개", Ui.Count(FolderCount, "folder", "folders")) +
        Loc.T("   ·   파일 쓰기 ", "   ·   file writing ") + Ui.Allowed(AllowWrite) + "   ·   " + Ui.Commands(CommandsCode) +
        Loc.T($"   ·   등록 프로그램 {ProgramCount}개", "   ·   " + Ui.Count(ProgramCount, "registered program", "registered programs"));
    public string Actual
    {
        get {
            var live = Grants.Where(g => g.Code == "issued").ToArray();
            int write = live.Count(g => g.Write), named = live.Count(g => g.CommandsCode == "named"), all = live.Count(g => g.CommandsCode == "all");
            return Loc.T($"사용 중 작업자 {live.Length}명   ·   쓰기 {write}   ·   지정 프로그램 {named}   ·   전체 명령 {all}",
                $"Agents in use {live.Length}   ·   write {write}   ·   named programs {named}   ·   all commands {all}");
        }
    }

    private static string Name(JsonElement value) =>
        value.GetString() is string name && Regex.IsMatch(name, @"\A[\p{L}\p{N}_-]{1,40}\z") ? name : "—";

    internal static AccessGrant Grant(JsonElement row)
    {
        var code = row.GetProperty("status").GetString() ?? throw new JsonException();
        var commands = row.GetProperty("commands").GetString() ?? throw new JsonException();
        _ = Ui.Status(code);
        _ = Ui.Commands(commands);
        var programs = row.GetProperty("programs");
        return new(Name(row.GetProperty("agent")), code, row.GetProperty("write").GetBoolean(), commands,
            programs.ValueKind == JsonValueKind.Number ? programs.GetInt32() : programs.GetArrayLength(),
            DateTimeOffset.FromUnixTimeMilliseconds(row.GetProperty("expires").GetInt64()));
    }

    // Detail rows share the snapshot and order of the inventory rows in the same reply.
    private static AccessGrant Detail(AccessGrant basic, JsonElement row)
    {
        if (Name(row.GetProperty("agent")) != basic.Agent || row.GetProperty("status").GetString() != basic.Code)
            throw new JsonException();
        string Names(string field) => string.Join(", ", row.GetProperty(field).EnumerateArray().Select(Name));
        var catalogs = Names("catalogs");
        var programs = Names("programs");
        return basic with {
            Detailed = true, Folder = basic.Masked ? null : row.GetProperty("root").GetString(),
            Running = !basic.Masked && row.GetProperty("running").ValueKind == JsonValueKind.Number ? row.GetProperty("running").GetInt32() : null,
            ReasonCode = row.GetProperty("reason").ValueKind == JsonValueKind.String ? row.GetProperty("reason").GetString() : null,
            CatalogNames = catalogs, ProgramNames = programs,
        };
    }

    private static ToolRegistration Tool(JsonElement row) =>
        new(Name(row.GetProperty("label")), string.Join(", ", row.GetProperty("agents").EnumerateArray().Select(Name)));

    public static AccessConnection[] Parse(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.EnumerateArray().Select(ParseRow).ToArray();
    }

    public static AccessConnection ParseRow(JsonElement row)
    {
        var key = row.GetProperty("key").GetString();
        if (key == null || !Regex.IsMatch(key, @"\A[A-Za-z0-9_-]{12}\z")) throw new JsonException();
        var code = row.GetProperty("state").GetString() ?? throw new JsonException();
        _ = Ui.ConnectionState(code);
        int folders = row.GetProperty("folders").GetInt32(), programs = row.GetProperty("programs").GetInt32();
        var commands = row.GetProperty("commands").GetString() ?? throw new JsonException();
        _ = Ui.Commands(commands);
        var write = row.GetProperty("write").GetBoolean();
        return new AccessConnection(key, Name(row.GetProperty("label")), code,
            code == "active" && commands is "named" or "all", folders, programs,
            write, commands == "all",
            row.GetProperty("grants").EnumerateArray().Select(Grant).ToArray(),
            row.GetProperty("catalogs").EnumerateArray().Select(Tool).ToArray(),
            row.GetProperty("named").EnumerateArray().Select(Tool).ToArray()) { CommandsCode = commands };
    }

    // `connection inspect details`: one snapshot of the inventory row, folders, tasks and grant details.
    public static AccessConnection ParseDetails(JsonElement data)
    {
        var row = ParseRow(data.GetProperty("connection"));
        var details = data.GetProperty("grants").EnumerateArray().ToArray();
        if (details.Length != row.Grants.Length) throw new JsonException();
        return row with {
            Detailed = true,
            Grants = row.Grants.Select((g, i) => Detail(g, details[i])).ToArray(),
            Folders = data.GetProperty("folders").EnumerateArray().Select(p => p.GetString() ?? throw new JsonException()).ToArray(),
            Client = data.GetProperty("client").GetString() ?? "",
        };
    }
}
