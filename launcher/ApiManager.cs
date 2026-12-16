using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Relation.Launcher;

/// <summary>
/// 启动并监督本机 Hono API（runtime/node/node.exe api/dist/index.js）。
///
/// 安全模型：
/// - 只监听 127.0.0.1；
/// - 每次启动生成随机访问令牌，只通过进程环境变量注入，不写入命令行与日志；
/// - 令牌由 Launcher 注入 WebView2 页面（localStorage），前端据此访问本机 API。
/// </summary>
public sealed class ApiManager : IAsyncDisposable
{
    /// <summary>单次运行周期内最多自动重启次数，避免崩溃循环导致无限重启。</summary>
    private const int MaxAutoRestarts = 3;

    /// <summary>重启前等待端口释放的最大探测次数（每次 500ms）。</summary>
    private const int MaxPortWaitAttempts = 16;

    private readonly LauncherPaths _paths;
    private readonly LauncherConfig _config;
    private readonly HttpClient _http = new(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(2) };
    private readonly Queue<string> _recentOutput = new();
    private readonly object _outputGate = new();
    private readonly object _lifecycle = new();
    private readonly CancellationTokenSource _lifetime = new();
    private Process? _process;
    private NativeJob? _job;
    private Task? _restartTask;
    private bool _stopping;
    private bool _healthy;
    private int _autoRestarts;

    public ApiManager(LauncherPaths paths, LauncherConfig config)
    {
        _paths = paths;
        _config = config;
    }

    /// <summary>自动恢复过程中的状态文案；由 Launcher 切回 UI 线程显示。</summary>
    public event Action<string>? StatusChanged;

    /// <summary>自动恢复失败，需要用户手动重试；参数为最近一次失败原因。</summary>
    public event Action<string>? RecoveryFailed;

    public int Port { get; private set; }

    public bool ReusedExisting { get; private set; }

    public bool StartedByLauncher => _process is not null && !ReusedExisting;

    /// <summary>本机 API 上报的启动期提示（如数据密钥缺失）；健康检查通过后填充。</summary>
    public IReadOnlyList<string> Warnings { get; private set; } = Array.Empty<string>();

    public string LocalToken { get; } =
        Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();

    public string Origin => $"http://127.0.0.1:{Port.ToString(CultureInfo.InvariantCulture)}";

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        var port = await FindFreePortAsync(cancellationToken);
        Port = port;

        if (!File.Exists(_paths.ApiScript))
        {
            throw new InvalidOperationException(
                $"未找到本机 API：{_paths.ApiScript}。请重新安装 Relation。");
        }

