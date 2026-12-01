using System.Threading;
using System.Windows.Forms;

namespace Relation.Launcher;

internal static class Program
{
    private const string MutexName = @"Local\RelationLauncher";
    private const string ActivateEventName = @"Local\RelationLauncher.Activate";

    [STAThread]
    private static void Main()
    {
        using var mutex = new Mutex(true, MutexName, out var createdNew);
        if (!createdNew)
        {
            SignalExistingInstance();
            return;
        }

        ApplicationConfiguration.Initialize();

        try
        {
            var config = LauncherConfig.Load(AppContext.BaseDirectory);
            var paths = LauncherPaths.Resolve();
            LauncherLog.Initialize(paths.LogDirectory);

            using var activateEvent = new EventWaitHandle(
                false,
                EventResetMode.AutoReset,
                ActivateEventName);

            Application.Run(new MainForm(config, paths, activateEvent));
        }
        catch (Exception exception)
        {
            MessageBox.Show(
                $"Relation 启动失败：{exception.Message}\n\n请检查程序目录是否包含 runtime/node、runtime/python、local-engine 和 api/dist。",
                "Relation",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
        }
    }

    private static void SignalExistingInstance()
    {
        try
        {
            using var existing = EventWaitHandle.OpenExisting(ActivateEventName);
            existing.Set();
        }
        catch
        {
            // 另一个实例正在退出；不重复启动。
        }
    }
}
