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
      return serveIcon(url.pathname);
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
      const withImage = addChannelImage(
        cleaned,
        `${url.origin}/apple-touch-icon.png`
      );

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

async function serveIcon(path) {
  // 1) ลอง path เดียวกันบน Blognone ก่อน
  let icon = await fetchImage(`${ORIGIN}${path}`);

  // 2) ถ้าไม่มี อ่าน <link rel="icon"> จากหน้าแรกของ Blognone
  if (!icon) {
    const wantApple = path.startsWith("/apple-touch-icon");
    for (const href of await discoverIconUrls(wantApple)) {
      icon = await fetchImage(href);
      if (icon) break;
    }
  }

  // 3) สุดท้ายใช้ /favicon.ico ของ Blognone
  if (!icon && path !== "/favicon.ico") {
    icon = await fetchImage(`${ORIGIN}/favicon.ico`);
  }

  if (!icon) {
    return new Response("Not found", { status: 404 });
  }

  return new Response(icon.body, {
    headers: {
      "Content-Type": icon.type,
      "Cache-Control": `public, max-age=${ICON_TTL}, s-maxage=${ICON_TTL}`,
      "Access-Control-Allow-Origin": "*",
    },
  });
}

async function fetchImage(href) {
  try {
    const res = await fetch(href, {
      headers: { "User-Agent": USER_AGENT },
      cf: { cacheEverything: true, cacheTtl: ICON_TTL },
    });
    if (!res.ok) return null;
    const type = (res.headers.get("Content-Type") || "").split(";")[0].trim();
    if (!type.startsWith("image/")) return null;
    return { body: await res.arrayBuffer(), type };
  } catch {
    return null;
  }
}

async function discoverIconUrls(wantApple) {
  try {
    const res = await fetch(`${ORIGIN}/`, {
      headers: { "User-Agent": USER_AGENT },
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
