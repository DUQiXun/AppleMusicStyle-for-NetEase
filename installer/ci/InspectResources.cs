using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;

public static class InspectResources {
  public static int Main(string[] args) {
    if (args.Length != 3) { Console.Error.WriteLine("Usage: InspectResources <exe> <shell-plugin> <lyrics-plugin>"); return 2; }
    var expected = new Dictionary<string, string>(StringComparer.Ordinal) {
      {"Public.AppleMusicShell.plugin", Hash(File.ReadAllBytes(args[1]))},
      {"Public.AppleMusicShellLyrics.plugin", Hash(File.ReadAllBytes(args[2]))},
      {"Public.Setup.xaml", null}
    };
    using (var file = File.OpenRead(args[0]))
    using (var pe = new PEReader(file)) {
      if (pe.PEHeaders.CoffHeader.Machine != Machine.Amd64 || pe.PEHeaders.PEHeader.Subsystem != Subsystem.WindowsGui ||
          pe.PEHeaders.CorHeader == null || !pe.HasMetadata) throw new InvalidDataException("Not an AMD64 managed Windows GUI executable.");
      var metadata=pe.GetMetadataReader();
      var block=pe.GetSectionData(pe.PEHeaders.CorHeader.ResourcesDirectory.RelativeVirtualAddress);
      foreach (var handle in metadata.ManifestResources) {
        var resource=metadata.GetManifestResource(handle); string name=metadata.GetString(resource.Name);
        if (!resource.Implementation.IsNil || !expected.TryGetValue(name,out string hash)) {
          throw new InvalidDataException("Unexpected resource: "+name);
        }
        var data=block.GetReader((int)resource.Offset,block.Length-(int)resource.Offset);
        byte[] bytes=data.ReadBytes(data.ReadInt32());
        string actual=Hash(bytes);
        if (hash!=null && hash!=actual) throw new InvalidDataException("Embedded byte mismatch: "+name);
        Console.WriteLine(actual+"  "+name);
        expected.Remove(name);
      }
      if (expected.Count!=0) throw new InvalidDataException("Missing expected resources.");
      var assembly=metadata.GetAssemblyDefinition();Console.WriteLine("PE: x64 Windows GUI; Assembly version "+assembly.Version);
    }
    Console.WriteLine(Hash(File.ReadAllBytes(args[0]))+"  "+Path.GetFileName(args[0]));
    return 0;
  }
  private static string Hash(byte[] b) {return Convert.ToHexString(SHA256.HashData(b)).ToLowerInvariant();}
}
