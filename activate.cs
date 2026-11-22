using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

internal static class OmpNotifyActivate
{
    private const int SwRestore = 9;
    private static readonly Regex UriPattern = new Regex(@"^omp-notify://focus/([a-f0-9]{16})/?$", RegexOptions.CultureInvariant);

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length != 1) return 2;
        Match match = UriPattern.Match(args[0]);
        if (!match.Success) return 2;

        string runtimeDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @".omp\agent\notify-runtime");
        string installationId = ReadInstallationId(Path.Combine(runtimeDir, "install.json"));
        if (!Regex.IsMatch(installationId ?? "", "^[a-f0-9]{32}$")) return 3;

        string sessionKey = match.Groups[1].Value;
        SessionMap mapping = ReadSessionMap(Path.Combine(runtimeDir, "sessions", sessionKey + ".json"));
        List<WindowInfo> windows = EnumerateTerminalWindows();
        bool mappingFound = mapping != null;
        long mappedValue = 0;
        bool matchedHandle = false;
        bool matchedTitle = false;
        WindowInfo target = null;

        if (mapping != null && long.TryParse(mapping.windowHandle, NumberStyles.None, CultureInfo.InvariantCulture, out mappedValue) && mappedValue > 0)
        {
            IntPtr mappedHandle = new IntPtr(mappedValue);
            target = windows.Find(w => w.Handle == mappedHandle);
            matchedHandle = target != null;
        }

        if (target == null && mapping != null && mapping.matchTokens != null)
        {
            foreach (string token in mapping.matchTokens)
            {
                if (String.IsNullOrWhiteSpace(token) || token.Length < 2) continue;
                target = windows.Find(w => w.Title.IndexOf(token, StringComparison.OrdinalIgnoreCase) >= 0);
                if (target != null) { matchedTitle = true; break; }
            }
        }
        if (target == null && mapping != null && windows.Count > 0) target = windows[0];

        bool ok = target != null && FocusWindow(target.Handle);
        WriteVerification(runtimeDir, installationId, sessionKey, mappingFound, mappedValue, windows.Count, matchedHandle, matchedTitle, target != null, ok);
        return ok ? 0 : 1;
    }

    private sealed class SessionMap
    {
        public string windowHandle { get; set; }
        public string[] matchTokens { get; set; }
    }

    private sealed class Installation
    {
        public string installationId { get; set; }
    }

    private sealed class WindowInfo
    {
        public IntPtr Handle;
        public string Title;
    }

    private static T ReadJson<T>(string path) where T : class
    {
        try
        {
            if (!File.Exists(path)) return null;
            return new JavaScriptSerializer().Deserialize<T>(File.ReadAllText(path, Encoding.UTF8));
        }
        catch { return null; }
    }

    private static string ReadInstallationId(string path)
    {
        Installation value = ReadJson<Installation>(path);
        return value == null ? null : value.installationId;
    }

    private static SessionMap ReadSessionMap(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            Dictionary<string, object> data = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(path, Encoding.UTF8));
            if (data == null) return null;
            SessionMap map = new SessionMap();
            object handle;
            if (data.TryGetValue("windowHandle", out handle)) map.windowHandle = Convert.ToString(handle, CultureInfo.InvariantCulture);
            object tokens;
            if (data.TryGetValue("matchTokens", out tokens) && !(tokens is string))
            {
                IEnumerable values = tokens as IEnumerable;
                if (values != null)
                {
                    List<string> strings = new List<string>();
                    foreach (object value in values) if (value is string) strings.Add((string)value);
                    map.matchTokens = strings.ToArray();
                }
            }
            return map;
        }
        catch { return null; }
    }

    private static List<WindowInfo> EnumerateTerminalWindows()
    {
        List<WindowInfo> result = new List<WindowInfo>();
        EnumWindows(delegate(IntPtr handle, IntPtr state)
        {
            if (!IsWindowVisible(handle)) return true;
            uint processId;
            GetWindowThreadProcessId(handle, out processId);
            try
            {
                Process process = Process.GetProcessById((int)processId);
                if (!String.Equals(process.ProcessName, "WindowsTerminal", StringComparison.OrdinalIgnoreCase)) return true;
                StringBuilder title = new StringBuilder(512);
                GetWindowText(handle, title, title.Capacity);
                result.Add(new WindowInfo { Handle = handle, Title = title.ToString() });
            }
            catch { }
            return true;
        }, IntPtr.Zero);
        return result;
    }

    private static bool FocusWindow(IntPtr handle)
    {
        if (handle == IntPtr.Zero || !IsWindow(handle) || !IsWindowVisible(handle)) return false;
        if (IsIconic(handle)) ShowWindowAsync(handle, SwRestore);
        IntPtr foreground = GetForegroundWindow();
        uint ignored;
        uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out ignored);
        uint targetThread = GetWindowThreadProcessId(handle, out ignored);
        uint currentThread = GetCurrentThreadId();
        bool attachedForeground = foregroundThread != 0 && foregroundThread != currentThread && AttachThreadInput(currentThread, foregroundThread, true);
        bool attachedTarget = targetThread != 0 && targetThread != currentThread && AttachThreadInput(currentThread, targetThread, true);
        try
        {
            BringWindowToTop(handle);
            SetForegroundWindow(handle);
            SetActiveWindow(handle);
            SetFocus(handle);
        }
        finally
        {
            if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
            if (attachedForeground) AttachThreadInput(currentThread, foregroundThread, false);
        }
        Thread.Sleep(200);
        return GetForegroundWindow() == handle;
    }

    private static void WriteVerification(string runtimeDir, string installationId, string sessionKey, bool mappingFound, long mappedValue, int terminalWindowCount, bool matchedHandle, bool matchedTitle, bool targetFound, bool ok)
    {
        try
        {
            Directory.CreateDirectory(runtimeDir);
            var record = new Dictionary<string, object>
            {
                { "ok", ok },
                { "verifiedAt", DateTimeOffset.UtcNow.ToString("o") },
                { "installationId", installationId },
                { "sessionKey", sessionKey },
                { "mappingFound", mappingFound },
                { "mappedWindowHandle", mappedValue.ToString(CultureInfo.InvariantCulture) },
                { "terminalWindowCount", terminalWindowCount },
                { "matchedHandle", matchedHandle },
                { "matchedTitle", matchedTitle },
                { "targetFound", targetFound },
                { "foregroundConfirmed", ok }
            };
            string path = Path.Combine(runtimeDir, "verified.json");
            string temp = path + "." + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture) + ".tmp";
            File.WriteAllText(temp, new JavaScriptSerializer().Serialize(record), new UTF8Encoding(false));
            if (File.Exists(path)) File.Replace(temp, path, null);
            else File.Move(temp, path);
        }
        catch { }
    }

    private delegate bool EnumWindowsProc(IntPtr handle, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr state);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr handle, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr handle, int command);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr handle);
    [DllImport("user32.dll")] private static extern IntPtr SetActiveWindow(IntPtr handle);
    [DllImport("user32.dll")] private static extern IntPtr SetFocus(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint source, uint target, bool attach);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
}
