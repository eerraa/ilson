using System.ComponentModel;
using System.Diagnostics;
using System.Windows;
using Forms = System.Windows.Forms;

namespace IlsonManager;

internal sealed class TrayController : IDisposable
{
    private readonly MainWindow window;
    private readonly System.Drawing.Icon icon = new(typeof(TrayController), "Console.ico");
    private readonly Forms.NotifyIcon notify = new();
    internal Forms.ContextMenuStrip Menu { get; } = new() { ShowImageMargin = false, ShowCheckMargin = true };
    private bool disposed, hintShown;
    private static string Recovery => Loc.Key("tray.recovery");
    // The watcher's state as a code. The menu text is made from it in the current language.
    private string? recoveryState;
    // Last startup states shown, so a language change can redraw them without asking again.
    private StartupState? appState, serverState;
    private bool appShown, serverShown;

    private readonly LoginStartup startup;
    private Clients? api;
    private bool changingLogon;
    private CancellationTokenSource? recovery;
    internal Forms.ToolStripMenuItem RecoveryItem { get; } = new(Recovery) { CheckOnClick = true };
    internal Forms.ToolStripMenuItem LoginItem { get; } = new(Loc.Key("tray.applogin"));
    internal Forms.ToolStripMenuItem ServerLoginItem { get; } = new(Loc.Key("tray.serverlogin")) { Enabled = false };
    internal Forms.ToolStripMenuItem ExitItem { get; } = new(Loc.Key("tray.exit"));
    internal Forms.ToolStripMenuItem OpenItem { get; } = new(Loc.Key("tray.open"));
    internal Forms.ToolStripMenuItem SettingsItem { get; } = new(Loc.Key("tray.startup"));
    internal string NotifyText => notify.Text;

    public TrayController(MainWindow window, LoginStartup startup, Clients? client = null)
    {
        this.window = window;
        this.startup = startup;
        api = client;
        OpenItem.Click += (_, _) => Open();
        OpenItem.Font = new System.Drawing.Font(Menu.Font, System.Drawing.FontStyle.Bold);
        Menu.Items.Add(OpenItem);
        Menu.Items.Add(new Forms.ToolStripSeparator());
        Menu.Items.Add(ServerLoginItem);
        Menu.Items.Add(LoginItem);
        SettingsItem.Click += window.OpenStartupSettings;
        Menu.Items.Add(SettingsItem);
        Menu.Items.Add(new Forms.ToolStripSeparator());
        Menu.Items.Add(RecoveryItem);
        RecoveryItem.CheckedChanged += (_, _) => {
            StopRecovery();
            ShowRecovery(null);
            if (!RecoveryItem.Checked) return;
            recovery = new CancellationTokenSource();
            _ = Watch(client, recovery.Token);
        };
        RecoveryItem.Checked = true;
        Menu.Items.Add(new Forms.ToolStripSeparator());
        Menu.Items.Add(ExitItem);
        LoginItem.Click += (_, _) => ChangeStartup(!LoginItem.Checked);
        ServerLoginItem.Click += (_, _) => ChangeServerStartup(ServerLoginItem.Checked ? "off" : "on");
        window.AutoStart.Click += OnStartupClick;
        window.ServerAutoStart.Click += OnServerStartupClick;
        window.RefreshStartup += ReadStartup;
        window.Activated += OnActivated;
        Menu.Opening += (_, _) => ReadStartup();
        // Windows may show the window without ever sending Activated.
        ReadStartup();
        ExitItem.Click += (_, _) => {
            window.Closing -= HideOnClose;
            window.Close();
        };
        notify.Text = Loc.Key("app.title");
        Loc.Changed += Relocalize;
        notify.Icon = icon;
        notify.ContextMenuStrip = Menu;
        notify.MouseClick += (_, e) => {
            if (e.Button == Forms.MouseButtons.Left) Open();
        };
        notify.Visible = true;
        window.Closing += HideOnClose;
        window.Closed += OnClosed;
    }

