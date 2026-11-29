using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Xml.Linq;

namespace RemoteAgentDesktop;

// Copilot agent shells (and some terminals) run children in a kill-on-close job, so a tray started there
// silently dies with its launcher. Task Scheduler starts the tray outside that job.
internal static class LaunchGuard
{
    internal const string RecoveryTaskName = "CopilotRemoteAgent-SupervisorRecovery";
    private const int JobObjectBasicLimitInformation = 2;
    private const uint JobObjectLimitKillOnJobClose = 0x2000;

    internal static bool IsInKillOnCloseJob()
    {
        try
        {
            if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out bool inJob) || !inJob) return false;
            var info = new JobObjectBasicLimitInfo();
            return QueryInformationJobObject(IntPtr.Zero, JobObjectBasicLimitInformation, ref info,
                    (uint)Marshal.SizeOf<JobObjectBasicLimitInfo>(), out _)
                && (info.LimitFlags & JobObjectLimitKillOnJobClose) != 0;
        }
        catch (Exception ex)
        {
            SupervisorDiagnostics.Write($"Cannot inspect job object: {ex.Message}");
            return false;
        }
    }

    // Starts the recovery task for this executable and waits for its tray to claim the single-instance mutex.
    internal static bool TryHandOffToRecoveryTask(string mutexName)
    {
        try
        {
            string? taskExe = QueryRecoveryTaskExecutable();
            if (taskExe == null || !string.Equals(Path.GetFullPath(taskExe), Environment.ProcessPath, StringComparison.OrdinalIgnoreCase))
            {
                SupervisorDiagnostics.Write($"Recovery task does not launch this executable ({taskExe ?? "task missing"}).");
                return false;
            }
            if (RunSchtasks($"/Run /TN \"{RecoveryTaskName}\"", out _) != 0) return false;
            var deadline = DateTime.UtcNow.AddSeconds(20);
            while (DateTime.UtcNow < deadline)
            {
                if (Mutex.TryOpenExisting(mutexName, out var running))
                {
                    running.Dispose();
                    return true;
                }
                Thread.Sleep(250);
            }
            SupervisorDiagnostics.Write("Recovery task did not start a tray within 20 seconds.");
        }
        catch (Exception ex)
        {
            SupervisorDiagnostics.Write($"Recovery task hand-off failed: {ex.Message}");
        }
        return false;
    }

    private static string? QueryRecoveryTaskExecutable()
    {
        if (RunSchtasks($"/Query /TN \"{RecoveryTaskName}\" /XML", out string xml) != 0) return null;
        string? command = XDocument.Parse(xml).Descendants().FirstOrDefault(e => e.Name.LocalName == "Command")?.Value;
        return string.IsNullOrWhiteSpace(command) ? null : Environment.ExpandEnvironmentVariables(command.Trim().Trim('"'));
    }

    private static int RunSchtasks(string arguments, out string output)
    {
        var psi = new ProcessStartInfo("schtasks.exe", arguments)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        using var process = Process.Start(psi) ?? throw new InvalidOperationException("schtasks.exe did not start");
        var stderr = process.StandardError.ReadToEndAsync();
        output = process.StandardOutput.ReadToEnd();
        if (!process.WaitForExit(15_000))
        {
            process.Kill();
            return -1;
        }
        if (process.ExitCode != 0) SupervisorDiagnostics.Write($"schtasks {arguments} failed ({process.ExitCode}): {stderr.Result.Trim()}");
        return process.ExitCode;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobObjectBasicLimitInfo
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, [MarshalAs(UnmanagedType.Bool)] out bool result);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryInformationJobObject(IntPtr job, int infoClass, ref JobObjectBasicLimitInfo info,
        uint length, out uint returnLength);
}