        LaunchProcess(port);
        await WaitForHealthAsync(cancellationToken, TimeSpan.FromSeconds(90));
        _healthy = true;
    }

    /// <summary>启动一个本机 API 进程；复用同一个访问令牌，重启后前端无需重新获取。</summary>
    private void LaunchProcess(int port)
    {
        if (_stopping) throw new OperationCanceledException();

        var startInfo = new ProcessStartInfo
        {
            FileName = _paths.NodeExe,
            Arguments = $"\"{_paths.ApiScript}\"",
            WorkingDirectory = _paths.ApiDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };

        var env = startInfo.Environment;
        env["NODE_ENV"] = "production";
        env["PORT"] = port.ToString(CultureInfo.InvariantCulture);
        env["RELATION_LOCAL_MODE"] = "true";
        env["RELATION_SHUTDOWN_ON_STDIN_END"] = "true";
        env["RELATION_DATA_DIR"] = _paths.DataDirectory;
        env["RELATION_WEB_ROOT"] = _paths.WebRoot;
        env["RELATION_LOCAL_API_TOKEN"] = LocalToken;
        env["RELATION_MIGRATIONS_DIR"] = _paths.ApiMigrationsDirectory;
        env["WECHAT_ENGINE_URL"] = $"http://127.0.0.1:{_config.EnginePort.ToString(CultureInfo.InvariantCulture)}";
        env["WECHAT_ENGINE_TOKEN_FILE"] = Path.Combine(_paths.LocalEngineDirectory, ".bridge-token");

        var process = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
        process.OutputDataReceived += (_, args) =>
        {
            if (string.IsNullOrWhiteSpace(args.Data)) return;
            RememberOutput(args.Data);
            LauncherLog.Api(args.Data);
        };
        process.ErrorDataReceived += (_, args) =>
        {
            if (string.IsNullOrWhiteSpace(args.Data)) return;
            RememberOutput(args.Data);
            LauncherLog.Api("stderr: " + args.Data);
        };
        process.Exited += (_, _) => OnProcessExited(process);

        if (!process.Start()) throw new InvalidOperationException("无法启动本机 API。");
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();

        _process = process;
        _job = TryCreateJob(process);
        LauncherLog.Info($"已启动本机 API：{Origin}");
    }

    private static NativeJob? TryCreateJob(Process process)
    {
        try
        {
            var job = NativeJob.Create();
            if (!job.Assign(process))
            {
                LauncherLog.Error("无法把本机 API 加入 Job Object；退出时将依赖进程树终止。");
                job.Dispose();
                return null;
            }
            return job;
        }
        catch (Exception exception)
        {
            LauncherLog.Error("为本机 API 创建 Job Object 失败。", exception);
            return null;
        }
    }

    /// <summary>只在「启动成功之后」意外退出时才自动恢复；启动阶段的失败由启动流程直接报错。</summary>
    private void OnProcessExited(Process process)
    {
        LauncherLog.Info($"本机 API 进程已退出，exitCode={TryGetExitCode(process)}");
        lock (_lifecycle)
        {
            if (_stopping || !_healthy || _restartTask is { IsCompleted: false }) return;
            _restartTask = Task.Run(AutoRestartAsync);
        }
    }

    /// <summary>用户手动重试：重置计数后重新走一次自动恢复（手动触发，不算无限重启）。</summary>
    public void Retry()
    {
        lock (_lifecycle)
        {
            if (_stopping || _restartTask is { IsCompleted: false }) return;
            _autoRestarts = 0;
            _healthy = true;
            _restartTask = Task.Run(AutoRestartAsync);
        }
    }

    /// <summary>
    /// 自动恢复：原端口 + 原令牌重启，最多 MaxAutoRestarts 次。
    /// 同端口可以保证 WebView2 页面来源不变，前端令牌继续有效；
    /// 端口一直被占用或进程反复退出时停止重试，交给用户手动重试。
    /// </summary>
    private async Task AutoRestartAsync()
    {
        var token = _lifetime.Token;
        string? lastError = null;
        try
        {
            while (!token.IsCancellationRequested && _autoRestarts < MaxAutoRestarts)
            {
                _autoRestarts++;
                ReportStatus($"本机服务意外退出，正在自动恢复（第 {_autoRestarts}/{MaxAutoRestarts} 次）…");
                DisposeProcess();

                if (!await WaitForPortReleaseAsync(Port, token))
                {
                    lastError = $"端口 {Port} 仍被其他程序占用";
                    LauncherLog.Error($"本机服务自动恢复跳过：端口 {Port} 仍被占用。");
                }
                else
                {
                    try
                    {
                        LaunchProcess(Port);
                        await WaitForHealthAsync(token, TimeSpan.FromSeconds(45));
                        ReportStatus($"本机服务已恢复（127.0.0.1:{Port}）");
                        return;
                    }
                    catch (OperationCanceledException)
                    {
                        throw;
                    }
                    catch (Exception exception)
                    {
                        lastError = exception.Message;
                        LauncherLog.Error($"本机服务自动恢复第 {_autoRestarts} 次失败。", exception);
                    }
                }

                if (_autoRestarts < MaxAutoRestarts)
                {
                    await Task.Delay(TimeSpan.FromSeconds(2), token);
                }
            }

            if (!token.IsCancellationRequested)
            {
                _healthy = false;
                ReportStatus("本机服务已停止，自动恢复失败，可重试。");
                RecoveryFailed?.Invoke(lastError ?? "本机服务多次异常退出");
            }
        }
        catch (OperationCanceledException)
        {
            // 退出过程中取消，不需要提示。
        }
        finally
        {
            lock (_lifecycle) _restartTask = null;
        }
    }

    private static async Task<bool> WaitForPortReleaseAsync(int port, CancellationToken token)
    {
        for (var attempt = 0; attempt < MaxPortWaitAttempts; attempt++)
        {
            token.ThrowIfCancellationRequested();
            if (!await IsPortOpenAsync(port, token)) return true;
            await Task.Delay(500, token);
        }
        return false;
    }

    private void ReportStatus(string text)
    {
        LauncherLog.Info(text);
        try
        {
            StatusChanged?.Invoke(text);
        }
        catch
        {
            // 界面已关闭时忽略。
        }
    }

    /// <summary>释放当前进程与 Job；未退出的进程会被终止，避免残留第二个服务实例。</summary>
    private void DisposeProcess()
    {
        var process = Interlocked.Exchange(ref _process, null);
        var job = Interlocked.Exchange(ref _job, null);
        // Job 句柄关闭会带走仍在运行的子进程，防止端口被旧进程继续占用。
        job?.Dispose();
        if (process is null) return;
        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch (Exception exception)
        {
            LauncherLog.Error("终止旧的本机 API 进程失败。", exception);
        }
        finally
        {
            process.Dispose();
        }
    }

    private async Task<int> FindFreePortAsync(CancellationToken cancellationToken)
    {
        for (var port = _config.ApiPort; port < _config.ApiPort + 20; port++)
        {
            if (!await IsPortOpenAsync(port, cancellationToken))
            {
                return port;
            }

            var health = await ProbeHealthAsync(port, cancellationToken);
            if (health?.IsRelationLocalApi == true)
            {
                throw new InvalidOperationException(
                    $"本机 Relation 服务已在端口 {port} 运行（可能是上次没有正常退出的残留进程）。" +
                    "请在任务管理器中结束残留的 node.exe，或重启电脑后再启动 Relation；" +
                    "不要删除数据目录，以免丢失已有数据。");
            }
            LauncherLog.Info($"端口 {port} 已被其他程序占用，继续查找。");
        }

        throw new InvalidOperationException(
            $"从 {_config.ApiPort} 开始的 20 个端口均被占用，无法启动本机 API。");
    }

    private async Task WaitForHealthAsync(CancellationToken cancellationToken, TimeSpan timeout)
    {
        var process = _process;
        var deadline = DateTime.UtcNow.Add(timeout);
        while (DateTime.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (process is null || process.HasExited)
            {
                throw new InvalidOperationException(
                    WithLastOutput(
                        $"本机服务启动后立即退出，exitCode={TryGetExitCode(process)}。请查看日志。"));
            }

            var health = await ProbeHealthAsync(Port, cancellationToken);
            // 必须确认响应的 PID 就是自己刚启动的进程，避免连到残留实例。
            if (health?.IsRelationLocalApi == true && health.DatabaseReady && health.Pid == process.Id)
            {
                Warnings = health.Warnings;
                LauncherLog.Info($"本机 API 健康检查通过：127.0.0.1:{Port}");
                return;
            }

            await Task.Delay(300, cancellationToken);
        }

        throw new TimeoutException(
            WithLastOutput("等待本机服务启动超时。首次启动需要初始化本地数据库，请查看日志。"));
    }

    private async Task<ApiHealth?> ProbeHealthAsync(int port, CancellationToken cancellationToken)
    {
        try
        {
            using var response = await _http.GetAsync(
                $"http://127.0.0.1:{port}/health",
                cancellationToken);
            if (!response.IsSuccessStatusCode) return null;

            var json = await response.Content.ReadAsStringAsync(cancellationToken);
            using var document = JsonDocument.Parse(json);
            if (!document.RootElement.TryGetProperty("data", out var data)) return null;
            var service = data.TryGetProperty("service", out var serviceValue)
                ? serviceValue.GetString()
                : null;
            var localMode = data.TryGetProperty("localMode", out var modeValue) &&
                            modeValue.ValueKind == JsonValueKind.True;
            var databaseReady = data.TryGetProperty("db", out var dbValue) && dbValue.GetString() == "up";
            var pid = data.TryGetProperty("pid", out var pidValue) ? pidValue.GetInt32() : 0;
            var warnings = new List<string>();
            if (data.TryGetProperty("warnings", out var warningsValue) &&
                warningsValue.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in warningsValue.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.String) continue;
                    var text = item.GetString();
                    if (!string.IsNullOrWhiteSpace(text)) warnings.Add(text!);
                }
            }

            return new ApiHealth(service, localMode, databaseReady, pid, warnings);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return null;
        }
        catch
        {
            return null;
        }
    }

    private static async Task<bool> IsPortOpenAsync(int port, CancellationToken cancellationToken)
    {
        using var client = new TcpClient();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromMilliseconds(350));
        try
        {
            await client.ConnectAsync(IPAddress.Loopback, port, timeout.Token);
            return true;
        }
        catch
        {
            return false;
        }
    }

    public async Task StopAsync()
    {
        // 先阻止自动恢复继续拉起新进程，再走正常的优雅关闭。
        _stopping = true;
        _healthy = false;
        _lifetime.Cancel();

        var restart = _restartTask;
        if (restart is not null)
        {
            try
            {
                await Task.WhenAny(restart, Task.Delay(TimeSpan.FromSeconds(3)));
            }
            catch
            {
                // 恢复任务本身失败不影响关闭。
            }
        }

        var process = _process;
        if (process is null)
        {
            _job?.Dispose();
            _job = null;
            return;
        }

        LauncherLog.Info($"停止本机 API：{Port}");
        try
        {
            if (!process.HasExited)
            {
                process.StandardInput.Close();
                try
                {
                    await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
                }
                catch (TimeoutException)
                {
                    // 数据库收尾超时，终止自己启动的进程树。
                }
            }
        }
        catch (Exception exception)
        {
            LauncherLog.Error("优雅停止本机 API 失败，准备终止进程树。", exception);
        }

        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception exception)
        {
            LauncherLog.Error("终止本机 API 进程树失败。", exception);
        }
        finally
        {
            _job?.Dispose();
            _job = null;
            process.Dispose();
            _process = null;
            LauncherLog.Info("本机 API 已停止。");
        }
    }

    private static string TryGetExitCode(Process? process)
    {
        try
        {
            return process?.HasExited == true
                ? process.ExitCode.ToString(CultureInfo.InvariantCulture)
                : "unknown";
        }
        catch
        {
            return "unknown";
        }
    }

    /// <summary>只保留最近若干行输出，用来在启动失败时给出可读原因。</summary>
    private void RememberOutput(string line)
    {
        var trimmed = line.Length > 400 ? line[..400] : line;
        lock (_outputGate)
        {
            _recentOutput.Enqueue(trimmed);
            while (_recentOutput.Count > 20) _recentOutput.Dequeue();
        }
    }

    /// <summary>把最近一条输出附加到异常信息上，避免用户只能看到 exitCode。</summary>
    private string WithLastOutput(string message)
    {
        string? last;
        lock (_outputGate)
        {
            last = _recentOutput.Count == 0 ? null : _recentOutput.Last();
        }
        return last is null ? message : $"{message}{Environment.NewLine}最近日志：{last}";
    }

    public async ValueTask DisposeAsync()
    {
        // 先停服务（会取消可能正在进行的自动恢复），再释放 HttpClient。
        await StopAsync();
        _http.Dispose();
    }

    private sealed record ApiHealth(
        string? Service,
        bool LocalMode,
        bool DatabaseReady,
        int Pid,
        IReadOnlyList<string> Warnings)
    {
        public bool IsRelationLocalApi =>
            string.Equals(Service, "relation-local-api", StringComparison.Ordinal) && LocalMode;
    }
}
