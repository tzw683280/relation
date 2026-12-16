using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;

namespace Relation.Launcher;

/// <summary>
/// 启动并监督 runtime/node/node.exe bridge.mjs。
/// 如果目标端口上已有身份匹配的 Relation 引擎，则复用，不启动第二个实例。
/// </summary>
public sealed class BridgeManager : IAsyncDisposable
{
    private readonly LauncherPaths _paths;
    private readonly LauncherConfig _config;
    private readonly HttpClient _http = new(new HttpClientHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(1) };
    private Process? _process;
    private NativeJob? _job;

    public BridgeManager(LauncherPaths paths, LauncherConfig config)
    {
        _paths = paths;
        _config = config;
    }

    public int Port { get; private set; }
    public bool ReusedExisting { get; private set; }
    public bool StartedByLauncher => _process is not null && !ReusedExisting;

    /// <summary>本机前端来源（本机 API 地址）；启动前由 Launcher 设置。</summary>
    public Uri? FrontendUri { get; set; }

    /// <summary>本机 API 地址；Bridge 只向该地址校验 device 配对/解绑，不再连接云端。</summary>
    public Uri? CloudApiUri { get; set; }

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        var frontendUri = FrontendUri
            ?? throw new InvalidOperationException("未设置本机前端地址。");
        var cloudApiUri = CloudApiUri
            ?? throw new InvalidOperationException("未设置本机 API 地址。");

        var apiOrigin = cloudApiUri.GetLeftPart(UriPartial.Authority);
        var (port, reuse) = await FindPortAsync(apiOrigin, cancellationToken);
        Port = port;
        ReusedExisting = reuse;

        if (reuse)
        {
            LauncherLog.Info($"复用现有 Relation 引擎：127.0.0.1:{port}");
            return;
        }

        var startInfo = new ProcessStartInfo
        {
            FileName = _paths.NodeExe,
            Arguments = $"\"{_paths.BridgeScript}\"",
            WorkingDirectory = _paths.LocalEngineDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        startInfo.Environment["RELATION_ENGINE_PYTHON"] = _paths.PythonExe;
        startInfo.Environment["RELATION_ALLOWED_ORIGINS"] = frontendUri.GetLeftPart(UriPartial.Authority);
        startInfo.Environment["RELATION_CLOUD_API_URL"] = cloudApiUri.GetLeftPart(UriPartial.Authority);
        startInfo.Environment["RELATION_ENGINE_PORT"] = port.ToString(CultureInfo.InvariantCulture);
        startInfo.Environment["RELATION_ENGINE_NAME"] = "Relation Launcher";

        _process = new Process { StartInfo = startInfo, EnableRaisingEvents = true };
        _process.OutputDataReceived += (_, args) =>
        {
            if (!string.IsNullOrWhiteSpace(args.Data)) LauncherLog.Bridge(args.Data);
        };
        _process.ErrorDataReceived += (_, args) =>
        {
            if (!string.IsNullOrWhiteSpace(args.Data)) LauncherLog.Bridge("stderr: " + args.Data);
        };
        _process.Exited += (_, _) =>
        {
            LauncherLog.Info($"Bridge 进程已退出，exitCode={(TryGetExitCode(_process))}");
        };

        if (!_process.Start()) throw new InvalidOperationException("无法启动内置 Node Bridge。");
        _process.BeginOutputReadLine();
        _process.BeginErrorReadLine();

        try
        {
            _job = NativeJob.Create();
            if (!_job.Assign(_process))
            {
                LauncherLog.Error("无法把 Bridge 加入 Job Object；退出时将依赖进程树终止。");
            }
        }
        catch (Exception exception)
        {
            LauncherLog.Error("创建 Job Object 失败；退出时将依赖进程树终止。", exception);
        }

        LauncherLog.Info($"已启动 Bridge：127.0.0.1:{port}");
        await WaitForHealthAsync(port, apiOrigin, cancellationToken);
    }

    private async Task<(int Port, bool Reuse)> FindPortAsync(string apiOrigin, CancellationToken cancellationToken)
    {
        for (var port = _config.EnginePort; port < _config.EnginePort + 20; port++)
        {
            if (await IsPortOpenAsync(port, cancellationToken))
            {
                var health = await ProbeHealthAsync(port, cancellationToken);
                if (health?.Matches(apiOrigin) == true)
                {
                    return (port, true);
                }
                LauncherLog.Info($"端口 {port} 已被其他程序占用，继续查找。");
                continue;
            }

            return (port, false);
        }

        throw new InvalidOperationException(
            $"从 {_config.EnginePort} 开始的 20 个端口均被占用，无法启动本机助手。");
    }

    private async Task WaitForHealthAsync(int port, string apiOrigin, CancellationToken cancellationToken)
    {
        var deadline = DateTime.UtcNow.AddSeconds(20);
        while (DateTime.UtcNow < deadline)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (_process?.HasExited == true)
            {
                throw new InvalidOperationException(
                    $"本机助手启动后立即退出，exitCode={_process.ExitCode}。请查看日志。");
            }

            var health = await ProbeHealthAsync(port, cancellationToken);
            if (health?.Matches(apiOrigin) == true && health.Pid == _process?.Id)
            {
                LauncherLog.Info($"Bridge 健康检查通过：version={health.Version}");
                return;
            }

            await Task.Delay(300, cancellationToken);
        }

        throw new TimeoutException("等待本机助手健康检查超时。请查看日志确认 Node/Python 是否可启动。");
    }

    private async Task<EngineHealth?> ProbeHealthAsync(int port, CancellationToken cancellationToken)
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
            var engine = data.TryGetProperty("engine", out var engineValue)
                ? engineValue.GetString()
                : null;
            var version = data.TryGetProperty("version", out var versionValue)
                ? versionValue.GetString()
                : null;
            var apiOrigin = data.TryGetProperty("apiOrigin", out var originValue) ? originValue.GetString() : null;
            var pid = data.TryGetProperty("pid", out var pidValue) ? pidValue.GetInt32() : 0;
            var qqClientStatus = data.TryGetProperty("qqClientStatus", out var qqValue) && qqValue.ValueKind == JsonValueKind.True;
            return new EngineHealth(engine, version, apiOrigin, pid, qqClientStatus);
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

        LauncherLog.Info($"停止 Bridge：{Port}");
        try
        {
            if (!_process.HasExited)
            {
                _process.CloseMainWindow();
                try
                {
                    await _process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2));
                }
                catch (TimeoutException)
                {
                    // Node 没有可见窗口，继续强制终止自己的进程树。
                }
            }
        }
        catch (Exception exception)
        {
            LauncherLog.Error("优雅停止 Bridge 失败，准备终止进程树。", exception);
        }

        try
        {
            if (!_process.HasExited) _process.Kill(entireProcessTree: true);
            await _process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception exception)
        {
            LauncherLog.Error("终止 Bridge 进程树失败。", exception);
        }
        finally
        {
            _job?.Dispose();
            _job = null;
            _process.Dispose();
            _process = null;
            LauncherLog.Info("Bridge 已停止。");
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

    private sealed record EngineHealth(string? Engine, string? Version, string? ApiOrigin, int Pid, bool QqClientStatus)
    {
        public bool Matches(string apiOrigin) =>
            string.Equals(Engine, "relation-wechat-engine", StringComparison.Ordinal) &&
            string.Equals(ApiOrigin, apiOrigin, StringComparison.Ordinal) && QqClientStatus;
    }
}
