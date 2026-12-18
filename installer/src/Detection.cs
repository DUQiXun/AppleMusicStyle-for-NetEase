using System; using System.IO; using System.Linq; using System.Collections.Generic; using System.Diagnostics;
internal static partial class Setup {
    private static string Norm(string f) {
        if(String.IsNullOrWhiteSpace(f)||!System.Text.RegularExpressions.Regex.IsMatch(f.Trim(),@"^[A-Za-z]:[\\/]"))return null;
        try{return Path.GetFullPath(f.Trim());}catch{return null;}
    }
    [System.Runtime.InteropServices.DllImport("kernel32.dll",SetLastError=true)]
    private static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
    [System.Runtime.InteropServices.DllImport("kernel32.dll",SetLastError=true,CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    private static extern bool QueryFullProcessImageName(IntPtr handle,int flags,System.Text.StringBuilder path,ref int len);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    private static string RunningPath(Process p) {
        IntPtr h=OpenProcess(0x1000,false,p.Id);
        if(h==IntPtr.Zero)return null;
        try{int n=32768;var b=new System.Text.StringBuilder(n);return QueryFullProcessImageName(h,0,b,ref n)?Norm(b.ToString()):null;}
        finally{ CloseHandle(h); }
    }
    private static string HostPath(string f) {
        f=Norm(f);
        if(f==null || !Path.GetFileName(f).Equals("cloudmusic.exe",StringComparison.OrdinalIgnoreCase))
            throw new IOException("找不到可核实的网易云音乐。");
        var parent=new FileInfo(f).Directory;
        var drive=new DriveInfo(parent.Root.FullName);
        if(drive.DriveType!=DriveType.Fixed||drive.DriveFormat!="NTFS") throw new IOException("网易云音乐必须位于本机 NTFS 盘。");
        CheckFile(f,ExeHash);
        CheckFile(Path.Combine(parent.FullName,"package","orpheus.ntpk"),ResHash);
        if(FileVersionInfo.GetVersionInfo(f).ProductVersion!="3.1.45.205680")
            throw new IOException("仅支持网易云音乐 3.1.45.205680。");
        return f;
    }
    private static List<string> RunningPaths() {
        var items=new List<string>();
        var ps=Process.GetProcessesByName("cloudmusic");
        try {
            foreach(var p in ps) {
                if(p.HasExited)continue;
                var f=RunningPath(p);
                if(f==null) {if(p.HasExited)continue;throw new IOException("无法核实运行中的网易云。请先退出再试。");}
                if(!items.Contains(f,StringComparer.OrdinalIgnoreCase))items.Add(f);
            }
        }finally{foreach(var p in ps)p.Dispose();}
        return items;
    }
    private static IEnumerable<string> RegistryPaths() {
        foreach(var hive in new[]{Microsoft.Win32.RegistryHive.CurrentUser,Microsoft.Win32.RegistryHive.LocalMachine})
        foreach(var view in new[]{Microsoft.Win32.RegistryView.Registry64,Microsoft.Win32.RegistryView.Registry32}){
            var hits=new List<string>();
            try{
                using(var root=Microsoft.Win32.RegistryKey.OpenBaseKey(hive,view)){
                    using(var ap=root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\cloudmusic.exe")) {
                        if(ap!=null) hits.Add(Convert.ToString(ap.GetValue("","")).Trim().Trim('"'));
                    }
                    using(var un=root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall")) {
                        if(un!=null)foreach(string name in un.GetSubKeyNames())using(var entry=un.OpenSubKey(name)){
                            if(entry==null)continue;
                            string dn=Convert.ToString(entry.GetValue("DisplayName",""));
                            if(dn.IndexOf("网易云音乐",StringComparison.Ordinal)<0 &&
                               dn.IndexOf("NetEase Cloud Music",StringComparison.OrdinalIgnoreCase)<0)continue;
                            string dir=Norm(Convert.ToString(entry.GetValue("InstallLocation","")).Trim().Trim('"'));
                            if(dir!=null)hits.Add(Path.Combine(dir,"cloudmusic.exe"));
                            string icon=Convert.ToString(entry.GetValue("DisplayIcon","")).Trim();
                            var m=System.Text.RegularExpressions.Regex.Match(icon,"^(?:\"([^\"]+[.]exe)\"|([^\",]+[.]exe))(?:,-?[0-9]+)?$",System.Text.RegularExpressions.RegexOptions.IgnoreCase);
                            if(m.Success)hits.Add(m.Groups[1].Success?m.Groups[1].Value:m.Groups[2].Value);
                        }
                    }
                }
            }catch(System.Security.SecurityException){}catch(UnauthorizedAccessException){}
            foreach(string s in hits)yield return s;
        }
    }
    private static string Locate() {
        var running=RunningPaths();
        if(running.Count>1) throw new IOException("有多份网易云正在运行，请退出不使用的版本。");
        if(running.Count==1)return HostPath(running[0]);
        var defaults=new[]{Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
          Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs")};
        var valid=new List<string>();
        foreach(string c in RegistryPaths().Concat(defaults.Where(s=>!String.IsNullOrEmpty(s)).Select(s=>Path.Combine(s,"NetEase","CloudMusic","cloudmusic.exe")))){
            var n=Norm(c);
            if(n==null||!File.Exists(n)||valid.Contains(n,StringComparer.OrdinalIgnoreCase))continue;
            try{valid.Add(HostPath(n));}catch(IOException){}catch(UnauthorizedAccessException){}
        }
        if(valid.Count>1)throw new IOException("找到多份相容安装。请先打开你要更新的网易云，再运行安装器。");
        if(valid.Count==0)throw new IOException("没找到受支持的网易云。请打开 3.1.45.205680 后重试。");
        return valid[0];
    }
    private static string Profile() {
        var vals=new[]{Environment.GetEnvironmentVariable("BETTERNCM_PROFILE"),
            Environment.GetEnvironmentVariable("BETTERNCM_PROFILE",EnvironmentVariableTarget.User),
            Environment.GetEnvironmentVariable("BETTERNCM_PROFILE",EnvironmentVariableTarget.Machine)}.Where(s=>!String.IsNullOrWhiteSpace(s)).ToArray();
        var normalized=vals.Select(Norm).ToArray();
        if(normalized.Contains(null)||normalized.Distinct(StringComparer.OrdinalIgnoreCase).Count()>1)
            throw new IOException("BetterNCM 数据目录配置不一致。未写入。");
        string root=normalized.Length==0?@"C:\betterncm":normalized[0];
        var d=new DirectoryInfo(root);
        var drive=new DriveInfo(d.Root.FullName);
        if(d.Parent==null||drive.DriveType!=DriveType.Fixed||drive.DriveFormat!="NTFS")throw new IOException("只支持本机 NTFS 的 BetterNCM 数据目录。");
        if(d.Exists)Plain(d);else Plain(d.Parent);
        return root;
    }
}