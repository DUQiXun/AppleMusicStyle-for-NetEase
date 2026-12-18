/* SPDX-License-Identifier: GPL-3.0-only */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {compile} from "sass";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const result = await build({
  plugins:[{name:"motion-sass",setup(b){b.onLoad({filter:/\.sass$/},a=>({contents:compile(a.path,{style:"compressed"}).css,loader:"text"}))}}],
  // Do not inherit tsconfig from the directory containing an extracted source archive.
  tsconfigRaw:{compilerOptions:{strict:true,target:"ES2021",useDefineForClassFields:false}},
  loader:{".glsl":"text"},
  entryPoints: ["src/index.ts"],
  bundle: true, platform: "browser", format: "iife", target: "chrome91",
  minify: true, legalComments: "eof", metafile: true, outfile: "dist/ams-lyrics.js",
});
for (const filename of Object.keys(result.metafile.inputs)) {
  assert.ok(/^src\/|^vendor\/amll-core\/src\/(?:interfaces\.ts|types\.d\.ts|lyric-player\/|utils\/)|^vendor\/amll-mesh\/src\/|^node_modules\//.test(filename), filename);
}
const bundled = Object.keys(result.metafile.outputs["dist/ams-lyrics.js"].inputs)
  .filter(p => p.startsWith("node_modules/"))
  .map(p => p.match(/^node_modules\/(@[^/]+\/[^/]+|[^/]+)/)[1]);
const listed = JSON.parse(await fs.readFile("licenses/runtime-dependencies.json", "utf8"));
assert.deepEqual([...new Set(bundled)].sort(), listed.map(p => p.name).sort());
for (const entry of listed) {
  const installed = JSON.parse(await fs.readFile(`node_modules/${entry.name}/package.json`, "utf8"));
  assert.equal(installed.version, entry.version, entry.name);
  assert.equal(installed.license, entry.license, entry.name);
  await fs.access(`licenses/${entry.file}`);
}
const manifest = JSON.parse(await fs.readFile("manifest.json", "utf8"));
assert.deepEqual(Object.keys(manifest.injects), ["Main"]);
assert.deepEqual(manifest.injects.Main, [{ file: "ams-lyrics.js" }]);
assert.ok(!Object.keys(manifest).some(k => /csp|policy|hijack/i.test(k)));
await fs.writeFile("dist/metafile.json", JSON.stringify(result.metafile, null, 2) + "\n");
