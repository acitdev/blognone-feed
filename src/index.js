const FEED_URL = "https://www.blognone.com/node/feed";

export default {
  async fetch(request, env, ctx) {
    try {
      const res = await fetch(FEED_URL, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; BlognoneWorker/1.0; +https://acit.workers.dev)",
        },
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

      return new Response(cleaned, {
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
