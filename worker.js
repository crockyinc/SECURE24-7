/**
 * Secure 24/7 Solutions — Cloudflare Worker
 *
 * Keyless server-side Google Drive folder sync cached at the edge for 15 minutes
 * (900s). Eliminates API keys and unreliable third-party CORS relays.
 */

const DEFAULT_FOLDER_ID = "19ToO-XaDG2h_Dh_ePd058qe0ZvMwq5dV";
const DEFAULT_CAM_FEED_FOLDER_ID = "1eceURe_8L3c0oaSVAiWVazyvtk_kA6K4";
const SYNC_TTL_SECONDS = 15 * 60; // 15 minutes
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{15,80}$/;
const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|bmp|avif|svg)$/i;

function extractFolderId(raw, fallbackId = DEFAULT_FOLDER_ID) {
  const s = String(raw || "").trim();
  if (!s) return fallbackId;
  if (DRIVE_ID_RE.test(s)) return s;
  const m = s.match(/\/folders\/([A-Za-z0-9_-]{15,80})/) || s.match(/[?&]id=([A-Za-z0-9_-]{15,80})/);
  return m ? m[1] : fallbackId;
}

function decodeHtmlEntities(str) {
  const named = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " "
  };
  return String(str).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower in named) return named[lower];
    if (lower.startsWith("#x")) {
      const cp = parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    if (lower.startsWith("#")) {
      const cp = parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
}

function naturalCompare(a, b) {
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
}

export function parseEmbeddedFolderHtml(htmlText) {
  if (!htmlText || typeof htmlText !== "string") return null;
  if (/accounts\.google\.com\/ServiceLogin/i.test(htmlText)) return null;
  if (!/flip-entry|flip-contents|flip-list-header|flip-folder-header/i.test(htmlText)) return null;

  const blocks = htmlText.split(/(?=<div[^>]+class="[^"]*\bflip-entry(?:\s|"))/i);
  const seen = new Set();
  const files = [];

  for (const block of blocks) {
    if (!/<div[^>]+class="[^"]*\bflip-entry(?:\s|")/i.test(block)) continue;
    const linkMatch = block.match(/<a[^>]+href="[^"]*\/file\/d\/([A-Za-z0-9_-]{15,80})[/?"]/i);
    if (!linkMatch) continue;

    const id = linkMatch[1];
    if (!DRIVE_ID_RE.test(id) || seen.has(id)) continue;

    const titleMatch = block.match(/<div[^>]+class="[^"]*flip-entry-title[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const rawTitle = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, "") : "";
    const name = decodeHtmlEntities(rawTitle).trim();

    const mimeMatch = block.match(/\/type\/([a-z0-9.+-]+\/[a-z0-9.+-]+)/i);
    const mime = mimeMatch ? mimeMatch[1].toLowerCase() : "";

    const isImage = mime.startsWith("image/") || IMAGE_EXT_RE.test(name);
    if (!isImage) continue;

    seen.add(id);
    files.push({ id, name, mime });
  }

  files.sort(naturalCompare);
  return files;
}

async function handleDriveFeed(request, env, ctx, { rawFolderId, fallbackFolderId, cachePath, manifestPath }) {
  const url = new URL(request.url);
  const folderId = extractFolderId(rawFolderId, fallbackFolderId);
  const forceRefresh = url.searchParams.get("refresh") === "1";

  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`${url.origin}${cachePath}?v=1&folder=${encodeURIComponent(folderId)}`, {
    method: "GET"
  });

  if (cache && !forceRefresh) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return request.method === "HEAD"
        ? new Response(null, { status: cached.status, headers: cached.headers })
        : cached;
    }
  }

  const driveUrl = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);

  try {
    const upstream = await fetch(driveUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Secure247GallerySync/1.0)"
      }
    });

    if (!upstream.ok) {
      throw new Error(`Drive HTTP ${upstream.status}`);
    }

    const htmlText = await upstream.text();
    const files = parseEmbeddedFolderHtml(htmlText);
    if (files === null) {
      throw new Error("Unrecognized Drive embeddedfolderview HTML");
    }

    const payload = JSON.stringify({
      folderId,
      syncedAt: new Date().toISOString(),
      refreshMinutes: 15,
      source: "google-drive-live",
      files
    });

    const headers = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": `public, max-age=${SYNC_TTL_SECONDS}, s-maxage=${SYNC_TTL_SECONDS}, stale-while-revalidate=60`,
      "X-Drive-Sync-TTL": String(SYNC_TTL_SECONDS)
    };

    const response = new Response(payload, { status: 200, headers });
    if (cache && ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }

    return request.method === "HEAD"
      ? new Response(null, { status: 200, headers })
      : response;
  } catch {
    // Fallback to bundled static manifest with short 60s retry TTL
    if (env && env.ASSETS) {
      const fallback = await env.ASSETS.fetch(new Request(`${url.origin}${manifestPath}`, { method: "GET" }));
      if (fallback.ok) {
        const data = await fallback.json();
        const body = JSON.stringify({
          folderId: data.folderId || folderId,
          syncedAt: null,
          refreshMinutes: 15,
          source: "manifest-fallback",
          files: Array.isArray(data.files) ? data.files : []
        });
        const headers = {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=60, s-maxage=60"
        };
        return request.method === "HEAD"
          ? new Response(null, { status: 200, headers })
          : new Response(body, { status: 200, headers });
      }
    }

    return new Response(JSON.stringify({ error: "Unable to reach Google Drive folder" }), {
      status: 502,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    });
  } finally {
    clearTimeout(timeout);
  }
}

