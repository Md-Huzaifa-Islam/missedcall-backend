/** Plain, inline-styled HTML emails (they render in Gmail and in the dev inbox). */

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export function layout(title: string, bodyHtml: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,sans-serif;color:#1f2933">
<div style="max-width:560px;margin:24px auto;background:#fff;border-radius:12px;padding:28px;border:1px solid #e4e7eb">
<div style="font-size:13px;color:#52606d;letter-spacing:.04em;text-transform:uppercase">MissedCall AI</div>
<h1 style="font-size:20px;margin:6px 0 18px">${esc(title)}</h1>
${bodyHtml}
<p style="font-size:12px;color:#7b8794;margin-top:28px">You receive this because you own this business on MissedCall AI.</p>
</div></body></html>`;
}

export const p = (text: string) =>
  `<p style="font-size:15px;line-height:1.5;margin:0 0 12px">${esc(text)}</p>`;
export const button = (href: string, label: string) =>
  `<p style="margin:18px 0"><a href="${esc(href)}" style="background:#0f8a7e;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-size:14px">${esc(label)}</a></p>`;
export const table = (rows: [string, string][]) =>
  `<table style="width:100%;border-collapse:collapse;font-size:14px;margin:8px 0 16px">${rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 0;color:#52606d;border-bottom:1px solid #eef0f2">${esc(k)}</td><td style="padding:6px 0;text-align:right;font-weight:600;border-bottom:1px solid #eef0f2">${esc(v)}</td></tr>`,
    )
    .join('')}</table>`;
export const list = (items: string[]) =>
  `<ul style="font-size:14px;line-height:1.6;padding-left:18px;margin:0 0 12px">${items.map((i) => `<li>${i}</li>`).join('')}</ul>`;
export const link = (href: string, label: string) =>
  `<a href="${esc(href)}" style="color:#0f8a7e">${esc(label)}</a>`;
export { esc };
