using System.Diagnostics;

namespace RemoteAgentDesktop;

internal static class SupervisorDiagnostics
{
    private static readonly string LogDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".copilot", "logs");
    private static readonly string PauseFile = Path.Combine(LogDirectory, "remote-agent-paused");

    internal static bool PrepareStartup(bool recovery)
    {
        if (recovery && File.Exists(PauseFile)) return false;
        Directory.CreateDirectory(LogDirectory);
        if (!recovery) File.Delete(PauseFile);
        return true;
    }

    internal static void PauseRecovery()
    {
        Directory.CreateDirectory(LogDirectory);
        File.WriteAllText(PauseFile, DateTime.UtcNow.ToString("O"));
        Write("User explicitly quit; automatic recovery paused.");
    }

    internal static void Write(string message)
    {
        try
        {
            Directory.CreateDirectory(LogDirectory);
            File.AppendAllText(Path.Combine(LogDirectory, "remote-agent-supervisor.log"),
                $"{DateTime.UtcNow:O} PID {Environment.ProcessId}: {message}{Environment.NewLine}");
        }
        catch (Exception ex)
        {
            Trace.TraceError($"Cannot write supervisor log: {ex}");
        }
    }
}
