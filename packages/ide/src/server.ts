import http from "node:http";
import { localReview, type LocalReviewOptions } from "./localReview.ts";

/** Far above any working tree worth reviewing, and well short of exhausting memory. */
const MAX_BODY_BYTES = 50_000_000;

// A tiny local review server the IDE plugins call (localhost only). Keeps the
// engine out of the editor process and lets VS Code + JetBrains share one impl.
// Offline by default; runs in the developer's own machine/cluster.
export function createLocalReviewServer(opts: LocalReviewOptions = {}): http.Server {
  return http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok","engine":"cavix-local"}');
      return;
    }
    if (req.method === "POST" && req.url === "/review") {
      // Collected as bytes and decoded once: appending chunks as strings corrupts
      // any character that happens to straddle two of them.
      const chunks: Buffer[] = [];
      let size = 0;
      let tooBig = false;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) tooBig = true;
        else chunks.push(c);
      });
      req.on("end", async () => {
        if (tooBig) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end('{"error":"working tree is too large to review in one request"}');
          return;
        }
        try {
          const { files } = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { files?: Array<{ path: string; content: string }> };
          const result = await localReview(files ?? [], opts);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: (err as Error).message }));
        }
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end('{"error":"not found"}');
  });
}
