namespace IlsonManager;
public partial class App : System.Windows.Application
{
    internal const string InstanceName = @"Local\Ilson.Manager.Open";
    private EventWaitHandle? reopen;
    private RegisteredWaitHandle? listener;
    private TrayController? tray;

    protected override void OnStartup(System.Windows.StartupEventArgs e)
    {
        base.OnStartup(e);
        if (MainWindow != null) return;

        bool atLogon = e.Args is [LoginStartup.Argument];
        // A delayed Windows startup launch must not reopen a window the user hid.
        reopen = new EventWaitHandle(false, EventResetMode.AutoReset, InstanceName, out bool first);
        if (!first) {
            if (!atLogon) reopen.Set();
            Shutdown();
            return;
        }

        // Follow the saved choice, or Windows when there is none or it cannot be read.
        Loc.Apply(LanguageSettings.Current.Load());
        var window = new MainWindow();
        MainWindow = window;
        ShutdownMode = System.Windows.ShutdownMode.OnMainWindowClose;
        tray = new TrayController(window, new LoginStartup());
        listener = ThreadPool.RegisterWaitForSingleObject(reopen, (_, _) =>
            Dispatcher.InvokeAsync(() => tray?.Open()), null, Timeout.Infinite, false);
        if (!atLogon) window.Show();
    }

    protected override void OnExit(System.Windows.ExitEventArgs e)
    {
        listener?.Unregister(null);
        reopen?.Dispose();
        tray?.Dispose();
        tray = null;
        base.OnExit(e);
    }
}
