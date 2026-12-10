#!/usr/bin/env node
// Which exported Cloud Functions changed since a git commit, for
// `scripts/deploy-functions.sh --changed`.
//
//   node scripts/functions-changed.cjs <base-commit>
//
// Prints one function name per line, or the single line "ALL" when every
// function must be redeployed. Reasons and warnings go to stderr.
//
// A function is changed when any file it imports (directly or through other
// local files, from the module index.ts re-exports it from) changed since the
// base commit, or when it's newly exported. Everything is redeployed when the
// build or runtime inputs every function shares changed: functions/package.json,
// package-lock.json, tsconfig.json, firebase.json, or index.ts apart from its
// `export { … } from` lines (setGlobalOptions, for one).
//
// Over-deploying is safe; under-deploying isn't, so anything unclear → ALL.
// Reads the committed tree at HEAD (the caller checks it's clean).
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const src = path.join(root, "functions", "src");

const base = process.argv[2];
if (!base) {
  console.error("usage: functions-changed.cjs <base-commit>");
  process.exit(2);
}

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const note = (msg) => console.error(`   ${msg}`);
const all = (why) => {
  note(`everything: ${why}`);
  console.log("ALL");
  process.exit(0);
};

// ---- files changed since base -------------------------------------------
let changed;
try {
  changed = git("diff", "--name-only", `${base}`, "HEAD", "--", "functions", "firebase.json")
    .split("\n")
    .filter(Boolean);
} catch {
  console.error(`Can't diff against ${base}: is that commit in this clone?`);
  process.exit(2);
}

const SHARED = [
  "firebase.json",
  "functions/package.json",
  "functions/package-lock.json",
  "functions/tsconfig.json",
];
for (const f of changed) if (SHARED.includes(f)) all(`${f} changed`);

// ---- index.ts: exported name → the module that defines it ----------------
// A plain scanner, not the TypeScript API (TypeScript 7 has no JS API).
// Comments are dropped first; the source only uses the simple forms below.
const stripComments = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

function readIndex(text) {
  const code = stripComments(text);
  const exports = new Map(); // name → module specifier ("" = defined in index.ts)
  if (/export\s*\*/.test(code)) all('index.ts has "export * from", which this script can\'t follow');
  const reExport = /export\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']\s*;?/g;
  for (const m of code.matchAll(reExport)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop().trim();
      if (name) exports.set(name, m[2]);
    }
  }
  const rest = code.replace(reExport, "");
  for (const m of rest.matchAll(/export\s+(?:const|let|var|function|async\s+function)\s+(\w+)/g)) exports.set(m[1], "");
  if (/export\s*\{/.test(rest)) all("index.ts has an `export { … }` without `from`, which this script can't follow");
  return { exports, rest: rest.replace(/\s+/g, " ").trim() };
}

const indexNow = readIndex(fs.readFileSync(path.join(src, "index.ts"), "utf8"));
let indexBase;
try {
  indexBase = readIndex(git("show", `${base}:functions/src/index.ts`));
} catch {
  all(`functions/src/index.ts doesn't exist at ${base}`);
}
if (indexNow.rest !== indexBase.rest) all("index.ts changed outside its export lines");

// ---- local import graph --------------------------------------------------
function resolve(fromFile, spec) {
  if (!spec.startsWith(".")) return null; // a package: covered by package-lock
  const p = path.resolve(path.dirname(fromFile), spec.replace(/\.(c|m)?js$/, ""));
  for (const c of [`${p}.ts`, path.join(p, "index.ts")]) if (fs.existsSync(c)) return c;
  if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; // a .json or other asset
  all(`can't resolve "${spec}" from ${path.relative(root, fromFile)}`);
}

const depsCache = new Map();
function deps(file) {
  if (depsCache.has(file)) return depsCache.get(file);
  const out = [];
  depsCache.set(file, out);
  if (!file.endsWith(".ts")) return out;
  const code = stripComments(fs.readFileSync(file, "utf8"));
  // import … from "x"; export … from "x"; import "x"; import("x")
  const specs = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"'\n]+)["']/g;
  for (const m of code.matchAll(specs)) {
    const r = resolve(file, m[1]);
    if (r) out.push(r);
  }
  return out;
}

function closure(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    stack.push(...deps(f));
  }
  return seen;
}

// ---- pick the functions --------------------------------------------------
const changedSrc = new Set(
  changed.filter((f) => f.startsWith("functions/src/")).map((f) => path.join(root, f)),
);
const indexFile = path.join(src, "index.ts");
const picked = [];
const closures = new Map(); // module → its files
for (const [name, spec] of indexNow.exports) {
  if (!indexBase.exports.has(name)) {
    note(`${name}: new`);
    picked.push(name);
    continue;
  }
  const entry = spec ? resolve(indexFile, spec) : indexFile;
  if (!closures.has(entry)) closures.set(entry, closure(entry));
  const hits = [...closures.get(entry)].filter((f) => changedSrc.has(f));
  // index.ts itself only counts for functions defined in it (its export
  // lines changing doesn't change anyone's code).
  const real = hits.filter((f) => f !== indexFile || !spec);
  if (real.length) {
    note(`${name}: ${real.map((f) => path.relative(src, f)).join(", ")}`);
    picked.push(name);
  }
}

const removed = [...indexBase.exports.keys()].filter((n) => !indexNow.exports.has(n));
if (removed.length) {
  note(`no longer exported (NOT deleted; delete by hand if intended):`);
  for (const n of removed) note(`  firebase functions:delete ${n} --region asia-south1`);
}

for (const n of picked) console.log(n);
