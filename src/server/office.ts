import { zipSync, strToU8 } from 'fflate';

/**
 * Writes the current Excel (.xlsx) and Word (.docx) formats. Both are zipped XML, so this needs no
 * other library. Cells are typed text or numbers, never formulas, so exported data cannot run anything.
 */
export type Cell = string | number | boolean | null | undefined;
export interface Sheet { name: string; columns: string[]; rows: Cell[][] }
export interface Picture { data: Uint8Array; type: 'png' | 'jpeg'; width: number; height: number }
export type Block =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string } | { kind: 'text'; text: string; muted?: boolean }
  | { kind: 'bullets'; items: string[]; ordered?: boolean } | { kind: 'table'; columns: string[]; rows: Cell[][] };
export interface Doc { title: string; blocks: Block[]; color?: string; logo?: Picture | null }

export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
/** Characters that XML 1.0 forbids would make Office call the file damaged. */
// eslint-disable-next-line no-control-regex
const legal = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');
const x = (s: unknown) => legal(String(s ?? '')).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const zip = (files: Record<string, string | Uint8Array>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v]))));
const rels = (items: [string, string, string][]) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join('')}</Relationships>`;

/* ---------- Excel ---------- */
const MAX_CELL = 32_767, MAX_SHEET_ROWS = 1_048_575;
function column(i: number) { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; }
function sheetNames(names: string[]) {
  const used = new Set<string>();
  return names.map((n, i) => {
    const base = legal(n).replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').trim() || `Sheet ${i + 1}`;
    let v = base.slice(0, 31);
    for (let k = 2; used.has(v.toLowerCase()); k++) v = `${base.slice(0, 31 - String(k).length - 1)} ${k}`;
    used.add(v.toLowerCase());
    return v;
  });
}
export function xlsx(input: Sheet[]): Buffer {
  const sheets = input.length ? input : [{ name: 'Sheet 1', columns: [], rows: [] }], names = sheetNames(sheets.map((s) => s.name));
  const cell = (v: Cell, r: number, c: number, style = '') => {
    if (v === null || v === undefined || v === '') return '';
    const at = `r="${column(c)}${r}"${style}`;
    if (typeof v === 'number' && Number.isFinite(v)) return `<c ${at}><v>${v}</v></c>`;
    if (typeof v === 'boolean') return `<c ${at} t="b"><v>${v ? 1 : 0}</v></c>`;
    return `<c ${at} t="inlineStr"><is><t xml:space="preserve">${x(legal(String(v)).slice(0, MAX_CELL))}</t></is></c>`;
  };
  const files: Record<string, string> = {
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels': rels([['rId1', 'officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml': `${HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${x(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': rels([...sheets.map((_, i) => [`rId${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`] as [string, string, string]), [`rId${sheets.length + 1}`, 'styles', 'styles.xml']]),
    'xl/styles.xml': `${HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8ECF2"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  };
  sheets.forEach((s, i) => {
    const rows = s.rows.slice(0, MAX_SHEET_ROWS), widths = s.columns.map((h, c) => Math.min(60, Math.max(10, h.length + 2, ...rows.slice(0, 200).map((r) => Math.min(60, String(r[c] ?? '').length + 2)))));
    const body = [s.columns, ...rows].map((r, n) => `<row r="${n + 1}">${r.map((v, c) => cell(v, n + 1, c, n ? '' : ' s="1"')).join('')}</row>`).join('');
    files[`xl/worksheets/sheet${i + 1}.xml`] = `${HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${widths.length ? `<cols>${widths.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : ''}<sheetData>${body}</sheetData>${rows.length && s.columns.length ? `<autoFilter ref="A1:${column(s.columns.length - 1)}${rows.length + 1}"/>` : ''}</worksheet>`;
  });
  // A frozen pane needs a workbook view to belong to.
  files['xl/workbook.xml'] = files['xl/workbook.xml'].replace('<sheets>', '<bookViews><workbookView/></bookViews><sheets>');
  return zip(files);
}

/* ---------- Word ---------- */
/** Width of the text area on A4 with 2 cm margins, in twentieths of a point. */
const TEXT_WIDTH = 9638;
/** **bold** is the only inline mark. Links are written out, so that the address is visible on paper. */
const runs = (text: string, props = '') => legal(text).split(/(\*\*[^*\n]+\*\*)/).filter(Boolean).map((part) => {
  const bold = /^\*\*[^*\n]+\*\*$/.test(part), p = `${bold && !props.includes('<w:b/>') ? '<w:b/>' : ''}${props}`;
  return (bold ? part.slice(2, -2) : part).split('\n').map((line, i) => `<w:r>${p ? `<w:rPr>${p}</w:rPr>` : ''}${i ? '<w:br/>' : ''}<w:t xml:space="preserve">${x(line)}</w:t></w:r>`).join('');
}).join('');
const para = (text: string, style = '', props = '') => `<w:p>${style ? `<w:pPr>${style}</w:pPr>` : ''}${runs(text, props)}</w:p>`;
function columnWidths(columns: string[], rows: Cell[][]) {
  const want = columns.map((h, c) => Math.min(46, Math.max(8, h.length, ...rows.slice(0, 100).map((r) => String(r[c] ?? '').length)))), sum = want.reduce((a, b) => a + b, 0);
  return want.map((w) => Math.floor((w / sum) * TEXT_WIDTH));
}
function table(columns: string[], rows: Cell[][]) {
  if (!columns.length) return '';
  const widths = columnWidths(columns, rows), line = '<w:top w:val="single" w:sz="4" w:space="0" w:color="C9D0DA"/><w:left w:val="nil"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="C9D0DA"/><w:right w:val="nil"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="C9D0DA"/><w:insideV w:val="nil"/>';
  const numeric = columns.map((_, c) => rows.length > 0 && rows.every((r) => r[c] === null || r[c] === undefined || r[c] === '' || typeof r[c] === 'number'));
  const td = (v: Cell, c: number, head: boolean) => `<w:tc><w:tcPr><w:tcW w:w="${widths[c]}" w:type="dxa"/>${head ? '<w:shd w:val="clear" w:color="auto" w:fill="EEF1F5"/>' : ''}</w:tcPr>${para(typeof v === 'number' ? v.toLocaleString('en', { maximumFractionDigits: 2 }) : String(v ?? ''), `<w:spacing w:before="50" w:after="50" w:line="240" w:lineRule="auto"/>${numeric[c] ? '<w:jc w:val="right"/>' : ''}`, `${head ? '<w:b/>' : ''}<w:sz w:val="19"/>`)}</w:tc>`;
  const tr = (r: Cell[], head: boolean) => `<w:tr><w:trPr><w:cantSplit/>${head ? '<w:tblHeader/>' : ''}</w:trPr>${columns.map((_, c) => td(r[c], c, head)).join('')}</w:tr>`;
  return `<w:tbl><w:tblPr><w:tblW w:w="${TEXT_WIDTH}" w:type="dxa"/><w:tblBorders>${line}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="90" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${tr(columns, true)}${rows.map((r) => tr(r, false)).join('')}</w:tbl><w:p><w:pPr><w:spacing w:after="60"/></w:pPr></w:p>`;
}
export function docx(d: Doc): Buffer {
  const color = /^#[0-9a-f]{6}$/i.test(d.color ?? '') ? d.color!.slice(1).toUpperCase() : '1F4FD8';
  let lists = 0;
  const nums: string[] = [];
  const block = (b: Block): string => {
    if (b.kind === 'heading') return para(b.text, `<w:pStyle w:val="Heading${b.level}"/>`);
    if (b.kind === 'text') return para(b.text, '', b.muted ? '<w:color w:val="5B6472"/><w:sz w:val="19"/>' : '');
    if (b.kind === 'table') return table(b.columns, b.rows);
    // Every numbered list gets its own counter, or the second would continue the first.
    const id = b.ordered ? 2 + lists++ : 1;
    if (b.ordered) nums.push(`<w:num w:numId="${id}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`);
    return b.items.map((t) => para(t, `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr><w:spacing w:after="60"/>`)).join('');
  };
  const pic = d.logo && d.logo.width > 0 && d.logo.height > 0 ? d.logo : null;
  let image = '';
  if (pic) {
    // At most 5 cm wide and 2 cm high. One centimetre is 360,000 units.
    const f = Math.min(1_800_000 / pic.width, 720_000 / pic.height), cx = Math.max(1, Math.round(pic.width * f)), cy = Math.max(1, Math.round(pic.height * f));
    image = `<w:p><w:pPr><w:spacing w:after="200"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="1" name="Logo" descr="Logo"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="1" name="Logo"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId3"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  }
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', heading = (n: number, size: number, before: number, c: string) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${before}" w:after="100"/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/><w:color w:val="${c}"/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  const level = (id: number, fmt: string, text: string) => `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="454" w:hanging="284"/></w:pPr></w:lvl></w:abstractNum>`;
  const body = d.blocks.map(block).join('');
  return zip({
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${pic ? `<Default Extension="${pic.type}" ContentType="image/${pic.type}"/>` : ''}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`,
    '_rels/.rels': rels([['rId1', 'officeDocument', 'word/document.xml']]),
    'word/_rels/document.xml.rels': rels([['rId1', 'styles', 'styles.xml'], ['rId2', 'numbering', 'numbering.xml'], ...(pic ? [['rId3', 'image', `media/logo.${pic.type}`] as [string, string, string]] : [])]),
    'word/styles.xml': `${HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="120" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:b/><w:color w:val="${color}"/><w:sz w:val="48"/></w:rPr></w:style>${heading(1, 32, 360, color)}${heading(2, 26, 280, '1C2430')}${heading(3, 23, 200, '1C2430')}</w:styles>`,
    'word/numbering.xml': `${HEAD}<w:numbering ${W}>${level(0, 'bullet', '•')}${level(1, 'decimal', '%1.')}<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${nums.join('')}</w:numbering>`,
    'word/document.xml': `${HEAD}<w:document ${W} xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${image}${para(d.title, '<w:pStyle w:val="Title"/>')}${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    ...(pic ? { [`word/media/logo.${pic.type}`]: pic.data } : {}),
  });
}

/** Reads the size from the file itself. Anything that is not a PNG or JPEG is refused. */
export function picture(b: Uint8Array): Picture | null {
  const v = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  if (v.length > 24 && v.readUInt32BE(0) === 0x89504e47) return { data: b, type: 'png', width: v.readUInt32BE(16), height: v.readUInt32BE(20) };
  if (v.length > 4 && v.readUInt16BE(0) === 0xffd8) for (let i = 2; i + 9 < v.length && v[i] === 0xff;) {
    const m = v[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { data: b, type: 'jpeg', height: v.readUInt16BE(i + 5), width: v.readUInt16BE(i + 7) };
    i += 2 + v.readUInt16BE(i + 2);
  }
  return null;
}

/** The part of Markdown that a business document needs. Everything else stays readable as plain text. */
export function fromMarkdown(md: string): Block[] {
  const out: Block[] = [], lines = legal(md).replace(/\r\n?/g, '\n').split('\n');
  const inline = (s: string) => s.replace(/!?\[([^\]]*)\]\(<?([^)\s>]+)>?[^)]*\)/g, (_, t, u) => (!t || t === u || !/^https?:/.test(u) ? t || u : `${t} (${u})`)).replace(/`([^`]+)`/g, '$1').replace(/__([^_\n]+)__/g, '**$1**').trim();
  const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => inline(c.replace(/\\\|/g, '|')).replace(/\*\*/g, ''));
  const item = /^\s*(?:[-*+•]|(\d+)[.)])\s+(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^\s*([-*_])(\s*\1){2,}\s*$/.test(l) || /^\s*```/.test(l)) continue;
    const h = /^(#{1,6})\s+(.*?)\s*#*$/.exec(l);
    if (h) { out.push({ kind: 'heading', level: Math.min(3, h[1].length) as 1 | 2 | 3, text: inline(h[2]).replace(/\*\*/g, '') }); continue; }
    if (l.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('-')) {
      const columns = cells(l), rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) rows.push(columns.map((_, c) => cells(lines[i])[c] ?? ''));
      i--; out.push({ kind: 'table', columns, rows }); continue;
    }
    const m = item.exec(l);
    if (m) {
      const items: string[] = [], ordered = !!m[1];
      for (; i < lines.length; i++) { const y = item.exec(lines[i]); if (y && !!y[1] === ordered) items.push(inline(y[2])); else if (/^\s{2,}\S/.test(lines[i]) && items.length && !y) items[items.length - 1] += ` ${inline(lines[i])}`; else break; }
      i--; out.push({ kind: 'bullets', items, ordered }); continue;
    }
    const t = [l.replace(/^\s*>\s?/, '')];
    while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#{1,6}\s|\s*```|\s*\|)/.test(lines[i + 1]) && !item.test(lines[i + 1])) t.push(lines[++i].replace(/^\s*>\s?/, ''));
    out.push({ kind: 'text', text: inline(t.join(' ')) });
  }
  return out;
}
