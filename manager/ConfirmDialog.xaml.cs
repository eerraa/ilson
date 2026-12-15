using System.Windows;

namespace IlsonManager;

// Immediate actions only. Cancel has the focus and Esc. Enter presses the focused button.
public partial class ConfirmDialog : Window
{
    internal ConfirmDialog(string title, string body, string verb)
    {
        InitializeComponent();
        Ui.Fit(this);
        Title = Heading.Text = title;
        Body.Text = body;
        Act.Content = verb; // App-defined verbs only, in both languages without access keys.
        Loaded += (_, _) => Cancel.Focus();
    }

    private void CancelClick(object sender, RoutedEventArgs e) => DialogResult = false;
    private void ActClick(object sender, RoutedEventArgs e) => DialogResult = true;

    internal static bool Ask(Window owner, string title, string body, string verb) =>
        new ConfirmDialog(title, body, verb) { Owner = owner.IsVisible ? owner : null }.ShowDialog() == true;
}
