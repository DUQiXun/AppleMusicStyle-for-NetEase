using System;using System.IO;using System.Linq;using System.Text;using System.Collections.Generic;using System.IO.Compression;
internal static partial class Setup {
 static void Assert(bool v,string msg){if(!v)throw new InvalidOperationException("Self-test failed: "+msg);}
 static void Reject(Action a,string msg){bool failed=false;try{a();}catch(IOException){failed=true;}catch(InvalidDataException){failed=true;}Assert(failed,msg);}
 static void CleanTemp(DirectoryInfo d,string boundary){string c=d.FullName;if(!Eq(c,boundary)&&!c.StartsWith(boundary+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new IOException("Invalid test directory.");Plain(d);foreach(var f in d.GetFiles()){if((f.Attributes&FileAttributes.ReparsePoint)!=0)throw new IOException("Unexpected link.");f.Delete();}foreach(var s in d.GetDirectories())CleanTemp(s,boundary);d.Delete();}
 static void DummyPlugin(string path,string slug){using(var f=File.Create(path))using(var z=new ZipArchive(f,ZipArchiveMode.Create)){using(var w=new StreamWriter(z.CreateEntry("manifest.json").Open()))w.Write("{\"slug\":\""+slug+"\"}");}}
 static int Verify(){var plugins=new[]{Plugin(0),Plugin(1)};for(int i=0;i<plugins.Length;i++)using(var b=new MemoryStream(plugins[i])){Assert(Eq(Slug(b),Slugs[i]),"embedded ID");}
 var w=MakeWindow();Assert(w.ResizeMode==System.Windows.ResizeMode.CanResize,"WPF resize");w.Close();
 var temp=Path.GetFullPath(Path.GetTempPath());var name="AMS-public-selftest-"+Guid.NewGuid().ToString("N");var bdir=Directory.CreateDirectory(Path.Combine(temp,name));
 if(bdir.Parent==null||!Eq(bdir.Parent.FullName.TrimEnd('\\'),temp.TrimEnd('\\'))||!Eq(bdir.Name,name))throw new IOException("Invalid test boundary.");
 string root=Path.Combine(bdir.FullName,"profile"),rt=Path.Combine(bdir.FullName,"test-runtime.fixture");var bytes=new byte[]{12,14,20};string pin;using(var m=new MemoryStream(bytes))pin=Digest(m);
 string dir=Path.Combine(root,"plugins");var outputs=Slugs.Select(id=>Path.Combine(dir,id+".plugin")).ToArray();Action ok=delegate{};Func<byte[]> get=()=>bytes;
 try{
  string fakeHost=Path.Combine(bdir.FullName,"cloudmusic.exe");File.WriteAllText(fakeHost,"not a NetEase executable");Reject(delegate{HostPath(fakeHost);},"unsupported executable");Assert(File.ReadAllText(fakeHost)=="not a NetEase executable","unknown host unchanged");
  Reject(delegate{Transaction(root,rt,pin,()=>new byte[]{1},ok);},"bad download");Assert(!Directory.Exists(root)&&!File.Exists(rt),"bad hash zero target writes");
  for(int cut=3;cut<=5;cut++){int step=0;int n=cut;Reject(delegate{Transaction(root,rt,pin,get,delegate{if(++step==n)throw new IOException("synthetic interruption");});},"rollback stage "+cut);Assert(!Directory.Exists(root)&&!File.Exists(rt),"full rollback");}
  Transaction(root,rt,pin,get,ok);for(int i=0;i<outputs.Length;i++)CheckFile(outputs[i],Pins[i]);CheckFile(rt,pin);
  var timestamps=outputs.Select(File.GetLastWriteTimeUtc).ToArray();Transaction(root,rt,pin,delegate{throw new Exception("No network expected.");},ok);Assert(timestamps.SequenceEqual(outputs.Select(File.GetLastWriteTimeUtc)),"idempotent");
  File.WriteAllText(rt,"different-runtime");Reject(delegate{Transaction(root,rt,pin,get,ok);},"unexpected runtime");Assert(File.ReadAllText(rt)=="different-runtime","preserve runtime");File.WriteAllBytes(rt,bytes);
  for(int i=0;i<outputs.Length;i++){int j=i;DummyPlugin(outputs[j],Slugs[j]);Reject(delegate{Transaction(root,rt,pin,get,ok);},"other version "+Slugs[j]);using(var fs=File.OpenRead(outputs[j]))Assert(Digest(fs)!=Pins[j],"other version untouched");File.WriteAllBytes(outputs[j],plugins[j]);
   string extra=Path.Combine(dir,"renamed.plugin");File.WriteAllBytes(extra,plugins[j]);Reject(delegate{Transaction(root,rt,pin,get,ok);},"detect duplicate "+Slugs[j]);File.Delete(extra);}
  string legacy=Path.Combine(dir,"legacy.plugin");DummyPlugin(legacy,"Apple-Musiclike-lyrics");Reject(delegate{Transaction(root,rt,pin,get,ok);},"AMLL collision");File.Delete(legacy);
  string bad=Path.Combine(dir,"broken.plugin");File.WriteAllText(bad,"broken");Reject(delegate{Transaction(root,rt,pin,get,ok);},"malformed plugin");File.Delete(bad);
  File.Delete(outputs[1]);int calls=0;Reject(delegate{Transaction(root,rt,pin,get,delegate{if(++calls==4)throw new IOException("test");});},"partial profile rollback");Assert(File.Exists(outputs[0])&&!File.Exists(outputs[1]),"pre-existing file remains");CheckFile(outputs[0],Pins[0]);Transaction(root,rt,pin,get,ok);
  string dev=Directory.CreateDirectory(Path.Combine(root,"plugins_dev","aliased")).FullName;foreach(var id in Slugs.Concat(new[]{"Apple-Musiclike-lyrics"})){File.WriteAllText(Path.Combine(dev,"manifest.json"),"{\"slug\":\""+id+"\"}");Reject(delegate{Transaction(root,rt,pin,get,ok);},"development conflict "+id);}
  Console.WriteLine("PASS: two embedded plugin hashes and slugs; resizable WPF UI; unsupported host rejected; hash-before-write; fresh dual-plugin install; three rollback points; offline idempotence; unknown runtime; both legacy/duplicate/development slug conflicts; preserve partial profiles; malformed input. Synthetic NTFS fixtures only. No player launch, shutdown or live install.");return 0;
 }finally{CleanTemp(bdir,bdir.FullName);}}
}
