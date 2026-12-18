import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("..", import.meta.url);
const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/questions.js", ["questions.js", "text/javascript; charset=utf-8"]],
  ["/quiz-core.js", ["quiz-core.js", "text/javascript; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/source.pdf", ["source.pdf", "application/pdf"]],
]);

const server = createServer(async (request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  if (path === "/favicon.ico") {
    response.writeHead(204).end();
    return;
  }
  const file = files.get(path);
  if (!file || !["GET", "HEAD"].includes(request.method)) {
    response.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
    return;
  }
  try {
    const content = await readFile(new URL(file[0], root));
    response.writeHead(200, { "Content-Type": file[1], "Content-Length": content.length, "Cache-Control": "no-cache" });
    response.end(request.method === "HEAD" ? undefined : content);
  } catch (error) {
    console.error(`Unable to serve ${file[0]}:`, error);
    response.writeHead(500, { "Content-Type": "text/plain" }).end("The requested website file could not be read.");
  }
});

server.on("error", error => {
  console.error("Could not start the local server:", error.message);
  process.exitCode = 1;
});
server.listen(4173, "127.0.0.1", () => {
  console.log(`IC 86 practice: http://127.0.0.1:4173\nServing ${fileURLToPath(root)}\nPress Ctrl+C to stop.`);
});
