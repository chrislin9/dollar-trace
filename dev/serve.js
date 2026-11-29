// Dev-only preview server: node dev/serve.js -> http://localhost:8787/preview
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const root = normalize(join(import.meta.dirname, ".."));
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };

createServer(async (req, res) => {
  try {
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/preview") {
      let html = await readFile(join(root, "src/sidepanel/sidepanel.html"), "utf8");
      html = html
        .replace("<head>", '<head><base href="/src/sidepanel/"><style>body{width:400px}</style>')
        .replace('<script type="module"', '<script src="/dev/mock.js"></script><script type="module"');
      res.writeHead(200, { "content-type": "text/html" }).end(html);
      return;
    }
    const file = normalize(join(root, path));
    if (!file.startsWith(root)) throw new Error("outside root");
    const data = await readFile(file);
    res.writeHead(200, { "content-type": types[extname(file)] || "application/octet-stream" }).end(data);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(Number(process.env.PORT) || 8787, "127.0.0.1");
