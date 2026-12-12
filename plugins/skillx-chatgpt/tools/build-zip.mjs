#!/usr/bin/env node
/**
 * Builds the upload ZIP with the plugin at the archive root. Only the files the
 * plugin ships are included (allowlist below); evals/ and tools/ stay out.
 * Hidden names (such as .DS_Store) are skipped, and a symbolic link anywhere in
 * the allowlisted tree stops the build, so the archive holds only real files.
 * Requires Node.js 22+ (zlib.crc32).
 *
 * Usage: node tools/build-zip.mjs [out.zip]   (default: dist/skillx-chatgpt-<version>.zip)
 */
import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INCLUDE = ["plugin.json", "mcp.json", "LICENSE", "assets", "skills"];

function walk(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    console.error(`Refusing symbolic link: ${relative(ROOT, path)}`);
    process.exit(1);
  }
  if (stat.isFile()) return [path];
  if (!stat.isDirectory()) {
    console.error(`Refusing non-regular file: ${relative(ROOT, path)}`);
    process.exit(1);
  }
  return readdirSync(path).filter((name) => !name.startsWith(".")).sort()
    .flatMap((name) => walk(join(path, name)));
}

const files = INCLUDE.flatMap((entry) => walk(join(ROOT, entry)));
const version = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8")).version;
const out = resolve(process.argv[2] ?? join(ROOT, "dist", `skillx-chatgpt-${version}.zip`));

// Fixed timestamp (1980-01-01) so the same tree always yields the same bytes.
const DOS_TIME = 0, DOS_DATE = (0 << 9) | (1 << 5) | 1;
const locals = [], centrals = [];
let offset = 0;
for (const file of files) {
  const name = Buffer.from(relative(ROOT, file).split(sep).join("/"), "utf8");
  const data = readFileSync(file);
  const packed = deflateRawSync(data, { level: 9 });
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8); local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
  const central = Buffer.alloc(46);
  // Version made by: Unix (3) host, spec 2.0, so the external attributes carry Unix mode bits.
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(DOS_TIME, 12);
  central.writeUInt16LE(DOS_DATE, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0o100644 * 0x10000, 38); central.writeUInt32LE(offset, 42);
  locals.push(local, name, packed);
  centrals.push(central, name);
  offset += local.length + name.length + packed.length;
}
const directory = Buffer.concat(centrals);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([...locals, directory, end]));
console.log(`${out}\n${files.map((f) => `  ${relative(ROOT, f)}`).join("\n")}`);
