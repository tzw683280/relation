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
    private readonly LauncherPaths _paths;
    private readonly LauncherConfig _config;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(2) };
    private Process? _process;
    private NativeJob? _job;

    public ApiManager(LauncherPaths paths, LauncherConfig config)
    {
        _paths = paths;
        _config = config;
    }

    public int Port { get; private set; }

    public bool ReusedExisting { get; private set; }

    public bool StartedByLauncher => _process is not null && !ReusedExisting;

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

        _process = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
        _process.OutputDataReceived += (_, args) =>
        {
            if (!string.IsNullOrWhiteSpace(args.Data)) LauncherLog.Api(args.Data);
        };
        _process.ErrorDataReceived += (_, args) =>
        {
            if (!string.IsNullOrWhiteSpace(args.Data)) LauncherLog.Api("stderr: " + args.Data);
        };
        _process.Exited += (_, _) =>
        {
            LauncherLog.Info($"本机 API 进程已退出，exitCode={TryGetExitCode(_process)}");
        };

        if (!_process.Start()) throw new InvalidOperationException("无法启动本机 API。");
        _process.BeginOutputReadLine();
        _process.BeginErrorReadLine();

        try
        {
            _job = NativeJob.Create();
            if (!_job.Assign(_process))
            {
                LauncherLog.Error("无法把本机 API 加入 Job Object；退出时将依赖进程树终止。");
            }
        }
        catch (Exception exception)
        {
            LauncherLog.Error("为本机 API 创建 Job Object 失败。", exception);
        }

        LauncherLog.Info($"已启动本机 API：{Origin}");
        await WaitForHealthAsync(cancellationToken);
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
                throw new InvalidOperationException($"本机 Relation API 已在端口 {port} 运行。请先退出已有服务，以免同时打开同一数据目录。");
            LauncherLog.Info($"端口 {port} 已被其他程序占用，继续查找。");
        }

        throw new InvalidOperationException(
            $"从 {_config.ApiPort} 开始的 20 个端口均被占用，无法启动本机 API。");
    }

    private async Task WaitForHealthAsync(CancellationToken cancellationToken)
    {
        var deadline = DateTime.UtcNow.AddSeconds(90);
        while (DateTime.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (_process?.HasExited == true)
            {
                throw new InvalidOperationException(
                    $"本机 API 启动后立即退出，exitCode={_process.ExitCode}。请查看日志。");
            }

            var health = await ProbeHealthAsync(Port, cancellationToken);
            if (health?.IsRelationLocalApi == true && health.DatabaseReady && health.Pid == _process?.Id)
            {
                LauncherLog.Info($"本机 API 健康检查通过：127.0.0.1:{Port}");
                return;
            }

            await Task.Delay(300, cancellationToken);
        }

        throw new TimeoutException("等待本机 API 健康检查超时。首次启动需要初始化本地数据库，请查看日志。");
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
            return new ApiHealth(service, localMode, databaseReady, pid);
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
        if (_process is null)
        {
            _job?.Dispose();
            _job = null;
            return;
        }

        LauncherLog.Info($"停止本机 API：{Port}");
        try
        {
            if (!_process.HasExited)
            {
                _process.StandardInput.Close();
                try
                {
                    await _process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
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
            if (!_process.HasExited) _process.Kill(entireProcessTree: true);
            await _process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception exception)
        {
            LauncherLog.Error("终止本机 API 进程树失败。", exception);
        }
        finally
        {
            _job?.Dispose();
            _job = null;
            _process.Dispose();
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

    public async ValueTask DisposeAsync()
    {
        _http.Dispose();
        await StopAsync();
    }

    private sealed record ApiHealth(string? Service, bool LocalMode, bool DatabaseReady, int Pid)
    {
        public bool IsRelationLocalApi =>
            string.Equals(Service, "relation-local-api", StringComparison.Ordinal) && LocalMode;
    }
}
