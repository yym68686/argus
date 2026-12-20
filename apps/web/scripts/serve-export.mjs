// Serve the production export for browser tests using Nginx's route lookup order.
import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../out", import.meta.url));
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".webp": "image/webp", ".json": "application/json", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".txt": "text/plain" };

createServer((request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    const base = resolve(root, "." + pathname.replace(/\/$/, ""));
    if (!(base === root || base.startsWith(root + sep))) {
      response.writeHead(404).end();
      return;
    }
    for (const candidate of [base, base + ".html", resolve(base, "index.html")]) {
      if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
      response.setHeader("content-type", mime[extname(candidate)] ?? "application/octet-stream");
      createReadStream(candidate).pipe(response);
      return;
    }
    if (!extname(pathname)) {
      response.writeHead(404, { "content-type": "text/html" });
      createReadStream(resolve(root, "404.html")).pipe(response);
      return;
    }
  } catch {
    // Invalid percent encoding or an unavailable path.
  }
  response.writeHead(404).end();
}).listen(3235, "127.0.0.1");