    // Redraw every tray text in the current language. Nothing is asked again and no setting changes.
    internal void Relocalize()
    {
        if (disposed) return;
        OpenItem.Text = Loc.Key("tray.open");
        SettingsItem.Text = Loc.Key("tray.startup");
        ExitItem.Text = Loc.Key("tray.exit");
        notify.Text = Loc.Key("app.title");
        ShowRecovery(recoveryState);
        if (appShown) ShowStartup(window.AutoStart, LoginItem, Loc.Key("tray.applogin"), appState);
        else LoginItem.Text = Loc.Key("tray.applogin");
        if (serverShown) ShowStartup(window.ServerAutoStart, ServerLoginItem, Loc.Key("tray.serverlogin"), serverState);
        else ServerLoginItem.Text = Loc.Key("tray.serverlogin");
    }

    private void ShowRecovery(string? state)
    {
        recoveryState = state;
        RecoveryItem.Text = Recovery + state switch {
            "watching" => Loc.T(" · 감시 중", " · watching"),
            "exiting" => Loc.T(" · 종료 확인 중", " · checking exit"),
            "retry" => Loc.T(" · 재시도 대기", " · waiting to retry"),
            "waiting" => Loc.T(" · 대기 중", " · waiting"),
            "failed" => Loc.T(" · 확인 실패", " · check failed"),
            _ => ""
        };
    }

    private void StopRecovery()
    {
        recovery?.Cancel();
        recovery?.Dispose();
        recovery = null;
    }

    // Observe one live background run. The CLI rechecks ownership and shutdown
    // before starting anything. The process handle is only used for notifications.
    private async Task Watch(Clients? client, CancellationToken token)
    {
        int delay = 1500;
        try {
            while (!token.IsCancellationRequested) {
                try {
                    client ??= new Clients(Settings.Load());
                    var observed = await client.Observe();
                    token.ThrowIfCancellationRequested();
                    if (observed is { } engine) {
                        ShowRecovery("watching");
                        var uptime = Stopwatch.StartNew();
                        try {
                            using var process = Process.GetProcessById(engine.Pid);
                            await process.WaitForExitAsync(token);
                        } catch (ArgumentException) { /* exited before opening the handle */ }
                        catch (InvalidOperationException) { /* exited before subscribing */ }
                        token.ThrowIfCancellationRequested();
                        if (uptime.Elapsed >= TimeSpan.FromMinutes(1)) delay = 1500;
                        ShowRecovery("exiting");
                        for (int attempt = 1; ; attempt++) {
                            await Task.Delay(delay, token);
                            token.ThrowIfCancellationRequested();
                            delay = Math.Min(delay * 2, 60000);
                            try {
                                await client.Recover(engine.Run);
                                break;
                            } catch (OperatorError) when (attempt < 3 && !token.IsCancellationRequested) {
                                ShowRecovery("retry");
                            }
                        }
                        continue;
                    }
                    delay = 1500;
                    ShowRecovery("waiting");
                } catch (Exception) when (!token.IsCancellationRequested) {
                    ShowRecovery("failed");
                }
                await Task.Delay(20000, token);
            }
        } catch (Exception) when (token.IsCancellationRequested) { }
    }

    private void OnActivated(object? sender, EventArgs e) => ReadStartup();
    private void OnStartupClick(object sender, RoutedEventArgs e) => ChangeStartup(window.AutoStart.IsChecked == true);
    private void OnServerStartupClick(object sender, RoutedEventArgs e) =>
        ChangeServerStartup(window.ServerAutoStart.IsChecked == true ? "on" : "off");

    private void ReadStartup()
    {
        ReadAppStartup();
        ChangeServerStartup("status");
    }

    private void ShowStartup(System.Windows.Controls.CheckBox box, Forms.ToolStripMenuItem item,
        string caption, StartupState? status)
    {
        if (item == LoginItem) { appState = status; appShown = true; }
        else { serverState = status; serverShown = true; }
        string suffix = status switch {
            null => Loc.T(" · 확인 실패", " · check failed"),
            { Conflict: true } => Loc.T(" · 등록 충돌", " · conflicting entry"),
            { DisabledByWindows: true } => Loc.T(" · Windows에서 꺼짐", " · turned off in Windows"),
            { Warning: true } => Loc.T(" · 확인 필요", " · needs checking"),
            _ => ""
        };
        bool available = status is { Conflict: false };
        box.IsEnabled = item.Enabled = available;
        box.IsChecked = available ? status!.Registered : null;
        item.Checked = available && status!.Registered;
        box.Content = caption + suffix;
        item.Text = caption + suffix;
    }