function inferImageMime(entry) {
  const raw = String((entry && entry.mime) || "").toLowerCase().trim();
  if (raw.startsWith("image/")) return raw;
  const name = String((entry && entry.name) || "").toLowerCase();
  if (name.endsWith(".gif")) return "image/gif";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".avif")) return "image/avif";
  if (name.endsWith(".bmp")) return "image/bmp";
  if (name.endsWith(".svg")) return "image/svg+xml";
  return "";
}

async function findAllowedDriveFile(origin, fileId, env, ctx) {
  const feeds = [
    {
      rawFolderId: env && env.CAM_FEED_FOLDER_ID,
      fallbackFolderId: DEFAULT_CAM_FEED_FOLDER_ID,
      cachePath: "/api/cam-feed",
      manifestPath: "/cam-feed.json"
    },
    {
      rawFolderId: env && env.DRIVE_FOLDER_ID,
      fallbackFolderId: DEFAULT_FOLDER_ID,
      cachePath: "/api/drive-gallery",
      manifestPath: "/drive-gallery.json"
    }
  ];

  for (const cfg of feeds) {
    try {
      const res = await handleDriveFeed(new Request(`${origin}${cfg.cachePath}`, { method: "GET" }), env, ctx, cfg);
      if (!res.ok) continue;
      const data = await res.json();
      const files = Array.isArray(data && data.files) ? data.files : [];
      const match = files.find(f => f && f.id === fileId);
      if (match) return match;
    } catch {
      // Check next configured folder
    }
  }
  return null;
}

async function handleDriveMedia(request, env, ctx) {
  const url = new URL(request.url);
  const fileId = String(url.searchParams.get("id") || "").trim();
  if (!DRIVE_ID_RE.test(fileId)) {
    return new Response("Invalid file ID", { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  const allowed = await findAllowedDriveFile(url.origin, fileId, env, ctx);
  if (!allowed) {
    return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
  }

  const enc = encodeURIComponent(fileId);
  const fallbackMime = inferImageMime(allowed);
  const candidates = [
    `https://drive.usercontent.google.com/download?id=${enc}&export=download&confirm=t`,
    `https://lh3.googleusercontent.com/d/${enc}=s0`,
    `https://drive.google.com/uc?export=view&id=${enc}`,
    `https://lh3.googleusercontent.com/d/${enc}=w1600`,
    `https://drive.google.com/thumbnail?id=${enc}&sz=w1600`
  ];

  for (const target of candidates) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const upstream = await fetch(target, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; Secure247GallerySync/1.0)",
          "Accept": "image/*,*/*;q=0.8"
        },
        cf: {
          cacheTtl: SYNC_TTL_SECONDS,
          cacheEverything: true
        }
      });

      const rawCt = String(upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const isImageCt = rawCt.startsWith("image/");
      const isOctetImage = rawCt === "application/octet-stream" && fallbackMime.startsWith("image/");

      if (!upstream.ok || (!isImageCt && !isOctetImage)) {
        if (upstream.body && typeof upstream.body.cancel === "function") {
          upstream.body.cancel().catch(() => {});
        }
        continue;
      }

      const headers = {
        "Content-Type": isImageCt ? rawCt : fallbackMime,
        "Cache-Control": `public, max-age=${SYNC_TTL_SECONDS}, s-maxage=${SYNC_TTL_SECONDS}, stale-while-revalidate=60`,
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff"
      };
      const contentLength = upstream.headers.get("content-length");
      if (contentLength) headers["Content-Length"] = contentLength;

      if (request.method === "HEAD") {
        if (upstream.body && typeof upstream.body.cancel === "function") {
          upstream.body.cancel().catch(() => {});
        }
        return new Response(null, { status: 200, headers });
      }
      return new Response(upstream.body, { status: 200, headers });
    } catch {
      // Try next candidate URL
    } finally {
      clearTimeout(timeout);
    }
  }

  return new Response("Unable to fetch Google Drive media", {
    status: 502,
    headers: { "Cache-Control": "no-store" }
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/drive-gallery" || url.pathname === "/api/cam-feed" || url.pathname === "/api/drive-media") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      if (url.pathname === "/api/drive-media") {
        return handleDriveMedia(request, env, ctx);
      }
      if (url.pathname === "/api/cam-feed") {
        return handleDriveFeed(request, env, ctx, {
          rawFolderId: env && env.CAM_FEED_FOLDER_ID,
          fallbackFolderId: DEFAULT_CAM_FEED_FOLDER_ID,
          cachePath: "/api/cam-feed",
          manifestPath: "/cam-feed.json"
        });
      }
      return handleDriveFeed(request, env, ctx, {
        rawFolderId: env && env.DRIVE_FOLDER_ID,
        fallbackFolderId: DEFAULT_FOLDER_ID,
        cachePath: "/api/drive-gallery",
        manifestPath: "/drive-gallery.json"
      });
    }
    return env.ASSETS.fetch(request);
  }
};
