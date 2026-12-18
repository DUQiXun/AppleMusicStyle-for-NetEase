using System;using System.Diagnostics;using System.IO;using System.Linq;using System.Reflection;
using System.Windows;using System.Windows.Controls;using System.Windows.Markup;using System.Security.Principal;using System.Threading.Tasks;

internal static partial class Setup{
 const string Repo="https://github.com/DUQiXun/AppleMusicStyle-for-NetEase";
 static Window MakeWindow(){using(var s=Assembly.GetExecutingAssembly().GetManifestResourceStream("Public.Setup.xaml")){var w=(Window)XamlReader.Load(s);if(w.FindName("InstallButton")==null)throw new IOException("缺少安装窗口。");return w;}}
 static int GUI(){
 var app=new Application();var win=MakeWindow();var check=(Button)win.FindName("CheckButton");var install=(Button)win.FindName("InstallButton");var help=(Button)win.FindName("HelpButton");
 var title=(TextBlock)win.FindName("StatusTitle");var sub=(TextBlock)win.FindName("StatusSummary");var bar=(ProgressBar)win.FindName("WorkingBar");var dot=(System.Windows.Shapes.Ellipse)win.FindName("StatusDot");
 Action<string,string,string> show=(a,b,c)=>{title.Text=a;sub.Text=b;dot.SetResourceReference(System.Windows.Shapes.Shape.FillProperty,c);System.Windows.Automation.AutomationProperties.SetName(title,a+" "+b);};
 bool busy=false;string host=null;
 Action<bool> working=(b)=>{busy=b;check.IsEnabled=!b;help.IsEnabled=!b;install.IsEnabled=!b&&host!=null;bar.IsIndeterminate=b&&SystemParameters.ClientAreaAnimation;bar.Visibility=bar.IsIndeterminate?Visibility.Visible:Visibility.Collapsed;};
 Func<Task> detect=async delegate {host=null;working(true);show("正在检查","仅核对兼容的网易云音乐版本。","AccentBrush");try{
 host=await Task.Run(()=>Locate());var rt=Path.Combine(Path.GetDirectoryName(host),"msimg32.dll");var pair=await Task.Run(()=>InspectPair(Profile()));bool offline=await Task.Run(()=>Present(rt,RuntimeHash));install.Content=pair==PairState.PublicV010?"升级":pair==PairState.Current?"完成校验":"安装";
 show(pair==PairState.PublicV010?"可以升级旧公开版":"可以安装",offline?"已检测到 BetterNCM 1.3.4，可离线安装界面和歌词。":"首次安装将从 GitHub 下载并校验 BetterNCM 1.3.4。","ReadyBrush");
 }catch(Exception e){host=null;show("未就绪",e.Message,"WarnBrush");}finally{working(false);}};
 check.Click+=async delegate{if(!busy)await detect();};
 help.Click+=delegate{MessageBox.Show(win,"支持 Windows x64 网易云音乐 3.1.45.205680（x64）和默认 BetterNCM 配置目录。\n\n首次安装按需下载 BetterNCM 1.3.4，已有相同版本时不联网。同时安装界面和歌词组件；仅允许从完整的公开 0.1.0 升级，不会覆盖其他版本，不修改账号或歌单。安装完成后重新打开网易云音乐。\n\n源码与许可："+Repo,"安装说明",MessageBoxButton.OK,MessageBoxImage.Information);};
 install.Click+=async delegate{if(busy||host==null)return;string target=host;working(true);show("正在处理","检查文件与权限…","AccentBrush");try{
 await Task.Run(delegate {
  Stopped();HostPath(target);
  using(var wi=WindowsIdentity.GetCurrent()){if(new WindowsPrincipal(wi).IsInRole(WindowsBuiltInRole.Administrator)){InstallAt(target);return;}
   var psi=new ProcessStartInfo(Assembly.GetExecutingAssembly().Location,"--apply \""+target+"\" "+wi.User.Value){UseShellExecute=true,Verb="runas"};
   using(var p=Process.Start(psi)){if(p==null)throw new IOException("Windows 未启动安装步骤。");p.WaitForExit();if(p.ExitCode!=0)throw new IOException("未完成安装。请检查权限、网络及插件冲突。");}}
 });show("已安装","文件校验通过。请重新打开网易云音乐。","ReadyBrush");host=null;install.Content="已完成";
 }catch(Exception e){show("未安装",e.Message,"WarnBrush");}finally{working(false);}};
 win.Loaded+=async delegate{await detect();};win.Closing+=delegate(object sender,System.ComponentModel.CancelEventArgs e){if(busy)e.Cancel=true;};
 app.Run(win);return 0;}
 [STAThread]public static int Main(string[] args){try{
 if(args.Length==1&&args[0]=="--verify")return Verify();
 if(args.Length==3&&args[0]=="--apply"){using(var wi=WindowsIdentity.GetCurrent()){if(wi.User.Value!=args[2]||!new WindowsPrincipal(wi).IsInRole(WindowsBuiltInRole.Administrator))throw new UnauthorizedAccessException("请使用原账户确认 Windows 权限请求。");}
   InstallAt(args[1]);return 0;}
 if(args.Length==0)return GUI();return 2;
 }catch(Exception e){if(args.Length>0&&args[0]=="--verify"){Console.Error.WriteLine(e.ToString());}else{MessageBox.Show(e.Message,"未安装",MessageBoxButton.OK,MessageBoxImage.Warning);}return 1;}}
}
