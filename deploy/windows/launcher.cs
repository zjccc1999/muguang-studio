// language: C#, file: deploy/windows/launcher.cs, target: .NET Framework 4.0, Windows 10/11
// Hidden supervisor for the portable package. It starts the bundled Node runtime,
// keeps stdout/stderr in runtime/logs, opens the local browser, and supports --stop/--status.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

internal static class PortableLauncher
{
    private static readonly object LogLock = new object();
    private static string Root;
    private static string RuntimeRoot;
    private static string RunRoot;
    private static string LogRoot;
    private static string PidFile;
    private static string PortFile;
    private static string StartFile;

    private static int Main(string[] args)
    {
        Root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        RuntimeRoot = Path.Combine(Root, "runtime");
        RunRoot = Path.Combine(RuntimeRoot, "run");
        LogRoot = Path.Combine(RuntimeRoot, "logs");
        PidFile = Path.Combine(RunRoot, "server.pid");
        PortFile = Path.Combine(RunRoot, "server.port");
        StartFile = Path.Combine(RunRoot, "server.started");

        Directory.CreateDirectory(RunRoot);
        Directory.CreateDirectory(LogRoot);
        Directory.CreateDirectory(Path.Combine(RuntimeRoot, "data"));
        Directory.CreateDirectory(Path.Combine(RuntimeRoot, "storage"));

        string command = args.Length == 0 ? "start" : args[0].ToLowerInvariant();
        if (command == "--stop" || command == "stop") return StopServer();
        if (command == "--status" || command == "status") return PrintStatus();
        if (command == "--help" || command == "help")
        {
            Console.WriteLine("Muguang Studio portable launcher");
            Console.WriteLine("  launch.exe             start server and browser");
            Console.WriteLine("  launch.exe --status    show pid, port, and health");
            Console.WriteLine("  launch.exe --stop      stop the server");
            return 0;
        }
        return StartServer();
    }

    private static int StartServer()
    {
        int existingPid;
        if (TryReadPid(out existingPid) && IsOwnedProcess(existingPid))
        {
            int existingPort = ReadPort();
            WaitForHealth(existingPort, 12000);
            OpenBrowser(existingPort);
            return 0;
        }
        DeleteIfExists(PidFile);
        DeleteIfExists(PortFile);
        DeleteIfExists(StartFile);

        string node = Path.Combine(Root, "node", "node.exe");
        string appRoot = Path.Combine(Root, "app");
        string entry = Path.Combine(appRoot, "server", "index.js");
        if (!File.Exists(node) || !File.Exists(entry))
        {
            WriteLog("launcher.log", "缺少 node\\node.exe 或 app\\server\\index.js");
            return 2;
        }

        int port = SelectPort(ReadConfiguredPort());
        File.WriteAllText(PortFile, port.ToString(), new UTF8Encoding(false));
        string logPath = Path.Combine(LogRoot, "server.log");
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = node;
        psi.Arguments = Quote(entry);
        psi.WorkingDirectory = appRoot;
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.EnvironmentVariables["APP_HOST"] = "127.0.0.1";
        psi.EnvironmentVariables["APP_PORT"] = port.ToString();
        psi.EnvironmentVariables["APP_DATA_HOME"] = RuntimeRoot;
        psi.EnvironmentVariables["DATA_DIR"] = Path.Combine(RuntimeRoot, "data");
        psi.EnvironmentVariables["STORAGE_DIR"] = Path.Combine(RuntimeRoot, "storage");
        if (String.IsNullOrEmpty(Environment.GetEnvironmentVariable("SEED_DEMO"))) psi.EnvironmentVariables["SEED_DEMO"] = "0";

        Process server = new Process();
        server.StartInfo = psi;
        try
        {
            if (!server.Start()) return 3;
            File.WriteAllText(StartFile, server.StartTime.ToUniversalTime().Ticks.ToString(), new UTF8Encoding(false));
            File.WriteAllText(PidFile, server.Id.ToString(), new UTF8Encoding(false));
            Thread stdout = new Thread(new ThreadStart(delegate { Pump(server.StandardOutput, logPath); }));
            Thread stderr = new Thread(new ThreadStart(delegate { Pump(server.StandardError, logPath); }));
            stdout.IsBackground = true;
            stderr.IsBackground = true;
            stdout.Start();
            stderr.Start();

            if (!WaitForHealth(port, 30000))
            {
                WriteLog("launcher.log", "后端未在 30 秒内通过健康检查，查看 runtime\\logs\\server.log");
                TryStopProcess(server.Id);
                DeleteIfExists(PidFile);
                return 4;
            }
            OpenBrowser(port);
            server.WaitForExit();
            stdout.Join(1000);
            stderr.Join(1000);
            DeleteIfExists(PidFile);
            DeleteIfExists(StartFile);
            return server.ExitCode == 0 ? 0 : server.ExitCode;
        }
        catch (Exception ex)
        {
            WriteLog("launcher.log", "启动失败：" + ex);
            try { if (!server.HasExited) TryStopProcess(server.Id); } catch { }
            DeleteIfExists(PidFile);
            DeleteIfExists(StartFile);
            return 5;
        }
        finally
        {
            server.Dispose();
        }
    }

