using System;
using System.ComponentModel;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// The only input channel is an inherited pipe owned by the Electron main process.
sealed class RdpHost : Form {
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW", SetLastError=true)]
    static extern IntPtr SetOwner(IntPtr child, int field, IntPtr parent);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref Point point);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint relation);
    readonly System.Windows.Forms.Timer follow = new System.Windows.Forms.Timer { Interval=16 };
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect rect);
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    sealed class Remote : AxHost {
        public Remote() : base("A0C63C30-F08D-4AB4-907C-34905D770C7D") {}
        public object Instance { get { return GetOcx(); } }
    }
    readonly Remote remote = new Remote();
    readonly IntPtr owner;
    readonly System.Windows.Forms.Timer resize = new System.Windows.Forms.Timer { Interval = 400 };
    readonly System.Windows.Forms.Timer watch = new System.Windows.Forms.Timer { Interval = 400 };
    readonly Guid events = new Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6");
    dynamic client;
    Form popup;
    Rectangle area;
    bool connected, ending;
    string mode = "dynamic";
    Size resolution = new Size(1280, 800);

    static void Report(string message) {
        try { Console.WriteLine(message); Console.Out.Flush(); }
        catch { Environment.Exit(1); }
    }
    [STAThread] static void Main() {
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        try {
            string[] init = Console.ReadLine().Split(' ');
            var owner = new IntPtr(long.Parse(init[0]));
            uint pid;
            int port = int.Parse(init[2]);
            if (GetWindowThreadProcessId(owner, out pid) == 0 || pid != uint.Parse(init[1]) ||
                port < 1024 || port > 65535 || init[3].Length != 40) return;
            Application.EnableVisualStyles();
            using (var host = new RdpHost(owner)) {
                host.Connect(port, init[3]);
                Array.Clear(init, 0, init.Length);
                new Thread(host.ReadCommands) { IsBackground = true }.Start();
                Application.Run();
            }
        } catch { Report("failed"); Environment.ExitCode = 1; }
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            var p = base.CreateParams;
            p.ExStyle |= 0x80; // WS_EX_TOOLWINDOW, excluded from Alt+Tab.
            return p;
        }
    }
    RdpHost(IntPtr parent) {
        owner = parent;
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Text = "VAG Desktop - RDP";
        FormClosing += delegate(object sender, FormClosingEventArgs e) {
            if (!ending && e.CloseReason == CloseReason.UserClosing) {
                e.Cancel = true;
                if (popup != null) DockBack(); else Stop();
            }
        };
        follow.Tick += delegate { LayoutHost(); };
        follow.Start();
        BackColor = Color.FromArgb(18, 28, 44);
        ClientSize = resolution;
        Attach(owner);
        ((ISupportInitialize)remote).BeginInit();
        Controls.Add(remote);
        remote.Dock = DockStyle.Fill;
        ((ISupportInitialize)remote).EndInit();
        // Instantiate the control while hidden, so it cannot cover another node.
        remote.CreateControl();
        var handle = remote.Handle;
        resize.Tick += delegate { resize.Stop(); ResizeDesktop(); };
        watch.Tick += delegate {
            if (!connected && client.Connected == 1) {
                connected = true;
                Report("connected");
                QueueResize();
            }
        };
    }
    void Attach(IntPtr target) {
        // Chromium's compositor can paint over a cross-process WS_CHILD.
        // Use a non-taskbar owned surface pinned to the content rectangle.
        SetOwner(Handle, -8, target);
        if (GetWindow(Handle, 4) != target) throw new InvalidOperationException();
    }
    void Connect(int port, string secret) {
        client = remote.Instance;
        client.Server = "127.0.0.1";
        client.UserName = "vag-desktop";
        client.DesktopWidth = resolution.Width;
        client.DesktopHeight = resolution.Height;
        dynamic settings = client.AdvancedSettings7;
        settings.RDPPort = port;
        settings.EnableCredSspSupport = true;
        settings.AuthenticationLevel = 2;
        settings.RedirectDrives = false;
        settings.RedirectPrinters = false;
        settings.RedirectPorts = false;
        settings.RedirectSmartCards = false;
        settings.RedirectClipboard = true;
        settings.SmartSizing = true;
        settings.ClearTextPassword = secret;
        ComEventsHelper.Combine((object)client, events, 4, (Action<int>)Disconnected);
        client.Connect();
        watch.Start();
        Report("ready");
    }
    void Disconnected(int reason) {
        if (!ending) BeginInvoke((Action)delegate { Report("disconnected"); Stop(); });
    }
    void ReadCommands() {
        try {
            string line;
            while ((line = Console.ReadLine()) != null && line.Length <= 100) {
                string command = line;
                BeginInvoke((Action)delegate { Command(command); });
            }
            BeginInvoke((Action)Stop);
        } catch { Environment.Exit(1); }
    }
    void Command(string message) {
        if (ending) return;
        string[] p = message.Split(' ');
        switch (p[0]) {
            case "bounds":
                area = new Rectangle(int.Parse(p[1]), int.Parse(p[2]), int.Parse(p[3]), int.Parse(p[4]));
                LayoutHost();
                break;
            case "hide": area = Rectangle.Empty; LayoutHost(); break;
            case "detach":
                if (popup != null) { popup.Activate(); break; }
                popup = new Form { Text = "VAG Desktop", ClientSize = resolution, MinimumSize = new Size(660,440),
                                   StartPosition = FormStartPosition.CenterScreen };
                popup.Resize += delegate { LayoutHost(); };
                popup.FormClosing += delegate(object sender, FormClosingEventArgs e) {
                    if (!ending && e.CloseReason == CloseReason.UserClosing) {
                        e.Cancel = true;
                        BeginInvoke((Action)DockBack);
                    }
                };
                Hide();
                popup.Show();
                Attach(popup.Handle);
                LayoutHost();
                Report("detached");
                break;
            case "dock": DockBack(); break;
            case "dynamic": case "fit": case "actual":
                mode = p[0];
                client.AdvancedSettings7.SmartSizing = mode != "actual";
                QueueResize();
                break;
            case "stop": Stop(); break;
        }
    }
    void DockBack() {
        if (popup == null || ending) return;
        Hide();
        Attach(owner);
        var old = popup;
        popup = null;
        old.Dispose();
        LayoutHost();
        Report("docked");
    }
    void LayoutHost() {
        if (ending) return;
        if (!IsWindow(owner)) { Stop(); return; }
        IntPtr target = popup == null ? owner : popup.Handle;
        Rect clip;
        var point = Point.Empty;
        if (!IsWindowVisible(target) || IsIconic(target) || !GetClientRect(target, out clip) ||
            !ClientToScreen(target, ref point)) { if (Visible) Hide(); return; }
        var region = new Rectangle(0, 0, clip.right, clip.bottom);
        var box = popup == null ? Rectangle.Intersect(area, region) : region;
        if (box.Width < 50 || box.Height < 50) { if (Visible) Hide(); return; }
        box.Offset(point);
        bool changed = ClientSize != box.Size;
        if (Bounds != box) SetWindowPos(Handle, IntPtr.Zero, box.X, box.Y, box.Width, box.Height, 0x14);
        if (!Visible) { Show(); Attach(target); changed = true; }
        if (changed) QueueResize();
    }
    void QueueResize() { resize.Stop(); resize.Start(); }
    void ResizeDesktop() {
        if (!connected || !Visible || mode != "dynamic") return;
        Size next = new Size(Math.Max(640, Math.Min(7680, ClientSize.Width)) & ~1,
                            Math.Max(480, Math.Min(4320, ClientSize.Height)) & ~1);
        if (next == resolution) return;
        try {
            client.UpdateSessionDisplaySettings((uint)next.Width, (uint)next.Height,
                (uint)(next.Width * 25.4 / 96), (uint)(next.Height * 25.4 / 96), 0u, 100u, 100u);
            resolution = next;
        } catch (COMException) { /* SmartSizing remains available on older servers. */ }
    }
    void Stop() {
        if (ending) return;
        ending = true;
        watch.Stop();
        follow.Stop();
        resize.Stop();
        try { client.Disconnect(); } catch (COMException) {}
        if (popup != null) { Hide(); Attach(owner); popup.Dispose(); }
        Application.ExitThread();
    }
}
