const ORIGIN = "https://www.blognone.com";
const FEED_URL = `${ORIGIN}/node/feed`;
const USER_AGENT =
  "Mozilla/5.0 (compatible; BlognoneWorker/1.0; +https://acit.workers.dev)";

// path ที่แอปอ่าน RSS มักขอ icon จาก host ของ feed
const ICON_PATHS = new Set([
  "/favicon.ico",
  "/favicon.png",
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
]);
const ICON_TTL = 86400; // 1 วัน

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // เสิร์ฟ favicon ของ Blognone แทนการคืน XML ของ feed
    if (ICON_PATHS.has(url.pathname)) {
      return serveIcon(url.pathname, url.origin, ctx);
    }

    try {
      const res = await fetch(FEED_URL, {
        headers: { "User-Agent": USER_AGENT },
      });

      if (!res.ok) {
        throw new Error(`Upstream returned ${res.status}`);
      }

      const xml = await res.text();

      // ประมวลผลเฉพาะ <description>...</description> ที่มีเนื้อหา
      const cleaned = xml.replace(
        /<description>([\s\S]*?)<\/description>/g,
        (match, raw) => {
          const trimmed = raw.trim();
          // ข้าม description ว่าง (เช่น channel description)
          if (!trimmed || trimmed === "/") return match;

          let html = decodeEntities(trimmed);

          // 1) ลบ <span> แรกที่เป็น title ซ้ำ
          html = html.replace(/^\s*<span[^>]*>[\s\S]*?<\/span>\s*/, "");

          // 2) ลบ span ที่มี author link (View user profile)
          html = html.replace(
            /<span[^>]*>\s*<a[^>]*title\s*=\s*["']View user profile\.["'][^>]*>[\s\S]*?<\/a>\s*<\/span>/gi,
            ""
          );

          // 3) ลบ span ที่ครอบ <time>
          html = html.replace(
            /<span[^>]*>\s*<time[\s\S]*?<\/time>\s*<\/span>/gi,
            ""
          );

          // 4) ดึงเฉพาะเนื้อหาใน .field-item (ถ้ามี)
          const fieldItemMatch = html.match(
            /<div\s+class\s*=\s*["']field-item["'][^>]*>([\s\S]*)<\/div>\s*<\/div>\s*$/
          );
          if (fieldItemMatch) {
            html = fieldItemMatch[1].trim();
          }

          // 5) ลบ </div> ส่วนเกินที่ไม่มีคู่เปิด
          html = balanceDivTags(html.trim());

          return `<description>${encodeForXml(html)}</description>`;
        }
      );

      // ใส่ <image> ให้ channel (ถ้ายังไม่มี) ชี้ไปที่ icon บน host ของ Worker เอง
      // ใส่เฉพาะเมื่อหาไอคอนได้จริง เพื่อไม่ชี้ไปที่ 404
      const icon = await getIcon("apple", url.origin, ctx);
      const withImage = icon
        ? addChannelImage(cleaned, `${url.origin}/apple-touch-icon.png`)
        : cleaned;

      return new Response(withImage, {
        headers: {
          "Content-Type": "application/xml; charset=UTF-8",
          "Cache-Control": "public, max-age=300, s-maxage=300",
          "Access-Control-Allow-Origin": "*",
        },
      });
    } catch (err) {
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>\n<error>${escapeXml(err.message)}</error>`,
        {
          status: 502,
          headers: { "Content-Type": "application/xml; charset=UTF-8" },
        }
      );
    }
  },
};

// === Favicon ===

// ไอคอนสำรองจากบริการ favicon ของ Google ใช้เมื่อดึงจาก Blognone ไม่ได้
const FALLBACK_ICON = "https://www.google.com/s2/favicons?domain=www.blognone.com&sz=128";
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MISS_TTL = 3600; // ถ้าหาไม่เจอ จำไว้ 1 ชั่วโมงก่อนลองใหม่

async function serveIcon(path, origin, ctx) {
  const variant = path.startsWith("/apple-touch-icon") ? "apple" : "favicon";
  const icon = await getIcon(variant, origin, ctx);

  if (!icon) {
    return new Response("Not found", {
      status: 404,
      headers: { "Cache-Control": `public, max-age=${MISS_TTL}` },
    });
  }

  return new Response(icon.body, {
    headers: {
      "Content-Type": icon.type,
      "Cache-Control": `public, max-age=${ICON_TTL}, s-maxage=${ICON_TTL}`,
      "Access-Control-Allow-Origin": "*",
      "X-Icon-Source": icon.source,
    },
  });
}

// หาไอคอนแล้ว cache ผลไว้ใน Cache API ของ Worker เอง (ทั้งเจอและไม่เจอ)
async function getIcon(variant, origin, ctx) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(`${origin}/__icon/${variant}`);

  if (cache) {
    const hit = await cache.match(key);
    if (hit) {
      if (hit.headers.get("X-Icon-Miss")) return null;
      return {
        body: await hit.arrayBuffer(),
        type: hit.headers.get("Content-Type"),
        source: hit.headers.get("X-Icon-Source") || "",
      };
    }
  }

  const icon = await resolveIcon(variant);

  if (cache) {
    const stored = icon
      ? new Response(icon.body, {
          headers: {
            "Content-Type": icon.type,
            "X-Icon-Source": icon.source,
            "Cache-Control": `public, max-age=${ICON_TTL}`,
          },
        })
      : new Response("", {
          headers: {
            "X-Icon-Miss": "1",
            "Cache-Control": `public, max-age=${MISS_TTL}`,
          },
        });
    const put = cache.put(key, stored);
    if (ctx && ctx.waitUntil) ctx.waitUntil(put);
    else await put;
  }

  return icon;
}

async function resolveIcon(variant) {
  const direct =
    variant === "apple"
      ? [
          `${ORIGIN}/apple-touch-icon.png`,
          `${ORIGIN}/apple-touch-icon-precomposed.png`,
        ]
      : [`${ORIGIN}/favicon.ico`];

  const tried = new Set();
  const tryList = async (list) => {
    for (const href of list) {
      if (tried.has(href)) continue;
      tried.add(href);
      const icon = await fetchImage(href);
      if (icon) return icon;
    }
    return null;
  };

  // 1) path ตรงบน Blognone  2) <link rel="icon"> จากหน้าแรก
  // 3) path อื่นที่พบบ่อย  4) บริการ favicon ของ Google
  return (
    (await tryList(direct)) ||
    (await tryList(await discoverIconUrls(variant === "apple"))) ||
    (await tryList([
      `${ORIGIN}/favicon.ico`,
      `${ORIGIN}/favicon.png`,
      `${ORIGIN}/apple-touch-icon.png`,
    ])) ||
    (await tryList([FALLBACK_ICON]))
  );
}

async function fetchImage(href) {
  try {
    const res = await fetch(href, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "image/avif,image/webp,image/png,image/svg+xml,image/*,*/*;q=0.8",
      },
      redirect: "follow",
      cf: { cacheEverything: true, cacheTtl: ICON_TTL },
    });
    if (!res.ok) return null;
    const body = await res.arrayBuffer();
    if (body.byteLength === 0) return null;

    // เชื่อไบต์ของไฟล์ก่อน เพราะบางเว็บส่ง Content-Type ของไอคอนผิด
    const header = (res.headers.get("Content-Type") || "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    const type =
      sniffImageType(body) || (header.startsWith("image/") ? header : null);
    if (!type) return null;
    return { body, type, source: href };
  } catch {
    return null;
  }
}

function sniffImageType(buf) {
  const b = new Uint8Array(buf.slice(0, 12));
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return "image/x-icon";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  const head = new TextDecoder().decode(buf.slice(0, 512)).trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    return "image/svg+xml";
  }
  return null;
}

async function discoverIconUrls(wantApple) {
  try {
    const res = await fetch(`${ORIGIN}/`, {
      headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
      cf: { cacheEverything: true, cacheTtl: ICON_TTL },
    });
    if (!res.ok) return [];
    const html = await res.text();
    const apple = [];
    const plain = [];
    for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
      const rel = (tag.match(/\brel\s*=\s*["']([^"']+)["']/i) || [])[1];
      const href = (tag.match(/\bhref\s*=\s*["']([^"']+)["']/i) || [])[1];
      if (!rel || !href || !/\bicon\b/i.test(rel)) continue;
      let abs;
      try {
        abs = new URL(decodeEntities(href), `${ORIGIN}/`);
      } catch {
        continue;
      }
      if (abs.protocol !== "https:" && abs.protocol !== "http:") continue;
      (/apple-touch-icon/i.test(rel) ? apple : plain).push(abs.href);
    }
    return wantApple ? [...apple, ...plain] : [...plain, ...apple];
  } catch {
    return [];
  }
}

// ใส่ <image> ใน <channel> ถ้า feed ต้นทางยังไม่มี
function addChannelImage(xml, imageUrl) {
  const firstItem = xml.search(/<item[\s>]/);
  const head = firstItem === -1 ? xml : xml.slice(0, firstItem);
  if (/<image[\s>]/.test(head)) return xml;

  const title = (head.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "Blognone";
  const link = (head.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || `${ORIGIN}/`;
  const image =
    `<image><url>${escapeXml(imageUrl)}</url>` +
    `<title>${title.trim()}</title><link>${link.trim()}</link></image>\n`;

  if (firstItem !== -1) {
    return xml.slice(0, firstItem) + image + xml.slice(firstItem);
  }
  return xml.replace(/<\/channel>/, `${image}</channel>`);
}

// === Utility Functions ===

function decodeEntities(str) {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) =>
      String.fromCharCode(parseInt(h, 16))
    );
}

function encodeForXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function balanceDivTags(html) {
  const openCount = (html.match(/<div[\s>]/gi) || []).length;
  const closeCount = (html.match(/<\/div>/gi) || []).length;
  const excess = closeCount - openCount;
  if (excess > 0) {
    let result = html;
    for (let i = 0; i < excess; i++) {
      result = result.replace(/<\/div>\s*$/, "");
    }
    return result.trim();
  }
  return html;
}
