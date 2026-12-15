using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Windows.Data;
using System.Windows.Markup;
using System.Windows.Media;

namespace IlsonManager;

// "system" follows the Windows display language: Korean when its language code is ko, English otherwise.
public enum LanguageChoice { System, English, Korean }

// Display text only. Program logic compares state codes, never what is shown.
public sealed class Loc : INotifyPropertyChanged
{
    public static Loc Instance { get; } = new();
    // One table per window: manager/strings/*.json, embedded as IlsonManager.strings.<name>.json.
    internal const string Prefix = "IlsonManager.strings.";
    private static readonly Dictionary<string, (string Ko, string En)> table = Load();
    private static readonly FontFamily korean = new("Malgun Gothic");
    private static readonly FontFamily english = new("Segoe UI, Malgun Gothic");

    // The Windows display language at startup. Checks replace it; the app never changes it.
    internal static CultureInfo SystemCulture { get; set; } = CultureInfo.CurrentUICulture;
    public static LanguageChoice Choice { get; private set; } = LanguageChoice.System;
    public static bool Korean { get; private set; } = IsKorean(CultureInfo.CurrentUICulture);
    public static CultureInfo Culture => Korean ? CultureInfo.GetCultureInfo("ko-KR") : CultureInfo.GetCultureInfo("en-US");
    public static event Action? Changed;
    public event PropertyChangedEventHandler? PropertyChanged;

    private Loc() { }

    internal static bool IsKorean(CultureInfo culture) =>
        string.Equals(culture.TwoLetterISOLanguageName, "ko", StringComparison.OrdinalIgnoreCase);
    internal static bool Resolve(LanguageChoice choice, CultureInfo system) => choice switch {
        LanguageChoice.Korean => true, LanguageChoice.English => false, _ => IsKorean(system)
    };

    public static void Apply(LanguageChoice choice)
    {
        var korean = Resolve(choice, SystemCulture);
        var changed = korean != Korean || choice != Choice;
        Choice = choice;
        Korean = korean;
        if (!changed) return;
        Instance.PropertyChanged?.Invoke(Instance, new PropertyChangedEventArgs(Binding.IndexerName));
        Instance.PropertyChanged?.Invoke(Instance, new PropertyChangedEventArgs(nameof(Font)));
        Changed?.Invoke();
    }

    public static string T(string ko, string en) => Korean ? ko : en;
    public static string Key(string key) => table.TryGetValue(key, out var value) ? Korean ? value.Ko : value.En :
        throw new KeyNotFoundException(key);
    public string this[string key] => table.TryGetValue(key, out var value) ? Korean ? value.Ko : value.En : key;
    public FontFamily Font => Korean ? korean : english;
    internal static IReadOnlyDictionary<string, (string Ko, string En)> Table => table;

    private static Dictionary<string, (string Ko, string En)> Load()
    {
        var assembly = Assembly.GetExecutingAssembly();
        var result = new Dictionary<string, (string Ko, string En)>();
        foreach (var name in assembly.GetManifestResourceNames().Where(n => n.StartsWith(Prefix) && n.EndsWith(".json")).Order()) {
            using var stream = assembly.GetManifestResourceStream(name)!;
            using var doc = JsonDocument.Parse(stream);
            foreach (var p in doc.RootElement.EnumerateObject()) {
                var ko = p.Value.GetProperty("ko").GetString();
                var en = p.Value.GetProperty("en").GetString();
                if (string.IsNullOrEmpty(ko) || string.IsNullOrEmpty(en)) throw new InvalidDataException(p.Name);
                result.Add(p.Name, (ko, en));
            }
        }
        if (result.Count == 0) throw new InvalidDataException(Prefix);
        return result;
    }
}

// XAML text that follows the display language: Content="{l:T main.refresh}".
[MarkupExtensionReturnType(typeof(object))]
public sealed class T : MarkupExtension
{
    public T() { }
    public T(string key) { Key = key; }
    [ConstructorArgument("key")] public string Key { get; set; } = "";
    public override object ProvideValue(IServiceProvider services) =>
        new Binding($"[{Key}]") { Source = Loc.Instance, Mode = BindingMode.OneWay }.ProvideValue(services);
}

// One small per-user preference file outside the installation: %LOCALAPPDATA%\Ilson\manager-preferences.json.
// It holds the display language only. Server, CLI, login startup and Node override settings live elsewhere.
internal sealed class LanguageSettings(string directory)
{
    internal const string FileName = "manager-preferences.json";
    public string Directory { get; } = directory;
    public string File => Path.Combine(Directory, FileName);
    // True when the file existed but could not be read as a preference. The app then follows Windows.
    public bool Damaged { get; private set; }

    // The store the app reads at startup and writes when the owner picks a language. Checks point it at a test profile.
    internal static LanguageSettings Current { get; set; } = ForUser();

    public static LanguageSettings ForUser()
    {
        var local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        if (string.IsNullOrEmpty(local) || !Path.IsPathFullyQualified(local))
            local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return new(Path.Combine(local, "Ilson"));
    }

    private static string Code(LanguageChoice choice) => choice switch {
        LanguageChoice.English => "en", LanguageChoice.Korean => "ko", _ => "system"
    };

    private static LanguageChoice ReadChoice(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("language", out var value) || value.ValueKind != JsonValueKind.String)
            throw new InvalidDataException();
        return value.GetString() switch {
            "en" => LanguageChoice.English, "ko" => LanguageChoice.Korean, "system" => LanguageChoice.System,
            _ => throw new InvalidDataException()
        };
    }

    public LanguageChoice Load()
    {
        Damaged = false;
        try {
            if (!System.IO.File.Exists(File)) return LanguageChoice.System;
            using var doc = JsonDocument.Parse(System.IO.File.ReadAllBytes(File));
            return ReadChoice(doc.RootElement);
        } catch {
            Damaged = true;
            return LanguageChoice.System;
        }
    }

    // Write a new file beside the old one, then replace it in one step. Unknown fields are kept.
    // A damaged file is kept as manager-preferences.json.damaged before it is replaced.
    public void Save(LanguageChoice choice)
    {
        string? temp = null;
        try {
            System.IO.Directory.CreateDirectory(Directory);
            var fields = new Dictionary<string, JsonElement>();
            if (System.IO.File.Exists(File)) {
                try {
                    using var doc = JsonDocument.Parse(System.IO.File.ReadAllBytes(File));
                    ReadChoice(doc.RootElement);
                    foreach (var p in doc.RootElement.EnumerateObject()) fields[p.Name] = p.Value.Clone();
                } catch (Exception e) when (e is JsonException or InvalidDataException) {
                    System.IO.File.Copy(File, File + ".damaged", true);
                    fields.Clear();
                }
            }
            fields["language"] = JsonSerializer.SerializeToElement(Code(choice));
            var bytes = JsonSerializer.SerializeToUtf8Bytes(fields, new JsonSerializerOptions { WriteIndented = true });
            temp = Path.Combine(Directory, $".{FileName}.{Guid.NewGuid():N}.tmp");
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough))
                output.Write(bytes);
            System.IO.File.Move(temp, File, true);
            temp = null;
            Damaged = false;
        } catch (Exception e) {
            throw new OperatorError(
                "표시 언어 설정을 저장하지 못했습니다. 이번 실행에만 적용됩니다.",
                "Could not save the display language. It applies until the app closes.", e);
        } finally {
            if (temp != null) try { System.IO.File.Delete(temp); } catch { }
        }
    }
}
