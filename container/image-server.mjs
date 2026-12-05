import { createServer } from "node:http";

const HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net", "images-ext-1.discordapp.net", "images-ext-2.discordapp.net"]);
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REQUEST = 4096;
const TIMEOUT_MS = 20_000;

function imageUrl(value) {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const authority = /^https:\/\/([^/?#]*)/i.exec(value)?.[1];
    if (!authority || authority.includes(":")) return null;
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password || !HOSTS.has(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function validImage(bytes, mime) {
  if (mime === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === "image/jpeg") return bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  if (mime === "image/gif") return ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"));
  return mime === "image/webp" && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
}

function failure(code, status) {
  return { code, status };
}

export async function fetchDiscordImage(value, fetchImage = fetch) {
  const url = imageUrl(value);
  if (!url) return failure("invalid_url", 400);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await fetchImage(url, { signal, redirect: "manual" });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (response.status >= 300 && response.status < 400) return failure("redirect", 502);
      if (response.status === 401 || response.status === 403) return failure("http_forbidden", 502);
      if (response.status === 404) return failure("http_missing", 502);
      if (response.status === 429) return failure("http_rate", 502);
      if (response.status >= 500) return failure("http_server", 502);
      return failure("http_other", 502);
    }
    const mime = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime)) {
      await response.body.cancel();
      return failure("format", 415);
    }
    if (Number(response.headers.get("content-length")) > MAX_BYTES) {
      await response.body.cancel();
      return failure("size", 413);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        length += chunk.length;
        if (length > MAX_BYTES) {
          await reader.cancel();
          return failure("size", 413);
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks, length);
    if (!validImage(bytes, mime)) return failure("invalid", 415);
    return { bytes, mime };
  } catch {
    return signal.aborted ? failure("timeout", 504) : failure("network", 502);
  }
}

export function createImageServer(fetchImage = fetch) {
  return createServer((request, response) => {
    void handleImage(request, response, fetchImage).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
}

async function handleImage(request, response, fetchImage) {
    if (request.method !== "POST" || request.url !== "/image") {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > MAX_REQUEST) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    let data;
    try {
      data = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
    } catch {
      response.writeHead(400).end();
      return;
    }
    const result = await fetchDiscordImage(data?.url, fetchImage);
    response.setHeader("cache-control", "no-store");
    if (result.code) {
      response.setHeader("x-image-failure", result.code);
      response.writeHead(result.status, { "content-type": "application/json" }).end(JSON.stringify({ error: result.code }));
    } else {
      response.writeHead(200, { "content-type": result.mime }).end(result.bytes);
    }
}
