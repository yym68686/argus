import { readdirSync, readFileSync } from "node:fs";
import { extname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const authored = /\.(?:tsx?|css)$/;
const nativeExceptions = new Map([
  ["components/argus-ui/multiline.tsx", new Set(["textarea"])],
  ["app/workbench/workbench-view.tsx", new Set(["textarea"])],
]);
const rules = [
  { match: /<GlassCard\b|@\/components\/liquid-glass\/glass-card\b/, message: "Use flat content sections" },
  { match: /\b(?:grid-cols-(?:[2-9]|\d{2,})\b|grid-cols-\[|flex-row\b|flex-wrap\b)/, message: "Keep page layout in a single column" },
  { match: /(?:["']sonner["']|@\/components\/(?:transitions|ui\/))/, message: "Use the official Liquid Glass components through argus-ui or their source path" },
  { match: /<(button|input|select|details|dialog|textarea)\b/g, message: "Unapproved native interaction control" },
];
const errors = [];

function check(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    if (item.name === "liquid-glass") continue;
    const path = directory + item.name;
    if (item.isDirectory()) { check(path + "/"); continue; }
    if (!authored.test(extname(path))) continue;
    const file = relative(root, path);
    if (file.endsWith(".css") && !["app/globals.css", "app/editor-surfaces.css"].includes(file)) {
      errors.push(`${file}: unexpected stylesheet outside the documented exceptions`);
    }
    const lines = readFileSync(path, "utf8").split("\n");
    if (file === "app/globals.css" && lines.some((line) => line.trim() && !/^@(import|custom-variant)\b/.test(line))) {
      errors.push(`${file}: keep global CSS to framework setup only`);
    }
    for (const [i, line] of lines.entries()) {
      for (const { match, message } of rules) {
        const found = line.match(new RegExp(match.source));
        if (found && !nativeExceptions.get(file)?.has(found[1])) errors.push(`${file}:${i + 1}: ${message}`);
      }
    }
  }
}

check(root);
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log("Liquid Glass coverage policy passed.");
}
