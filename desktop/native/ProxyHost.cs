using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

// A job is created before starting the core. The job handle is not inherited.
// Closing the parent's pipe or losing this helper terminates the entire job.
static class ProxyHost {
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr data, uint size);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    static int Main() {
        try {
            if (IntPtr.Size != 8) return 2;
            var job = CreateJobObject(IntPtr.Zero, null);
            // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags.
            var buffer = new byte[144];
            BitConverter.GetBytes(0x2000).CopyTo(buffer, 16);
            var ptr = Marshal.AllocHGlobal(buffer.Length);
            Marshal.Copy(buffer, 0, ptr, buffer.Length);
            bool ok = job != IntPtr.Zero && SetInformationJobObject(job, 9, ptr, (uint)buffer.Length);
            Marshal.FreeHGlobal(ptr);
            if (!ok || !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) return 3;
            string config = Console.ReadLine();
            if (String.IsNullOrEmpty(config) || config.Length > 32768) return 4;
            string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "sing-box.exe");
            using (var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var hash = SHA256.Create()) {
                if (BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "") !=
                    "3B05BED4DCBFCAF2CEA3DE786486D8BCC0354582B104A31DB67C3A7C27FF9B2C") return 5;
                var start = new ProcessStartInfo(path, "run -c stdin") {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
                    RedirectStandardOutput = true, RedirectStandardError = true,
                    WorkingDirectory = AppDomain.CurrentDomain.BaseDirectory
                };
                using (var core = Process.Start(start)) {
                    core.EnableRaisingEvents = true;
                    core.Exited += delegate { Environment.Exit(6); };
                    core.BeginErrorReadLine();
                    core.BeginOutputReadLine();
                    var bytes = Encoding.UTF8.GetBytes(config);
                    core.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
                    core.StandardInput.BaseStream.Close();
                    config = null;
                    if (core.HasExited) return 6;
                    Console.ReadLine();
                    if (!core.HasExited) { core.Kill(); core.WaitForExit(2000); }
                }
            }
            return 0;
        } catch { return 7; }
    }
}
