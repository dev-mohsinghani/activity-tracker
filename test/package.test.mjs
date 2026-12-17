// What ships in the installed app. Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const html = read("index.html");

test("Firebase comes from the app: the page's map, the installed version and the page's rules agree", () => {
  const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)[1];
  const hash = crypto.createHash("sha256").update(map).digest("base64");
  assert.ok(html.includes(`'sha256-${hash}'`), `the hash in the CSP should be sha256-${hash}`);
  const { imports } = JSON.parse(map);
  const { version } = JSON.parse(read("node_modules/firebase/package.json"));
  const asked = [...["firebase.js", "node_modules/firebase/firebase-auth.js", "node_modules/firebase/firebase-firestore.js"]
    .map(read).join("\n").matchAll(/https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\/firebase-(?:app|auth|firestore)\.js/g)].map((m) => m[0]);
  assert.ok(asked.length >= 5);
  for (const url of asked) {
    assert.ok(url.includes(`/${version}/`), `${url} isn't the installed ${version}`);
    assert.ok(fs.existsSync(new URL(`../${imports[url]}`, import.meta.url)), `${url} has no file here`);
  }
});

test("both installers list every file the app loads", () => {
  const seen = new Set();
  const queue = ["main.js", "preload.js", "index.html", "styles.css", "renderer.js"];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    if (!/\.m?js$/.test(f)) continue;
    for (const m of read(f).matchAll(/(?:from\s+|require\()"\.\/([\w.-]+)"/g)) queue.push(m[1]);
  }
  for (const yml of ["electron-builder.yml", "electron-builder.dev.yml"]) {
    const listed = new Set([...read(yml).matchAll(/^ {2}- ([\w.-]+)$/gm)].map((m) => m[1]));
    assert.deepEqual([...seen].filter((f) => !listed.has(f)), [], `missing in ${yml}`);
    for (const f of listed) if (/\.(js|html|css)$/.test(f)) assert.ok(seen.has(f), `${f} in ${yml} isn't used`);
  }
});