    private async void ChangeServerStartup(string action)
    {
        if (disposed || changingLogon) return;
        changingLogon = true;
        window.ServerAutoStart.IsEnabled = ServerLoginItem.Enabled = false;
        StartupState? state = null;
        try {
            api ??= new Clients(Settings.Load());
            state = await api.Logon(action);
            if (action != "status" && state.Registered != (action == "on"))
                throw new OperatorError("로그인 시 서버 시작 설정의 변경을 확인하지 못했습니다.",
                    "Could not confirm the change to starting the server at sign-in.");
        } catch (Exception ex) {
            if (!disposed && action != "status") {
                Forms.MessageBox.Show(ex is OperatorError ? ex.Message : Loc.T("로그인 시 서버 시작 설정을 바꾸지 못했습니다.",
                        "Could not change starting the server at sign-in."),
                    Loc.Key("app.title"), Forms.MessageBoxButtons.OK, Forms.MessageBoxIcon.Warning);
                try { state = await api!.Logon("status"); } catch { state = null; }
            }
        } finally {
            changingLogon = false;
            if (!disposed) ShowStartup(window.ServerAutoStart, ServerLoginItem, Loc.Key("tray.serverlogin"), state);
        }
    }

    private void ChangeStartup(bool enabled)
    {
        try { startup.Set(enabled); }
        catch (Exception e) {
            Forms.MessageBox.Show(e is OperatorError ? e.Message : Loc.T("Windows 시작 프로그램 설정을 바꿀 수 없습니다.",
                    "Could not change the Windows startup setting."),
                Loc.Key("app.title"), Forms.MessageBoxButtons.OK, Forms.MessageBoxIcon.Warning);
        }
        ReadAppStartup();
    }

    private void ReadAppStartup()
    {
        StartupState? state;
        try { state = startup.Status(); }
        catch (OperatorError) { state = new(false, false, true); }
        catch { state = null; }
        ShowStartup(window.AutoStart, LoginItem, Loc.Key("tray.applogin"), state);
    }

    private void HideOnClose(object? sender, CancelEventArgs e)
    {
        e.Cancel = true;
        window.Hide();
        // Closing the window is not quitting: say so once per run.
        if (!hintShown && !disposed) {
            hintShown = true;
            notify.ShowBalloonTip(5000, Loc.T("일손 관리는 트레이에서 계속 실행됩니다", "Ilson Manager keeps running in the tray"),
                Loc.T("창만 닫았습니다. 서버 상태는 바뀌지 않습니다. 앱을 끝내려면 트레이 메뉴의 ‘관리 앱 종료’를 쓰세요.",
                    "Only the window was closed. The server did not change. To quit the app, use ‘Exit the manager’ in the tray menu."),
                Forms.ToolTipIcon.None);
        }
    }

    internal void Open()
    {
        if (disposed) return;
        bool hidden = !window.IsVisible;
        if (hidden) window.Show();
        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
        var target = window.OwnedWindows.OfType<Window>().FirstOrDefault(w => w.IsVisible) ?? window;
        target.Activate();
        if (hidden) window.RefreshAfterRestore();
    }

    private void OnClosed(object? sender, EventArgs e) => Dispose();

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        Loc.Changed -= Relocalize;
        StopRecovery();
        window.Closing -= HideOnClose;
        window.Closed -= OnClosed;
        window.AutoStart.Click -= OnStartupClick;
        window.ServerAutoStart.Click -= OnServerStartupClick;
        window.RefreshStartup -= ReadStartup;
        window.Activated -= OnActivated;
        notify.Visible = false;
        notify.Dispose();
        Menu.Dispose();
        icon.Dispose();
    }
}
