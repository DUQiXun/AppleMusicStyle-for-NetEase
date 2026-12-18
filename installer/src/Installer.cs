using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using System.Diagnostics;
using IOPath=System.IO.Path;
internal static partial class Setup {
    const string ExeHash="0d1dc654f65831bcdf5dd6c21650a1440dfc717c5d59366c74dd0f06172bb43c";
    const string ResHash="0a012c6252a636c36e3d76388b0f756318619e737d11d55019fb199bba0c9fc1";
    const string RuntimeHash="a7c77af418d7940e63faa58ea036fba1f4baad497947109ea52ed78c8e86608f";
    const string RuntimeUrl="https://github.com/std-microblock/chromatic/releases/download/1.3.4/BetterNCMII.dll";

    const string Id="AppleMusicShell", LyricsId="AppleMusicShellLyrics", PluginName=Id+".plugin";
    static readonly string[] Slugs={Id,LyricsId};
    static readonly string[] Pins={PluginHash,LyricsHash};
    static int Index(string id){return Array.FindIndex(Slugs,v=>Eq(v,id));}
    static bool OldLyrics(string v){return Eq(v,"Apple-Musiclike-lyrics")||Eq(v,"Apple-Music-like-lyrics")||Eq(v,"Apple.Music-like.lyrics");}
    static bool Eq(string a,string b){return String.Equals(a,b,StringComparison.OrdinalIgnoreCase);}
    static string Digest(Stream s){using(var h=SHA256.Create()){return BitConverter.ToString(h.ComputeHash(s)).Replace("-","").ToLowerInvariant();}}
    static void Plain(DirectoryInfo d){for(; d!=null; d=d.Parent){if(!d.Exists||(d.Attributes&FileAttributes.ReparsePoint)!=0)throw new IOException("目录不可用或含有链接，未写入。");}}
    static FileAttributes? Attr(string path){try{return File.GetAttributes(path);} catch(FileNotFoundException){return null;}catch(DirectoryNotFoundException){return null;}}
    static void CheckFile(string path,string pin){Plain(new FileInfo(path).Directory);var a=Attr(path);if(a==null||(a.Value&(FileAttributes.ReparsePoint|FileAttributes.Directory))!=0)throw new IOException("文件不存在或类型不符："+Path.GetFileName(path));using(var s=File.OpenRead(path)){if(!Eq(Digest(s),pin))throw new IOException("文件与支持的版本不同，不会覆盖："+Path.GetFileName(path));}}
    static void CheckDir(string p){var a=Attr(p);if(a!=null)Plain(new DirectoryInfo(p));}
    static byte[] Plugin(int k){using(var s=Assembly.GetExecutingAssembly().GetManifestResourceStream("Public."+Slugs[k]+".plugin")){if(s==null)throw new InvalidDataException("安装器缺少插件。");using(var m=new MemoryStream()){s.CopyTo(m);byte[] b=m.ToArray();CheckBytes(b,Pins[k]);m.Position=0;if(!Eq(Slug(m),Slugs[k]))throw new InvalidDataException("内置插件标识不符。");return b;}}}
    static void CheckBytes(byte[] b,string pin){using(var m=new MemoryStream(b)){if(!Eq(Digest(m),pin))throw new InvalidDataException("文件校验失败，未安装。");}}
    static string Slug(Stream s){using(var z=new ZipArchive(s,ZipArchiveMode.Read,true)){if(z.Entries.Count>8192)throw new IOException("插件内容过多，无法安全检查。");var infos=z.Entries.Where(e=>Eq(e.FullName,"manifest.json")).ToArray();if(infos.Length!=1||infos[0].Length>65536)throw new InvalidDataException("未知插件清单，未写入。");using(var rd=new StreamReader(infos[0].Open(),Encoding.UTF8,true)){return ReadSlug(rd);}}}
    static string ReadSlug(TextReader rd){var dat=new JavaScriptSerializer().DeserializeObject(rd.ReadToEnd()) as Dictionary<string,object>; object id;if(dat==null||!dat.TryGetValue("slug",out id)||!(id is string)||String.IsNullOrWhiteSpace((string)id))throw new IOException("无法识别插件，未写入。");return (string)id;}
    static void Scan(string root){CheckDir(root);var dir=Path.Combine(root,"plugins");CheckDir(dir);if(Directory.Exists(dir)){
     foreach(var f in Directory.EnumerateFileSystemEntries(dir,"*.plugin")){
       var a=File.GetAttributes(f);if((a&(FileAttributes.Directory|FileAttributes.ReparsePoint))!=0||new FileInfo(f).Length>128L*1024L*1024L)throw new IOException("存在无法安全检查的插件。");
       string stem=Path.GetFileNameWithoutExtension(f);using(var r=File.OpenRead(f)){
         string slug=Slug(r);int match=Index(slug),named=Index(stem);
         if(OldLyrics(slug)||OldLyrics(stem))throw new IOException("已安装另一套歌词插件。请先移出该插件，避免冲突。");
         if(match>=0||named>=0){if(match!=named)throw new IOException("发现重复插件标识或文件名，未写入。");CheckFile(f,Pins[match]);}
       }}}
     var dev=Path.Combine(root,"plugins_dev");CheckDir(dev);if(!Directory.Exists(dev))return;
     foreach(var d in Directory.GetDirectories(dev)){Plain(new DirectoryInfo(d));string name=Path.GetFileName(d);
       if(Index(name)>=0||OldLyrics(name))throw new IOException("已有冲突的开发版插件，未写入。");
       var m=Path.Combine(d,"manifest.json");var a=Attr(m);if(a==null)continue;
       if((a.Value&(FileAttributes.Directory|FileAttributes.ReparsePoint))!=0||new FileInfo(m).Length>65536)throw new IOException("开发版插件清单异常。");
       using(var rd=File.OpenText(m)){string slug=ReadSlug(rd);if(Index(slug)>=0||OldLyrics(slug))throw new IOException("已有冲突的开发版插件，未写入。");}
     }}
    static bool Present(string p,string pin){if(Attr(p)==null)return false;CheckFile(p,pin);return true;}
    static void CreateFolder(string p){if(Attr(p)!=null){Plain(new DirectoryInfo(p));return;}Plain(new DirectoryInfo(p).Parent);Plain(Directory.CreateDirectory(p));}
    static void WriteNew(string p,byte[] bytes,string pin){Plain(new FileInfo(p).Directory);CheckBytes(bytes,pin);string stage=Path.Combine(Path.GetDirectoryName(p),".ams-public-"+Guid.NewGuid().ToString("N")+".tmp");using(var f=new FileStream(stage,FileMode.CreateNew,FileAccess.Write,FileShare.None)){try{f.Write(bytes,0,bytes.Length);f.Flush(true);}catch{f.Close();File.Delete(stage);throw;}}
      try{CheckFile(stage,pin);File.Move(stage,p);} finally{if(File.Exists(stage))File.Delete(stage);}}
    // All output names and release hashes are fixed. The fixture calls this transaction only in a new scratch directory.
    static void Transaction(string root,string runtime,string runpin,Func<byte[]> fetch,Action gate){
      var dir=Path.Combine(root,"plugins");var files=Slugs.Select(v=>Path.Combine(dir,v+".plugin")).ToArray();
      var added=new List<KeyValuePair<string,string>>();var folders=new List<string>();
      gate();Scan(root);bool haveRun=Present(runtime,runpin);var payloads=new byte[Slugs.Length][];for(int i=0;i<Slugs.Length;i++)payloads[i]=Plugin(i);
      byte[] rt=null;if(!haveRun){rt=fetch();CheckBytes(rt,runpin);}gate();Scan(root);
      try{foreach(var f in new[]{root,dir}){bool existed=Attr(f)!=null;CreateFolder(f);if(!existed)folders.Add(f);}
        for(int i=0;i<files.Length;i++){if(!Present(files[i],Pins[i])){WriteNew(files[i],payloads[i],Pins[i]);added.Add(new KeyValuePair<string,string>(files[i],Pins[i]));}gate();}
        if(!haveRun){WriteNew(runtime,rt,runpin);added.Add(new KeyValuePair<string,string>(runtime,runpin));}
        for(int i=0;i<files.Length;i++)CheckFile(files[i],Pins[i]);CheckFile(runtime,runpin);gate();
      }catch{foreach(var f in added.AsEnumerable().Reverse()){try{CheckFile(f.Key,f.Value);File.Delete(f.Key);}catch{}}
        foreach(var f in folders.AsEnumerable().Reverse()){try{Plain(new DirectoryInfo(f));Directory.Delete(f,false);}catch{}}throw;
      }}
    static byte[] Fetch(){ServicePointManager.SecurityProtocol|=SecurityProtocolType.Tls12; var url=new Uri(RuntimeUrl);for(int i=0;i!=5;i++){
      if(!Eq(url.Scheme,"https")||!(Eq(url.Host,"github.com")||Eq(url.Host,"release-assets.githubusercontent.com")||Eq(url.Host,"objects.githubusercontent.com")))throw new IOException("下载地址不属于 GitHub 发布服务。");
      var req=(HttpWebRequest)WebRequest.Create(url);req.Timeout=25000;req.ReadWriteTimeout=20000;req.AllowAutoRedirect=false;req.UserAgent="AppleMusicStyle-Installer/0.1.0";
      using(var resp=(HttpWebResponse)req.GetResponse()){int code=(int)resp.StatusCode;if(code>=300&&code<400){var loc=resp.Headers["Location"];if(String.IsNullOrWhiteSpace(loc))throw new WebException("下载重定向无效。");url=new Uri(url,loc);continue;}
        if(code!=200||resp.ContentLength>1204224)throw new WebException("上游响应异常。");using(var s=resp.GetResponseStream())using(var m=new MemoryStream()){var buf=new byte[32768];int n;while((n=s.Read(buf,0,buf.Length))>0){if(m.Length+n>1204224)throw new InvalidDataException("组件大小超出预期。");m.Write(buf,0,n);}if(m.Length!=1204224)throw new InvalidDataException("组件下载不完整。");var b=m.ToArray();CheckBytes(b,RuntimeHash);return b;}}}throw new WebException("下载重定向次数过多。");}
    static void Stopped(){var ps=Process.GetProcessesByName("cloudmusic");try{if(ps.Length>0)throw new IOException("请从系统托盘完全退出网易云音乐，再点安装。");}finally{foreach(var p in ps)p.Dispose();}}
    static void InstallAt(string expected){string host=HostPath(expected);string root=Profile();
      if(!Eq(root.TrimEnd('\\'),@"C:\betterncm"))throw new IOException("此公开版仅支持默认 BetterNCM 配置目录，不会修改自定义配置。");
      string hostDir=Path.GetDirectoryName(host);string resource=Path.Combine(hostDir,"package","orpheus.ntpk");using(var exe=new FileStream(host,FileMode.Open,FileAccess.Read,FileShare.Read))using(var res=new FileStream(resource,FileMode.Open,FileAccess.Read,FileShare.Read)){if(!Eq(Digest(exe),ExeHash)||!Eq(Digest(res),ResHash))throw new IOException("主程序在检测后发生变化，未安装。");Action gate=delegate{Stopped();Plain(new DirectoryInfo(hostDir));Plain(new FileInfo(resource).Directory);};Transaction(root,Path.Combine(hostDir,"msimg32.dll"),RuntimeHash,Fetch,gate);}}
}