namespace Relation.Launcher;

/// <summary>
/// 解析程序目录与用户数据目录。程序目录必须包含 runtime/node、runtime/python、
/// local-engine 与 api/dist/index.js。
///
/// 用户数据放在 %LOCALAPPDATA%\Relation 下，不放进程序目录，避免升级/卸载覆盖：
///   data\      本地数据库（PGlite）与备份
///   Launcher\  启动器日志、WebView2 数据
/// </summary>
public sealed class LauncherPaths
{
    public required string Root { get; init; }
    public required string NodeExe { get; init; }
    public required string PythonExe { get; init; }
    public required string BridgeScript { get; init; }
    public required string LocalEngineDirectory { get; init; }
    public required string ApiDirectory { get; init; }
    public required string ApiScript { get; init; }
    public required string ApiMigrationsDirectory { get; init; }
    public required string WebRoot { get; init; }
    public required string DataDirectory { get; init; }
    public required string UserDataDirectory { get; init; }
    public required string LogDirectory { get; init; }
    public required string WebViewDataDirectory { get; init; }

    public static LauncherPaths Resolve()
    {
        var root = ResolveRoot();
        var relationHome = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Relation");
        var userData = Path.Combine(relationHome, "Launcher");
        var apiDirectory = Path.Combine(root, "api");
        var webDirectory = Path.Combine(root, "web");
        var webBuild = Path.Combine(webDirectory, "dist");
        var webRoot = File.Exists(Path.Combine(webDirectory, "runtime-config.js"))
            ? webDirectory
            : webBuild;

        return new LauncherPaths
        {
            Root = root,
            NodeExe = Path.Combine(root, "runtime", "node", "node.exe"),
            PythonExe = Path.Combine(root, "runtime", "python", "python.exe"),
            BridgeScript = Path.Combine(root, "local-engine", "bridge.mjs"),
            LocalEngineDirectory = Path.Combine(root, "local-engine"),
            ApiDirectory = apiDirectory,
            ApiScript = Path.Combine(apiDirectory, "dist", "index.js"),
            ApiMigrationsDirectory = Path.Combine(apiDirectory, "migrations"),
            WebRoot = webRoot,
            DataDirectory = Path.Combine(relationHome, "data"),
            UserDataDirectory = userData,
            LogDirectory = Path.Combine(userData, "logs"),
            WebViewDataDirectory = Path.Combine(userData, "WebView2"),
        };
    }

    private static string ResolveRoot()
    {
        var configured = Environment.GetEnvironmentVariable("RELATION_ROOT");
        if (!string.IsNullOrWhiteSpace(configured) && IsValidRoot(configured))
        {
            return Path.GetFullPath(configured);
        }

        for (var directory = new DirectoryInfo(AppContext.BaseDirectory);
             directory is not null;
             directory = directory.Parent)
        {
            if (IsValidRoot(directory.FullName)) return directory.FullName;
        }

        throw new InvalidOperationException(
            "未找到 Relation 运行时目录。请确认 runtime/node/node.exe、runtime/python/python.exe、" +
            "local-engine/bridge.mjs 和 api/dist/index.js 位于同一程序根目录。");
    }

    private static bool IsValidRoot(string root)
    {
        return File.Exists(Path.Combine(root, "runtime", "node", "node.exe"))
            && File.Exists(Path.Combine(root, "runtime", "python", "python.exe"))
            && File.Exists(Path.Combine(root, "local-engine", "bridge.mjs"))
            && File.Exists(Path.Combine(root, "api", "dist", "index.js"));
    }
}
