using System;using System.Collections.Generic;using System.IO;using System.IO.Compression;using System.Linq;using System.Reflection;
internal static partial class Setup {
 static void Assert(bool b,string name){if(!b)throw new InvalidOperationException("Verification failed: "+name);}
 static void Reject(Action a,string name){bool rejected=false;try{a();}catch(IOException){rejected=true;}catch(InvalidDataException){rejected=true;}Assert(rejected,name);}
 static void Purge(DirectoryInfo d,string bound){string c=d.FullName;if(!Eq(c,bound)&&!c.StartsWith(bound+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new IOException("Invalid fixture root.");Plain(d);
  foreach(var f in d.GetFiles()){if((f.Attributes&FileAttributes.ReparsePoint)!=0)throw new IOException("Link in fixture.");f.Delete();}
  foreach(var s in d.GetDirectories())Purge(s,bound);d.Delete();}
 static void MockPlugin(string p,string slug){using(var f=File.Create(p))using(var z=new ZipArchive(f,ZipArchiveMode.Create)){using(var w=new StreamWriter(z.CreateEntry("manifest.json").Open()))w.Write("{\"slug\":\""+slug+"\"}");}}
 static Action Cut(int n){int calls=0;return delegate{if(++calls==n)throw new IOException("Synthetic operation failure.");};}
 static int Verify(){
   var w=MakeWindow();Assert(w.ResizeMode==System.Windows.ResizeMode.CanResize,"window resizing");w.Close();
   var pluginBytes=new[]{Plugin(0),Plugin(1)};
   var top=Path.GetFullPath(Path.GetTempPath());var n="AMS-public-full-selftest-"+Guid.NewGuid().ToString("N");var b=Directory.CreateDirectory(Path.Combine(top,n));
   if(b.Parent==null||!Eq(b.Parent.FullName.TrimEnd(Path.DirectorySeparatorChar,Path.AltDirectorySeparatorChar),top.TrimEnd(Path.DirectorySeparatorChar,Path.AltDirectorySeparatorChar))||!Eq(b.Name,n))throw new IOException("Invalid fixture boundary.");
   var r=Path.Combine(b.FullName,"profile");var p=PairFiles(r);var dir=Path.GetDirectoryName(p[0]);string rt=Path.Combine(b.FullName,"runtime.fixture");
   byte[] blob={21,122,32};string pin;using(var m=new MemoryStream(blob))pin=Digest(m);
   Action ok=delegate{};Func<byte[]> get=()=>blob;
   try{
     var fake=Path.Combine(b.FullName,"cloudmusic.exe");File.WriteAllText(fake,"Not the pinned client.");
     Reject(()=>HostPath(fake),"unsupported host");
     Reject(()=>Transaction(r,rt,pin,()=>new byte[]{1},ok),"bad network hash");Assert(!Directory.Exists(r)&&!File.Exists(rt),"zero output on bad hash");
     for(int stage=3;stage<=7;stage++){Reject(()=>Transaction(r,rt,pin,get,Cut(stage)),"fresh rollback "+stage);Assert(!Directory.Exists(r)&&!File.Exists(rt),"fresh rollback removes created files");}
     Assert(InspectPair(r)==PairState.Fresh,"fresh profile status");
     Transaction(r,rt,pin,get,ok);Assert(InspectPair(r)==PairState.Current,"current profile status");
     var timestamps=p.Select(File.GetLastWriteTimeUtc).ToArray();Transaction(r,rt,pin,()=>{throw new Exception("No network expected.");},ok);
     Assert(timestamps.SequenceEqual(p.Select(File.GetLastWriteTimeUtc)),"unchanged current profile");
     File.WriteAllText(rt,"another runtime");Reject(()=>Transaction(r,rt,pin,get,ok),"different runtime");Assert(File.ReadAllText(rt)=="another runtime","untouched runtime");File.WriteAllBytes(rt,blob);
     for(int i=0;i<p.Length;i++){
       File.Delete(p[i]);Reject(()=>Transaction(r,rt,pin,get,ok),"partial current profile");Assert(!File.Exists(p[i]),"no partial repair");
       MockPlugin(p[i],Slugs[i]);Reject(()=>Transaction(r,rt,pin,get,ok),"untrusted plugin");Assert(!File.ReadAllBytes(p[i]).SequenceEqual(pluginBytes[i]),"unknown preserved");File.WriteAllBytes(p[i],pluginBytes[i]);
       string alias=Path.Combine(dir,"duplicate.plugin");File.WriteAllBytes(alias,pluginBytes[i]);Reject(()=>Transaction(r,rt,pin,get,ok),"duplicate "+Slugs[i]);File.Delete(alias);
     }
     string old=Path.Combine(dir,"legacy.plugin");MockPlugin(old,"Apple-Musiclike-lyrics");Reject(()=>Transaction(r,rt,pin,get,ok),"legacy collision");File.Delete(old);
     string dev=Directory.CreateDirectory(Path.Combine(r,"plugins_dev","alias")).FullName;var mf=Path.Combine(dev,"manifest.json");
     File.WriteAllText(mf,"{\"slug\":\"AppleMusicShellLyrics\"}");
     Reject(()=>Transaction(r,rt,pin,get,ok),"development collision");File.Delete(mf);
#if TEST_UPGRADE
     VerifyPreviousPair(r,rt,pin,get,ok,pluginBytes);
#endif
     Console.WriteLine("PASS: Windows window, both verified resources, wrong host and runtime refused, fresh install, five transaction rollback stages, current recheck, mixed/partial/legacy/duplicate/dev conflicts. Only synthetic paths; no actual player changed.");
     return 0;
   }finally{Purge(b,b.FullName);}
 }
#if TEST_UPGRADE
 static void VerifyPreviousPair(string r,string rt,string pin,Func<byte[]> get,Action ok,byte[][] next){
   var p=PairFiles(r);var dir=Path.GetDirectoryName(p[0]);var prior=new byte[p.Length][];
   for(int i=0;i<p.Length;i++){
     using(var s=Assembly.GetExecutingAssembly().GetManifestResourceStream("Synthetic.Previous."+Slugs[i]))
     using(var m=new MemoryStream()){if(s==null)throw new IOException("Expected old public fixture.");s.CopyTo(m);prior[i]=m.ToArray();CheckBytes(prior[i],Previous[i]);}
   }
   Action reset=delegate{for(int i=0;i<p.Length;i++)File.WriteAllBytes(p[i],prior[i]);};
   Action oldOk=delegate{for(int i=0;i<p.Length;i++)CheckFile(p[i],Previous[i]);Assert(!Directory.EnumerateFiles(dir,"*.rollback").Any(),"no rollback leftovers");};
   reset();Assert(InspectPair(r)==PairState.PublicV010,"recognize exact 0.1.0 pair");
   for(int stage=3;stage<=6;stage++){Reject(()=>Transaction(r,rt,pin,get,Cut(stage)),"rollback known upgrade "+stage);oldOk();}
   reset();File.Delete(p[1]);Reject(()=>Transaction(r,rt,pin,get,ok),"old partial pair");CheckFile(p[0],Previous[0]);Assert(!File.Exists(p[1]),"partial old unchanged");
   reset();File.WriteAllBytes(p[1],next[1]);Reject(()=>Transaction(r,rt,pin,get,ok),"mixed old/new pair");CheckFile(p[0],Previous[0]);CheckFile(p[1],Pins[1]);
   reset();MockPlugin(p[1],LyricsId);Reject(()=>Transaction(r,rt,pin,get,ok),"old/unknown pair");CheckFile(p[0],Previous[0]);Assert(!File.ReadAllBytes(p[1]).SequenceEqual(prior[1]),"unknown existing bytes unchanged");
   reset();Transaction(r,rt,pin,()=>{throw new Exception("Known runtime must not fetch.");},ok);
   Assert(InspectPair(r)==PairState.Current,"known 0.1.0 upgrade installed both new files");Assert(!Directory.EnumerateFiles(dir,"*.rollback").Any(),"no retained backups on verified success");
   Console.WriteLine("PASS: exact previous public v0.1.0 artifacts, full paired upgrade, restore both exact hashes on four failure points, old-partial, old/new and old/unknown pair refusal. Compiler test only; not a release build.");
 }
#endif
}
