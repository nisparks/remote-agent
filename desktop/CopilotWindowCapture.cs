using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace RemoteAgentDesktop;

// On-demand window capture only. Never captures the screen, restores a window, or changes focus.
internal static class CopilotWindowCapture
{
    private delegate bool EnumWindow(IntPtr window, IntPtr parameter);
    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindow callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    internal static int Run(string processId, string output)
    {
        try
        {
            SetProcessDpiAwarenessContext(new IntPtr(-4));
            using var process = Process.GetProcessById(int.Parse(processId));
            var module = process.MainModule ?? throw new InvalidOperationException("Cannot identify the connected Desktop app.");
            if (!string.Equals(process.ProcessName, "github", StringComparison.OrdinalIgnoreCase) ||
                module.FileVersionInfo.ProductName != "GitHub Copilot")
                throw new InvalidOperationException("The connected process is not the GitHub Copilot Desktop app.");

            IntPtr selected = IntPtr.Zero;
            Rect bounds = default;
            long area = 0;
            EnumWindows((window, _) =>
            {
                GetWindowThreadProcessId(window, out uint owner);
                if (owner != process.Id || !IsWindowVisible(window) || IsIconic(window) ||
                    !GetWindowRect(window, out var rect)) return true;
                long candidateArea = (long)(rect.Right - rect.Left) * (rect.Bottom - rect.Top);
                if (candidateArea > area) { area = candidateArea; bounds = rect; selected = window; }
                return true;
            }, IntPtr.Zero);
            if (selected == IntPtr.Zero || area < 10000)
                throw new InvalidOperationException("Open or restore the GitHub Copilot window on the desktop first. Minimized windows cannot be viewed.");
            if (area > 16_000_000)
                throw new InvalidOperationException("The Copilot window is too large to capture safely. Reduce its size.");

            using var bitmap = new Bitmap(bounds.Right - bounds.Left, bounds.Bottom - bounds.Top, PixelFormat.Format24bppRgb);
            using (var graphics = Graphics.FromImage(bitmap))
            {
                var dc = graphics.GetHdc();
                try
                {
                    if (!PrintWindow(selected, dc, 2))
                        throw new InvalidOperationException("Windows could not capture this Copilot window.");
                }
                finally { graphics.ReleaseHdc(dc); }
            }
            int visibleSamples = 0, samples = 0;
            for (int y = 0; y < bitmap.Height; y += 32)
                for (int x = 0; x < bitmap.Width; x += 32)
                {
                    var pixel = bitmap.GetPixel(x, y);
                    if (pixel.R + pixel.G + pixel.B > 20) visibleSamples++;
                    samples++;
                }
            if (visibleSamples < samples / 50)
                throw new InvalidOperationException("Windows returned a blank capture. Keep the Copilot window open and try again.");

            double scale = Math.Min(1, 2048.0 / Math.Max(bitmap.Width, bitmap.Height));
            using var preview = new Bitmap(bitmap, new Size((int)(bitmap.Width * scale), (int)(bitmap.Height * scale)));
            var encoder = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);
            using var parameters = new EncoderParameters(1);
            parameters.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 85L);
            preview.Save(output, encoder, parameters);
            return 0;
        }
        catch (Exception error)
        {
            File.WriteAllText(output + ".error", error.Message);
            return 1;
        }
    }
}
