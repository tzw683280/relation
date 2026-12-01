namespace Relation.Launcher;

/// <summary>只写运行状态，不记录账号、API Key、配对码或聊天内容。</summary>
public static class LauncherLog
{
    private static readonly object Gate = new();
    private static string? _file;

    public static void Initialize(string directory)
    {
        Directory.CreateDirectory(directory);
        _file = Path.Combine(directory, $"launcher-{DateTime.Now:yyyyMMdd}.log");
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
        if (_file is null) return;
        try
        {
            lock (Gate)
            {
                File.AppendAllText(
                    _file,
                    $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} [{level}] {message}{Environment.NewLine}");
            }
        }
        catch
        {
            // 日志失败不能阻塞启动或退出。
        }
    }
}
