/**
 * exceljs のストリーム読み込み（WorkbookReader）は unzipper を使う唯一の経路。
 * pnpm.overrides で unzipper を 0.10 → 0.12 に上げた（buffers のライセンス表記なし、LCC-3）ので、
 * exceljs が書いた xlsx を unzipper 経由で読み戻せることを確かめる。
 */
import { createRequire } from 'module';
import { PassThrough, Readable } from 'stream';
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';

async function writeXlsx(
  rows: Array<[string, number, string]>
): Promise<Buffer> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve, reject) => {
    out.on('end', resolve);
    out.on('error', reject);
  });

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: out,
    useSharedStrings: true,
  });
  const ws = wb.addWorksheet('Vulnerabilities');
  ws.addRow(['cve', 'score', 'summary']).commit();
  for (const r of rows) ws.addRow(r).commit();
  ws.commit();
  await wb.commit();
  await done;
  return Buffer.concat(chunks);
}

async function readXlsx(
  buf: Buffer
): Promise<{ sheets: string[]; rows: unknown[][] }> {
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from([buf]), {
    sharedStrings: 'cache',
    worksheets: 'emit',
  });
  const rows: unknown[][] = [];
  for await (const ws of reader) {
    for await (const row of ws) {
      rows.push((row.values as unknown[]).slice(1));
    }
  }
  // worksheet の name は、workbook.xml を読み終える前に worksheet を emit すると既定名（Sheet1）になる。
  // emit の順に依らないよう、読み終えた後の workbook.xml の model から名前を取り、並べ替えて比べる。
  const model = (
    reader as unknown as { model?: { sheets?: { name: string }[] } }
  ).model;
  const sheets = (model?.sheets ?? []).map(s => s.name).sort();
  return { sheets, rows };
}

describe('exceljs + unzipper 0.12: xlsx の読み戻し', () => {
  it('exceljs が解決する unzipper は 0.12.5 以上（override が効いている）', () => {
    const fromExceljs = createRequire(require.resolve('exceljs'));
    const { version } = fromExceljs('unzipper/package.json') as {
      version: string;
    };
    const [major, minor, patch] = version.split('.').map(Number);
    expect(major).toBe(0);
    expect(minor * 1000 + patch).toBeGreaterThanOrEqual(12 * 1000 + 5);
  });

  it('writeBuffer（JSZip）で書いた xlsx も読める', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Summary').addRow(['CVE-2026-0003', 7.5, 'DoS']);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const { sheets, rows } = await readXlsx(buf);
    expect(sheets).toEqual(['Summary']);
    expect(rows).toEqual([['CVE-2026-0003', 7.5, 'DoS']]);
  });

  it('ストリームで書いた xlsx を WorkbookReader で読める（共有文字列・数値）', async () => {
    const input: Array<[string, number, string]> = [
      ['CVE-2026-0001', 9.8, 'リモートからのコード実行'],
      ['CVE-2026-0002', 5.3, 'information disclosure'],
      ['CVE-2026-0001', 9.8, 'リモートからのコード実行'],
    ];
    const buf = await writeXlsx(input);
    expect(buf.subarray(0, 2).toString('latin1')).toBe('PK');

    const { sheets, rows } = await readXlsx(buf);
    expect(sheets).toEqual(['Vulnerabilities']);
    expect(rows).toEqual([['cve', 'score', 'summary'], ...input]);
  });

  it('1000 行を読み戻せる（複数の zip エントリの読み進め）', async () => {
    const input = Array.from(
      { length: 1000 },
      (_, i) =>
        [`CVE-2026-${String(i).padStart(4, '0')}`, i / 100, `row ${i}`] as [
          string,
          number,
          string,
        ]
    );
    const { rows } = await readXlsx(await writeXlsx(input));
    expect(rows).toHaveLength(1001);
    expect(rows[1000]).toEqual(input[999]);
  });

  it('壊れた入力では reject する', async () => {
    await expect(readXlsx(Buffer.from('not a zip file'))).rejects.toThrow();
  });
});
