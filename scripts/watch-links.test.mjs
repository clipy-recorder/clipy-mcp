#!/usr/bin/env node
// watch_video and get_video_pictures driven over stdio against a stand-in for
// Clipy's hosted MCP server.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "clipy-mcp-watch-"));
const POST = "https://x.com/someone/status/2138364230340600060";
const PICTURE = Buffer.from("a picture").toString("base64");

const calls = [];
let answer = null;
const hosted = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  calls.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
  const { status = 200, headers = {}, body } = answer;
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body));
});
await new Promise((resolve) => hosted.listen(0, "127.0.0.1", resolve));
const apiUrl = `http://127.0.0.1:${hosted.address().port}`;
const result = (value) => ({ body: { jsonrpc: "2.0", id: 1, result: value } });

/** A running server, with the key it is given. */
async function start(env) {
  const { CLIPY_API_KEY: _key, ...clean } = process.env;
  const child = spawn(process.execPath, [entry], {
    env: { ...clean, CLIPY_API_URL: apiUrl, HOME: dir, XDG_CONFIG_HOME: dir, ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) {
        const message = JSON.parse(line);
        pending.get(message.id)?.(message);
      }
    }
  });
  const rpc = (method, params) => {
    const id = nextId++;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return new Promise((resolve) => pending.set(id, resolve));
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  return { child, rpc, call: async (name, args) => (await rpc("tools/call", { name, arguments: args })).result };
}

const signedIn = await start({ CLIPY_API_KEY: "clipy_sk_test" });
const signedOut = await start({});
try {
  const { call, rpc } = signedIn;

  // both are offered as reads that reach outside Clipy
  const { result: listed } = await rpc("tools/list", {});
  const byName = Object.fromEntries(listed.tools.map((tool) => [tool.name, tool]));
  for (const name of ["watch_video", "get_video_pictures"]) {
    assert.ok(byName[name], name);
    assert.equal(byName[name].annotations.readOnlyHint, true, name);
    assert.equal(byName[name].annotations.openWorldHint, true, name);
    assert.deepEqual(byName[name].inputSchema.required, ["url"], name);
  }

  // a post with photos and an Article: the words and the pictures come back as they came
  const post = { post: { url: POST, text: "Look at this", attachments: [{ number: 1, type: "photo" }] }, article: { title: "How we did it", text: "# One\n\n[Picture 2, the cover]", nextFrom: 40 } };
  answer = result({ content: [{ type: "text", text: JSON.stringify(post) }, { type: "text", text: "Attachment 1, a photo" }, { type: "image", data: PICTURE, mimeType: "image/png" }] });
  let r = await call("watch_video", { url: POST });
  assert.ok(!r.isError, JSON.stringify(r));
  assert.deepEqual(JSON.parse(r.content[0].text), post);
  assert.deepEqual(r.content[2], { type: "image", data: PICTURE, mimeType: "image/png" });

  // the call goes to the hosted server with this user's key, holding only what was asked
  let sent = calls.at(-1);
  assert.equal(`${sent.method} ${sent.url}`, "POST /api/mcp");
  assert.equal(sent.headers.authorization, "Bearer clipy_sk_test");
  assert.match(sent.headers["user-agent"], /^clipy-mcp\/\d/);
  assert.equal(sent.body.method, "tools/call");
  assert.deepEqual(sent.body.params, { name: "watch_video", arguments: { url: POST } });

  await call("watch_video", { url: POST, articleFrom: 40, pictures: false });
  assert.deepEqual(calls.at(-1).body.params.arguments, { url: POST, articleFrom: 40, pictures: false });

  await call("get_video_pictures", { url: POST, photo: 2, part: 3 });
  assert.deepEqual(calls.at(-1).body.params, { name: "get_video_pictures", arguments: { url: POST, photo: 2, part: 3 } });

  // what the server refuses reaches the agent in the server's words
  answer = result({ content: [{ type: "text", text: "You have watched 5 new videos today." }], isError: true });
  r = await call("watch_video", { url: POST });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /5 new videos today/);

  answer = { body: { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool: watch_video" } } };
  r = await call("watch_video", { url: POST });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /Unknown tool/);

  // HTTP failures say what to do next
  answer = { status: 401, body: { error: "Invalid API key" } };
  r = await call("watch_video", { url: POST });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /Invalid API key.*clipy login/s);

  answer = { status: 429, body: { error: "Too many requests" } };
  r = await call("watch_video", { url: POST });
  assert.match(r.content[0].text, /HTTP 429/);

  answer = { status: 404, body: "<html>Not found</html>" };
  r = await call("watch_video", { url: POST });
  assert.ok(r.isError);
  assert.doesNotMatch(r.content[0].text, /recording with that id/);

  answer = { body: "<html>A proxy's own page</html>" };
  r = await call("watch_video", { url: POST });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /cannot read/);

  // the key never follows a redirect
  const before = calls.length;
  answer = { status: 307, headers: { location: `${apiUrl}/elsewhere` }, body: {} };
  r = await call("watch_video", { url: POST });
  assert.ok(r.isError);
  assert.equal(calls.length, before + 1);

  // bad arguments and a missing key stop here, before anything is sent
  const sentSoFar = calls.length;
  r = await call("get_video_pictures", { url: POST, atSeconds: [1, 2, 3, 4, 5, 6, 7] });
  assert.ok(r.isError);
  r = await signedOut.call("watch_video", { url: POST });
  assert.ok(r.isError);
  assert.match(r.content[0].text, /clipy login/);
  assert.equal(calls.length, sentSoFar);

  console.log("watch links: ok");
} finally {
  signedIn.child.kill();
  signedOut.child.kill();
  hosted.close();
}
