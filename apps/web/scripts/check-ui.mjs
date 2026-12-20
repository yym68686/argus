import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const errors = [];
const zh = JSON.parse(readFileSync(join(root, "lib/zh-CN.json"), "utf8"));

function slots(text) {
  return (text.match(/\{\d+\}/g) ?? []).sort().join();
}

for (const [key, translation] of Object.entries(zh)) {
  if (!translation.trim() || slots(translation) !== slots(key)) {
    errors.push(`Check the translation and placeholders for "${key}".`);
  }
}

function inspect(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
        && ["t", "translateNow"].includes(node.expression.text)) {
      const check = (argument) => {
        if (!argument) return;
        if (ts.isConditionalExpression(argument)) {
          check(argument.whenTrue);
          check(argument.whenFalse);
        } else if (ts.isStringLiteralLike(argument) && /[A-Za-z]/.test(argument.text) && !Object.hasOwn(zh, argument.text)) {
          const line = source.getLineAndCharacterOfPosition(argument.getStart(source)).line + 1;
          errors.push(`${relative(root, file)}:${line} Missing Chinese translation for "${argument.text}".`);
        }
      };
      check(node.arguments[0]);
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(source);
      const attributes = new Map(node.attributes.properties.filter(ts.isJsxAttribute)
        .map((attr) => [attr.name.getText(source), attr.initializer]));
      const report = (issue) => {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        errors.push(`${relative(root, file)}:${line} ${issue}`);
      };
      const size = attributes.get("size");
      if (tag === "Button" && size && ts.isStringLiteral(size) && size.text === "icon"
          && !attributes.has("aria-label") && !attributes.has("aria-labelledby")) {
        report("Give the icon button an accessible name.");
      }
      if (tag === "img" && !attributes.has("alt") && !node.attributes.properties.some(ts.isJsxSpreadAttribute)) {
        report("Provide image alt text, or alt=\"\" for decorative images.");
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

for (const path of readdirSync(root, { recursive: true })) {
  if (/\.tsx?$/.test(path)) inspect(join(root, path));
}

const license = readFileSync(join(root, "components/magicui/LICENSE.md"), "utf8");
if (!license.includes("Copyright (c) Magic UI") || !license.includes("MIT License")) {
  errors.push("Keep the upstream Magic UI license with its source files.");
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else {
  console.log("UI accessibility, localization and attribution checks passed.");
}
