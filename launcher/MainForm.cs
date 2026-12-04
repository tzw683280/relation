using System.Diagnostics;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Relation.Launcher;

public sealed class MainForm : Form
{
    private readonly LauncherConfig _config;
    private readonly LauncherPaths _paths;
    private readonly EventWaitHandle _activateEvent;
    private readonly ApiManager _api;
    private readonly BridgeManager _bridge;
    private readonly CancellationTokenSource _activationCancellation = new();
    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill };
    private readonly Label _status = new()
    {
        Dock = DockStyle.Fill,
        TextAlign = ContentAlignment.MiddleLeft,
        Padding = new Padding(8, 0, 8, 0),
        Text = "正在启动 Relation…",
    };

    private Uri? _frontendUri;
    private bool _allowClose;

    public MainForm(LauncherConfig config, LauncherPaths paths, EventWaitHandle activateEvent)
    {
        _config = config;
        _paths = paths;
        _activateEvent = activateEvent;
        _api = new ApiManager(paths, config);
        _bridge = new BridgeManager(paths, config);

        Text = "Relation";
        Width = 1280;
        Height = 820;
        MinimumSize = new Size(900, 600);
        StartPosition = FormStartPosition.CenterScreen;

        var appIcon = System.Drawing.Icon.ExtractAssociatedIcon(
            System.Windows.Forms.Application.ExecutablePath);
        if (appIcon is not null) Icon = appIcon;

        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 2,
        };
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 28));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.Controls.Add(_status, 0, 0);
        layout.Controls.Add(_webView, 0, 1);
        Controls.Add(layout);

        Load += OnLoad;
        FormClosing += OnFormClosing;
        FormClosed += (_, _) => _activationCancellation.Dispose();
        Shown += (_, _) => StartActivationListener();
    }

    private async void OnLoad(object? sender, EventArgs e)
    {
        try
        {
            _status.Text = "正在检查 WebView2 Runtime…";
            _ = CoreWebView2Environment.GetAvailableBrowserVersionString();

            Directory.CreateDirectory(_paths.WebViewDataDirectory);
            var environment = await CoreWebView2Environment.CreateAsync(
                browserExecutableFolder: null,
                userDataFolder: _paths.WebViewDataDirectory);
            await _webView.EnsureCoreWebView2Async(environment);
            ConfigureWebView();

            _status.Text = "正在启动本机 Relation 服务…";
            await _api.StartAsync(_activationCancellation.Token);

            var apiUri = new Uri(_api.Origin + "/");
            _frontendUri = _config.FrontendOverride ?? apiUri;

            _status.Text = "正在启动本机微信助手…";
            _bridge.FrontendUri = apiUri;
            _bridge.CloudApiUri = apiUri;
            await _bridge.StartAsync(_activationCancellation.Token);

            // 注入本机访问令牌与微信助手地址：只写入 WebView2 页面，不进入 URL 或日志。
            var token = _api.LocalToken.Replace("'", string.Empty);
            var engineUrl = $"http://127.0.0.1:{_bridge.Port}";
            await _webView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
                $"try{{localStorage.setItem('relation.auth.token','{token}');window.__RELATION_ENGINE_URL__='{engineUrl}';}}catch(e){{}}");

            _status.Text = _bridge.ReusedExisting
                ? $"本机服务已就绪（127.0.0.1:{_api.Port}，微信助手 127.0.0.1:{_bridge.Port}）"
                : $"本机服务已就绪（127.0.0.1:{_api.Port}），微信助手已启动";

            _webView.Source = _frontendUri;
        }
        catch (WebView2RuntimeNotFoundException)
        {
            ShowWebView2Missing();
            _allowClose = true;
            Close();
        }
        catch (Exception exception)
        {
            LauncherLog.Error("Launcher 启动失败。", exception);
            MessageBox.Show(
                $"Relation 启动失败：{exception.Message}\n\n日志：{_paths.LogDirectory}",
                "Relation",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            _allowClose = true;
            Close();
        }
    }

    private void ConfigureWebView()
    {
        var core = _webView.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;

        core.NavigationStarting += OnNavigationStarting;
        core.NewWindowRequested += OnNewWindowRequested;
        core.NavigationCompleted += (_, args) =>
        {
            _status.Text = args.IsSuccess
                ? "本机服务已连接"
                : "页面加载失败，请查看日志或重新启动 Relation";
            LauncherLog.Info(
                args.IsSuccess
                    ? "页面加载完成：本机前端"
                    : $"页面加载失败：{args.WebErrorStatus}");
        };
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs args)
    {
        if (!Uri.TryCreate(args.Uri, UriKind.Absolute, out var uri)) return;
        if (uri.Scheme == "about") return;

        if (IsTrustedFrontend(uri)) return;

        args.Cancel = true;
        OpenExternal(uri);
    }

    private void OnNewWindowRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs args)
    {
        args.Handled = true;
        if (!Uri.TryCreate(args.Uri, UriKind.Absolute, out var uri)) return;

        if (IsTrustedFrontend(uri))
        {
            _webView.CoreWebView2?.Navigate(uri.AbsoluteUri);
        }
        else
        {
            OpenExternal(uri);
        }
    }

    private bool IsTrustedFrontend(Uri uri)
    {
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return false;
        if (_frontendUri is null) return false;

        // 只允许本机前端；开发者覆盖配置时只允许该来源的同一端口。
        return uri.Port == _frontendUri.Port &&
               (uri.Host == "127.0.0.1" || uri.Host == "localhost" ||
                string.Equals(uri.Host, _frontendUri.Host, StringComparison.OrdinalIgnoreCase));
    }

    private static void OpenExternal(Uri uri)
    {
        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) return;
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }
        catch (Exception exception)
        {
            LauncherLog.Error("打开外部链接失败。", exception);
        }
    }

    private void StartActivationListener()
    {
        _ = Task.Run(() =>
        {
            while (!_activationCancellation.IsCancellationRequested)
            {
                if (!_activateEvent.WaitOne(500)) continue;
                try
                {
                    BeginInvoke(new Action(ActivateWindow));
                }
                catch
                {
                    // 窗口正在关闭。
                }
            }
        });
    }

    private void ActivateWindow()
    {
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Show();
        Activate();
        BringToFront();
    }

    private void ShowWebView2Missing()
    {
        var result = MessageBox.Show(
            "未检测到 Microsoft Edge WebView2 Runtime。\n\n是否打开微软官方下载页面？安装后重新启动 Relation。",
            "Relation 需要 WebView2",
            MessageBoxButtons.YesNo,
            MessageBoxIcon.Warning);
        if (result == DialogResult.Yes)
        {
            try
            {
                Process.Start(new ProcessStartInfo("https://go.microsoft.com/fwlink/p/?LinkId=2124703")
                {
                    UseShellExecute = true,
                });
            }
            catch (Exception exception)
            {
                LauncherLog.Error("打开 WebView2 下载页面失败。", exception);
            }
        }
    }

    private async void OnFormClosing(object? sender, FormClosingEventArgs e)
    {
        if (_allowClose) return;

        e.Cancel = true;
        _allowClose = true;
        _activationCancellation.Cancel();
        _status.Text = "正在关闭本机服务…";

        // 先停 API，再停依赖它的微信 Bridge，避免残留对已关闭端口的重试请求。
        try
        {
            await _api.DisposeAsync();
        }
        catch (Exception exception)
        {
            LauncherLog.Error("清理本机 API 失败。", exception);
        }

        try
        {
            await _bridge.DisposeAsync();
        }
        catch (Exception exception)
        {
            LauncherLog.Error("清理本机助手失败。", exception);
        }

        Close();
    }
}
