namespace Relation.Launcher;

/// <summary>
/// 只写运行状态，不记录账号、API Key、配对码或聊天内容。
///
/// 本机 API 与 Bridge 的 stdout/stderr 也会转到这里的同一个文件，长期使用会不断增长，
/// 因此按大小滚动并保留固定天数，避免日志占满用户磁盘。
/// </summary>
public static class LauncherLog
{
    private static readonly object Gate = new();

    /// <summary>单个日志文件上限；达到后滚动为 .1。</summary>
    private const long MaxFileBytes = 4L * 1024 * 1024;

    /// <summary>保留天数；更早的启动器日志在每次启动时清理，只删本启动器自己的文件。</summary>
    private const int RetentionDays = 7;

    /// <summary>单条日志上限；异常堆栈可能来自第三方且非常长。</summary>
    private const int MaxMessageLength = 2000;

    private static string? _file;

    public static void Initialize(string directory)
    {
        try
        {
            Directory.CreateDirectory(directory);
            _file = Path.Combine(directory, $"launcher-{DateTime.Now:yyyyMMdd}.log");
            PruneOldFiles(directory);
        }
        catch
        {
            // 日志不可用时不影响启动。
            _file = null;
        }
    }

    public static void Info(string message) => Write("INFO", message);

    public static void Bridge(string message) => Write("BRIDGE", message);

    public static void Api(string message) => Write("API", message);

    public static void Error(string message, Exception? exception = null)
    {
        Write("ERROR", exception is null ? message : $"{message} {exception.GetType().Name}: {exception.Message}");
    }

    private static void Write(string level, string message)
    {
        var file = _file;
        if (file is null) return;
        if (message.Length > MaxMessageLength) message = message[..MaxMessageLength] + "…";
        try
        {
            lock (Gate)
            {
                try
                {
                    var info = new FileInfo(file);
                    if (info.Exists && info.Length >= MaxFileBytes) Roll(file);
                }
                catch
                {
                    // 检查大小失败时继续追加，不能让日志阻塞启动。
                }

                File.AppendAllText(
                    file,
                    $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} [{level}] {message}{Environment.NewLine}");
            }
        }
        catch
        {
            // 日志失败不能阻塞启动或退出。
        }
    }

    /// <summary>把当前文件滚动为 .1（覆盖旧的 .1），随后继续写入新文件。</summary>
    private static void Roll(string file)
    {
        var rotated = file + ".1";
        try
        {
            if (File.Exists(rotated)) File.Delete(rotated);
            File.Move(file, rotated);
        }
        catch
        {
            // 滚动失败时继续写当前文件，宁可超出上限也不丢日志。
        }
    }

    /// <summary>只清理 launcher-*.log 及滚动文件，不触碰目录中的其它日志。</summary>
    private static void PruneOldFiles(string directory)
    {
        try
        {
            var cutoff = DateTime.UtcNow.AddDays(-RetentionDays);
            foreach (var path in Directory.EnumerateFiles(directory, "launcher-*.log*"))
            {
                try
                {
                    if (File.GetLastWriteTimeUtc(path) < cutoff) File.Delete(path);
                }
                catch
                {
                    // 单个文件被占用时跳过。
                }
            }
        }
        catch
        {
            // 清理失败不影响启动。
        }
    }
}
