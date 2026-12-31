using System.Diagnostics;
using System.Text;
using System.Text.Json;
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
    private bool _hostRenderPaused;

    /// <summary>服务就绪后的状态文案；页面加载完成时复用，保留引擎/数据提示。</summary>
    private string _readyStatus = "本机服务已连接";

    public MainForm(LauncherConfig config, LauncherPaths paths, EventWaitHandle activateEvent)
    {
        _config = config;
        _paths = paths;
        _activateEvent = activateEvent;
        _api = new ApiManager(paths, config);
        _api.StatusChanged += OnApiStatusChanged;
        _api.RecoveryFailed += OnApiRecoveryFailed;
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
        Resize += OnResize;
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

            // 微信助手只影响微信读取能力；它启动失败时界面与本地数据仍应可用，
            // 因此这里只记录原因并在状态栏提示，不让整个应用退出。
            string? engineError = null;
            try
            {
                await _bridge.StartAsync(_activationCancellation.Token);
            }
            catch (Exception exception)
            {
                engineError = exception.Message;
                LauncherLog.Error("本机微信助手启动失败（界面与本地数据仍可使用）。", exception);
            }

            // 注入本机访问令牌与微信助手地址：只写入 WebView2 页面，不进入 URL 或日志。
            var token = _api.LocalToken.Replace("'", string.Empty);
            var enginePort = _bridge.Port > 0 ? _bridge.Port : _config.EnginePort;
            var engineUrl = $"http://127.0.0.1:{enginePort}";
            await _webView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
                $"try{{if(window.top===window&&location.origin==='{_api.Origin}'){{localStorage.setItem('relation.auth.token','{token}');window.__RELATION_ENGINE_URL__='{engineUrl}';}}}}catch(e){{}}");

            _status.Text = BuildStatusText(engineError);

            _webView.Source = _frontendUri;
        }
        catch (WebView2RuntimeNotFoundException)
        {
            ShowWebView2Missing();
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
            Close();
        }
    }

    /// <summary>
    /// 最小化时只暂停背景动画，不挂起页面脚本。
    /// 分析、导入和任务进度继续在页面内运行。
    /// </summary>
    private async void OnResize(object? sender, EventArgs e)
    {
        if (_webView.CoreWebView2 is null || _allowClose) return;
        var paused = WindowState == FormWindowState.Minimized;
        if (paused == _hostRenderPaused) return;
        _hostRenderPaused = paused;
        try
        {
            await _webView.CoreWebView2.ExecuteScriptAsync(
                paused
                    ? "document.documentElement.dataset.hostPaused='true'"
                    : "delete document.documentElement.dataset.hostPaused");
        }
        catch (Exception exception)
        {
            LauncherLog.Info($"更新窗口渲染状态失败：{exception.GetType().Name}");
        }
    }

    /// <summary>把后台回调切回 UI 线程；窗口已关闭时直接忽略。</summary>
    private void RunOnUi(Action action)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try
        {
            BeginInvoke(action);
        }
        catch
        {
            // 窗口正在关闭。
        }
    }

    private void OnApiStatusChanged(string text)
    {
        RunOnUi(() =>
        {
            _readyStatus = text;
            _status.Text = text;
        });
    }

    private void OnApiRecoveryFailed(string reason)
    {
        RunOnUi(() => PromptApiRecovery(reason));
    }

    /// <summary>
    /// 自动恢复失败后的手动重试入口。
    /// 只重启本机服务进程，不会清空数据，也不会重新提交正在进行的 AI 请求。
    /// </summary>
    private void PromptApiRecovery(string reason)
    {
        if (_allowClose || IsDisposed) return;

        var result = MessageBox.Show(
            $"本机服务多次异常退出，自动恢复失败。\n\n原因：{reason}\n\n" +
            "已保存的聊天记录、分析进度与设置仍在本机，不会被删除或重置。\n" +
            "重试只会重新启动本机服务，不会自动重新提交 AI 请求。\n\n" +
            "可以点击「重试」再次尝试；如果仍然失败，请关闭 Relation 后重新打开，或查看日志。",
            "Relation 服务异常",
            MessageBoxButtons.RetryCancel,
            MessageBoxIcon.Warning);

        if (result == DialogResult.Retry)
        {
            _status.Text = "正在重试启动本机服务…";
            _api.Retry();
        }
        else
        {
            _status.Text = "本机服务已停止；已保存的数据仍在本机，可关闭后重新启动 Relation";
        }
    }

    /// <summary>生成就绪状态文案；页面加载完成后会恢复这条文案，而不是覆盖成通用提示。</summary>
    private string BuildStatusText(string? engineError)
    {
        var baseText = engineError is null
            ? _bridge.ReusedExisting
                ? $"本机服务已就绪（127.0.0.1:{_api.Port}，微信助手 127.0.0.1:{_bridge.Port}）"
                : $"本机服务已就绪（127.0.0.1:{_api.Port}），微信助手已启动"
            : $"本机服务已就绪（127.0.0.1:{_api.Port}），微信助手未启动：{engineError}";

        var warning = _api.Warnings.Count > 0 ? _api.Warnings[0] : null;
        _readyStatus = warning is null ? baseText : $"{baseText}｜提示：{warning}（详见日志）";
        return _readyStatus;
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
                ? _readyStatus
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

        await CleanupWechatCacheAsync();

        Close();
    }

    /// <summary>
    /// 正常退出时清理过期的微信解密缓存。
    /// 只删除超过阈值的账号目录；仍在使用的缓存由 Python 侧占用探测保留。
    /// 失败只记通用日志，不输出账号目录或账号标识。
    /// </summary>
    private async Task CleanupWechatCacheAsync()
    {
        var script = Path.Combine(_paths.LocalEngineDirectory, "wechat_cache.py");
        if (!File.Exists(script) || !File.Exists(_paths.PythonExe)) return;

        try
        {
            var startInfo = new ProcessStartInfo
            {
                FileName = _paths.PythonExe,
                Arguments = $"\"{script}\" cleanup",
                WorkingDirectory = _paths.LocalEngineDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                StandardOutputEncoding = Encoding.UTF8,
            };
            using var process = Process.Start(startInfo);
            if (process is null) return;

            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            try
            {
                var output = await process.StandardOutput.ReadToEndAsync(timeout.Token);
                await process.WaitForExitAsync(timeout.Token);
                var deleted = 0;
                try
                {
                    using var document = JsonDocument.Parse(output.Trim());
                    if (document.RootElement.TryGetProperty("data", out var data) &&
                        data.TryGetProperty("deleted", out var value) &&
                        value.TryGetInt32(out var count))
                    {
                        deleted = count;
                    }
                }
                catch (JsonException)
                {
                    // 引擎输出不可解析时只记录通用结果。
                }
                LauncherLog.Info($"微信解密缓存清理完成：删除 {deleted} 个过期目录");
            }
            catch (OperationCanceledException)
            {
                try
                {
                    process.Kill(entireProcessTree: true);
                }
                catch
                {
                    // 进程可能已自行退出。
                }
                LauncherLog.Info("微信解密缓存清理超时（已忽略）。");
            }
        }
        catch (Exception)
        {
            LauncherLog.Error("微信解密缓存清理失败（已忽略）。");
        }
    }
}