    private static int StopServer()
    {
        int pid;
        if (!TryReadPid(out pid) || !IsOwnedProcess(pid))
        {
            DeleteIfExists(PidFile);
            DeleteIfExists(StartFile);
            Console.WriteLine("Muguang Studio 未运行");
            return 0;
        }
        TryStopProcess(pid);
        for (int i = 0; i < 30 && IsOwnedProcess(pid); i++) Thread.Sleep(100);
        if (IsOwnedProcess(pid)) TryStopProcessTree(pid);
        DeleteIfExists(PidFile);
        DeleteIfExists(StartFile);
        DeleteIfExists(PortFile);
        Console.WriteLine("Muguang Studio 已停止，PID " + pid);
        return 0;
    }

    private static int PrintStatus()
    {
        int pid;
        int port = ReadPort();
        bool alive = TryReadPid(out pid) && IsOwnedProcess(pid);
        bool healthy = alive && IsHealthy(port, 1000);
        Console.WriteLine("running=" + alive.ToString().ToLowerInvariant());
        Console.WriteLine("healthy=" + healthy.ToString().ToLowerInvariant());
        Console.WriteLine("pid=" + (alive ? pid.ToString() : ""));
        Console.WriteLine("port=" + (port > 0 ? port.ToString() : ""));
        Console.WriteLine("url=" + (port > 0 ? "http://127.0.0.1:" + port : ""));
        return healthy ? 0 : 1;
    }

    private static int ReadConfiguredPort()
    {
        int port;
        string value = Environment.GetEnvironmentVariable("MUGUANG_PORT");
        if (!Int32.TryParse(value, out port)) value = Environment.GetEnvironmentVariable("APP_PORT");
        if (!Int32.TryParse(value, out port)) port = 8787;
        return port;
    }

    private static int SelectPort(int preferred)
    {
        for (int port = preferred; port <= preferred + 50; port++)
        {
            try
            {
                TcpListener listener = new TcpListener(IPAddress.Loopback, port);
                listener.Start();
                listener.Stop();
                return port;
            }
            catch { }
        }
        return preferred;
    }

    private static bool WaitForHealth(int port, int timeoutMs)
    {
        if (port <= 0) return false;
        int elapsed = 0;
        while (elapsed < timeoutMs)
        {
            if (IsHealthy(port, 1000)) return true;
            Thread.Sleep(250);
            elapsed += 1250;
        }
        return false;
    }

    private static bool IsHealthy(int port, int timeoutMs)
    {
        try
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/health");
            request.Method = "GET";
            request.Timeout = timeoutMs;
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            {
                return ((int)response.StatusCode >= 200 && (int)response.StatusCode < 300);
            }
        }
        catch { return false; }
    }

    private static void OpenBrowser(int port)
    {
        string noBrowser = Environment.GetEnvironmentVariable("MUGUANG_NO_BROWSER");
        if (String.Equals(noBrowser, "1", StringComparison.OrdinalIgnoreCase)) return;
        try
        {
            Process.Start(new ProcessStartInfo("http://127.0.0.1:" + port + "/") { UseShellExecute = true });
        }
        catch (Exception ex) { WriteLog("launcher.log", "浏览器打开失败：" + ex.Message); }
    }

    private static void Pump(StreamReader reader, string logPath)
    {
        try
        {
            string line;
            while ((line = reader.ReadLine()) != null) WriteLogPath(logPath, line);
        }
        catch { }
    }

    private static void WriteLog(string name, string message) { WriteLogPath(Path.Combine(LogRoot, name), message); }

    private static void WriteLogPath(string path, string message)
    {
        lock (LogLock)
        {
            try { File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + message + Environment.NewLine, new UTF8Encoding(false)); }
            catch { }
        }
    }

    private static bool TryReadPid(out int pid)
    {
        pid = 0;
        try { return Int32.TryParse(File.ReadAllText(PidFile).Trim(), out pid); } catch { return false; }
    }

    private static int ReadPort()
    {
        int port;
        try { return Int32.TryParse(File.ReadAllText(PortFile).Trim(), out port) ? port : 0; } catch { return 0; }
    }

    private static bool IsProcessAlive(int pid)
    {
        try { return pid > 0 && !Process.GetProcessById(pid).HasExited; } catch { return false; }
    }

    private static void TryStopProcess(int pid)
    {
        if (!IsOwnedProcess(pid)) return;
        try { Process.GetProcessById(pid).Kill(); } catch { TryStopProcessTree(pid); }
    }

    private static void TryStopProcessTree(int pid)
    {
        if (!IsOwnedProcess(pid)) return;
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo("taskkill.exe", "/PID " + pid + " /T /F");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            Process p = Process.Start(psi);
            if (p != null) p.WaitForExit(5000);
        }
        catch { }
    }

    private static string Quote(string value) { return "\"" + value.Replace("\"", "\\\"") + "\""; }

    private static void DeleteIfExists(string path) { try { if (File.Exists(path)) File.Delete(path); } catch { } }

    private static bool IsOwnedProcess(int pid)
    {
        if (pid <= 0) return false;
        try
        {
            Process process = Process.GetProcessById(pid);
            if (process.HasExited) return false;
            string expectedNode = Path.GetFullPath(Path.Combine(Root, "node", "node.exe"));
            string actualNode = Path.GetFullPath(process.MainModule.FileName);
            if (!String.Equals(expectedNode, actualNode, StringComparison.OrdinalIgnoreCase)) return false;
            if (!File.Exists(StartFile)) return true;
            long expectedTicks;
            if (!Int64.TryParse(File.ReadAllText(StartFile).Trim(), out expectedTicks)) return false;
            long actualTicks = process.StartTime.ToUniversalTime().Ticks;
            return Math.Abs(actualTicks - expectedTicks) <= TimeSpan.FromSeconds(2).Ticks;
        }
        catch { return false; }
    }
}
