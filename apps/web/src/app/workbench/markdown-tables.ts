import type { Element, Root } from "hast";

function headingText(element: Element): string {
  return element.children.map((child) => {
    if (child.type === "text") return child.value;
    if (child.type === "element") {
      return child.tagName === "img" ? String(child.properties.alt ?? "") : headingText(child);
    }
    return "";
  }).join("");
}

function elements(node: Element, tagName: string): Element[] {
  return node.children.filter((child): child is Element => child.type === "element" && child.tagName === tagName);
}

export function labelMarkdownTables() {
  return function transform(tree: Root) {
    function visit(node: Root | Element) {
      if (node.type === "element" && node.tagName === "table") {
        const [head] = elements(node, "thead");
        if (!head) return;
        const labels = elements(head, "tr").flatMap((row) => elements(row, "th").map(headingText));
        for (const body of elements(node, "tbody")) {
          for (const row of elements(body, "tr")) {
            elements(row, "td").forEach((cell, index) => {
              cell.properties.dataLabel = labels[index] ?? "";
            });
          }
        }
        return;
      }
      for (const child of node.children) {
        if (child.type === "element") visit(child);
      }
    }
    visit(tree);
  };
}
