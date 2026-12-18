// Picks what this build talks to: "prod" (the default, what everyone
// installs) or "dev" (the Dev Firebase project and the Dev portal, as the
// separate "Activity Tracker Dev" app). Writes flavor.js (the window) and
// flavor.json (main.js). Run before building: node scripts/set-flavor.mjs dev
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const flavor = process.argv[2];
if (!["prod", "dev"].includes(flavor)) throw new Error("usage: node scripts/set-flavor.mjs prod|dev");
const root = new URL("../", import.meta.url);
writeFileSync(new URL("flavor.js", root), `// Written by scripts/set-flavor.mjs: "prod" or "dev".\nexport const FLAVOR = "${flavor}";\n`);
writeFileSync(new URL("flavor.json", root), `${JSON.stringify({ flavor }, null, 2)}\n`);
console.log(`Flavor: ${flavor} (${fileURLToPath(root)})`);
