/** Windows: a PowerShell script with a small C# class that asks the window to draw itself. It draws
 *  its invisible resize border too, which is cut off. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DesktopCaptureBackend, DesktopWindowCandidate } from "./desktop-adapter.js";

const execFileAsync = promisify(execFile);

const HELPER = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System; using System.Collections.Generic; using System.Diagnostics; using System.Drawing; using System.Drawing.Imaging; using System.Runtime.InteropServices; using System.Text;
public class BlacksiteWindowCapture {
  public class Info { public long Handle; public int ProcessId; public string Title; public string ExecutablePath; }
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int p);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int n);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L,T,R,B; }
  public static List<Info> List() { var o=new List<Info>(); EnumWindows((h,l)=>{ if(!IsWindowVisible(h)) return true; var s=new StringBuilder(1024); if(GetWindowText(h,s,s.Capacity)<=0) return true; int pid; GetWindowThreadProcessId(h,out pid); try { var p=Process.GetProcessById(pid); o.Add(new Info{Handle=h.ToInt64(),ProcessId=pid,Title=s.ToString(),ExecutablePath=p.MainModule.FileName}); } catch {} return true; },IntPtr.Zero); return o; }
  public static void Capture(string exe, int pid, string output) { SetProcessDPIAware(); var m=List().FindAll(x=>String.Equals(x.ExecutablePath,exe,StringComparison.OrdinalIgnoreCase)&&(pid<=0||x.ProcessId==pid)); if(m.Count!=1) throw new Exception(m.Count==0?"Target window is unavailable or unauthorized.":"Target window is ambiguous."); var h=new IntPtr(m[0].Handle); RECT r, o; if(!GetWindowRect(h,out o)||DwmGetWindowAttribute(h,9,out r,Marshal.SizeOf(typeof(RECT)))!=0) throw new Exception("Could not resolve target bounds."); int w=r.R-r.L,hg=r.B-r.T; if(w<=0||hg<=0) throw new Exception("Target window has invalid bounds."); using(var b=new Bitmap(o.R-o.L,o.B-o.T,PixelFormat.Format32bppArgb)) using(var g=Graphics.FromImage(b)){ var dc=g.GetHdc(); bool ok=false; try{ok=PrintWindow(h,dc,2);}finally{g.ReleaseHdc(dc);} if(!ok) throw new Exception("The selected window refused capture."); using(var c=b.Clone(new Rectangle(r.L-o.L,r.T-o.T,w,hg),PixelFormat.Format32bppArgb)) c.Save(output,ImageFormat.Png); } }
}
'@
if ($env:BS_MODE -eq 'list') { [BlacksiteWindowCapture]::List() | ConvertTo-Json -Compress -Depth 3; exit }
[BlacksiteWindowCapture]::Capture($env:BS_EXE, [int]($env:BS_PID), $env:BS_OUT)
`;

async function runHelper(environment: Record<string, string>, signal?: AbortSignal): Promise<string> {
  const encoded = Buffer.from(HELPER, "utf16le").toString("base64");
  const result = await execFileAsync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    env: { ...process.env, ...environment },
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 30_000,
    ...(signal ? { signal } : {}),
  });
  return result.stdout;
}

export const windowsDesktopCapture: DesktopCaptureBackend = {
  async listWindows(signal) {
    const stdout = await runHelper({ BS_MODE: "list" }, signal);
    if (!stdout.trim()) return [];
    const parsed: unknown = JSON.parse(stdout);
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return values.flatMap((value): DesktopWindowCandidate[] => {
      if (!value || typeof value !== "object") return [];
      const item = value as Record<string, unknown>;
      const executablePath = String(item["ExecutablePath"] ?? "");
      const title = String(item["Title"] ?? "");
      const processId = Number(item["ProcessId"]);
      return executablePath && title && Number.isSafeInteger(processId) ? [{ executablePath, title, processId }] : [];
    });
  },
  async captureWindow(target, output, signal) {
    await runHelper({ BS_MODE: "capture", BS_EXE: target.executablePath, BS_PID: String(target.processId ?? 0), BS_OUT: output }, signal);
  },
};
