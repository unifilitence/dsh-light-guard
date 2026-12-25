// Assemble the existing classic script. Includes stay in their original lexical scope.
import { readFile, writeFile } from "node:fs/promises";
import { Script } from "node:vm";

const root = new URL("../", import.meta.url);
const read = async name => (await readFile(new URL(name, root), "utf8")).replace(/\r\n/g, "\n");
const { version } = JSON.parse(await read("package.json"));
const seen = new Set();
async function expand(file) {
  if (seen.has(file)) throw Error("Duplicate client include: " + file);
  seen.add(file);
  const lines = (await read("src/client/" + file)).split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes("// @include ")) continue;
    const match = /^\s*\/\/ @include ((?:ui\/)?[a-z-]+\.js)(,?)$/.exec(lines[i]);
    if (!match) throw Error("Invalid include in " + file + " line " + (i + 1));
    lines[i] = (await expand(match[1])).replace(/\n$/, "") + match[2];
  }
  return lines.join("\n");
}

const output = new URL("lib/client.js", root);
const source = (await expand("bootstrap.js")).replace('"__PLUGIN_VERSION__"', JSON.stringify(version));
new Script(source, { filename: "lib/client.js" });
if (process.argv.includes("--check")) {
  if (source !== await read("lib/client.js")) throw Error("Stale lib/client.js. Run npm run build:client and commit the generated file.");
} else {
  await writeFile(output, source);
}
console.log("Client " + version + " · " + seen.size + " sources · " + Buffer.byteLength(source) + " bytes (LF)");
