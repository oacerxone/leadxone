/** A first design in the colours of the business: a table layout with inline styles, which every mail app can show. */
export interface BrandLook { name: string; color?: string; logoUrl?: string; signature?: string; website?: string; bookingUrl?: string }
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
/** Black or white, whichever is easier to read on the colour. */
export function textOn(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => { const v = parseInt(hex.slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#111111' : '#ffffff';
}
const web = (u?: string) => { const v = (u ?? '').trim(); return /^https?:\/\/\S+$/i.test(v) ? v : /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(v) ? `https://${v}` : ''; };
/** Placeholder text. Campaigns refuse to go out while it is still there. */
export const PLACEHOLDERS = ['Say in one or two sentences why you are writing and what is in it for the reader.', 'Add one detail that matters to them, then ask one clear question.'];
export function brandedEmail(b: BrandLook): string {
  const color = /^#[0-9a-f]{6}$/i.test(b.color ?? '') ? b.color! : '#1f4fd8', link = web(b.bookingUrl) || web(b.website), logo = /^https:\/\/\S+$/i.test(b.logoUrl ?? '') ? b.logoUrl! : '';
  const head = logo ? `<img src="${esc(logo)}" alt="${esc(b.name)}" height="44" style="display:block;height:44px;width:auto;border:0">` : `<span style="font-size:20px;font-weight:bold;color:${color}">${esc(b.name)}</span>`;
  const sign = (b.signature ?? '').trim() ? (/<[a-z]/i.test(b.signature!) ? b.signature! : esc(b.signature!.trim()).replace(/\n/g, '<br>')) : `${esc('{{sender.name}}')}<br>${esc(b.name)}`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td style="padding:0 0 18px;border-bottom:3px solid ${color}">${head}</td></tr>
<tr><td style="padding:26px 0 0;font-size:16px;line-height:25px;color:#1c2430">
<p style="margin:0 0 16px">Hello {{contact.first_name|there}},</p>
<p style="margin:0 0 16px">${PLACEHOLDERS[0]}</p>
<p style="margin:0 0 24px">${PLACEHOLDERS[1]}</p>${link ? `
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${color}" style="border-radius:6px"><a href="${esc(link)}" style="display:inline-block;padding:12px 22px;font-weight:bold;color:${textOn(color)};text-decoration:none">${web(b.bookingUrl) ? 'Book a time' : 'Visit our website'}</a></td></tr></table>` : ''}
<p style="margin:26px 0 0">${sign}</p>
</td></tr>
</table>`;
}
