import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createImageServer, fetchDiscordImage } from "./image-server.mjs";

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const url = "https://cdn.discordapp.com/attachments/1/2/image.png?ex=42&hm=secret";

test("only exact Discord HTTPS hosts are fetched with no redirects", async () => {
  let calls = 0;
  const fetchImage = async (input, init) => {
    calls++;
    assert.equal(input, url);
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal instanceof AbortSignal);
    return new Response(png, { headers: { "Content-Type": "image/png" } });
  };
  const valid = await fetchDiscordImage(url, fetchImage);
  assert.equal(valid.mime, "image/png");
  assert.deepEqual([...valid.bytes], [...png]);
  for (const invalid of [
    "http://cdn.discordapp.com/image.png", "https://cdn.discordapp.com:443/x",
    "https://user:password@cdn.discordapp.com/x", "https://cdn.discordapp.com.evil.test/x",
    "https://127.0.0.1/x", "https://media.discordapp.net:444/x", "https://cdn.discordapp.com/" + "x".repeat(2050),
  ]) {
    assert.equal((await fetchDiscordImage(invalid, fetchImage)).code, "invalid_url");
  }
  assert.equal(calls, 1);
});

test("image failures are classified without fetching redirects or exposing response data", async () => {
  const checks = [
    [() => new Response(null, { status: 302, headers: { Location: "https://evil.test/secret" } }), "redirect"],
    [() => new Response("private", { status: 403 }), "http_forbidden"],
    [() => new Response("private", { status: 404 }), "http_missing"],
    [() => new Response("private", { status: 429 }), "http_rate"],
    [() => new Response("private", { status: 500 }), "http_server"],
    [() => new Response("private", { headers: { "Content-Type": "text/html" } }), "format"],
    [() => new Response(png, { headers: { "Content-Type": "image/png", "Content-Length": "5242881" } }), "size"],
    [() => new Response("invalid", { headers: { "Content-Type": "image/png" } }), "invalid"],
  ];
  for (const [makeResponse, code] of checks) {
    let calls = 0;
    const result = await fetchDiscordImage(url, async () => { calls++; return makeResponse(); });
    assert.equal(result.code, code);
    assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(result), /private|secret|evil/);
  }
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(5 * 1024 * 1024 + 1));
    controller.close();
  } });
  assert.equal((await fetchDiscordImage(url, async () => new Response(stream, { headers: { "Content-Type": "image/png" } }))).code, "size");
});

test("private image server accepts only its POST endpoint and returns verified bytes", async t => {
  const server = createImageServer(async () => new Response(png, { headers: { "Content-Type": "image/png" } }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${origin}/image`)).status, 404);
  assert.equal((await fetch(`${origin}/image?url=secret`, { method: "POST" })).status, 404);
  const response = await fetch(`${origin}/image`, { method: "POST", body: JSON.stringify({ url }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...png]);
  const bad = await fetch(`${origin}/image`, { method: "POST", body: JSON.stringify({ url: "https://bad.test/secret" }) });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: "invalid_url" });
});
