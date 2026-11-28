import { describe, expect, it } from 'vitest';
import { pdfText } from './pdf';

/**
 * A synthetic disclosure written by us (contracts rule: no third-party PDFs): one line of
 * Helvetica text per page, a minimal PDF 1.4 file with a correct xref table.
 */
function disclosure(pages: readonly string[]): Uint8Array {
  const n = pages.length;
  const font = 3 + 2 * n;
  const kids = pages.map((_, i) => `${String(3 + 2 * i)} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${String(n)} >>`,
    ...pages.flatMap((text, i) => {
      const stream = `BT /F1 10 Tf 40 700 Td (${text}) Tj ET`;
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${String(4 + 2 * i)} 0 R /Resources << /Font << /F1 ${String(font)} 0 R >> >> >>`,
        `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
      ];
    }),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${String(i + 1)} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

describe('pdfText', () => {
  it('reads every page as one line of text', async () => {
    const text = await pdfText(
      disclosure([
        'Interest is compounded daily and credited monthly.',
        'Early withdrawal penalty: 90 days of simple interest on terms of 12 months or less.',
      ]),
    );
    expect(text).toBe(
      'Interest is compounded daily and credited monthly. Early withdrawal penalty: 90 days of simple interest on terms of 12 months or less.',
    );
  });

  it('rejects bytes that are not a PDF', async () => {
    await expect(pdfText(new TextEncoder().encode('<html></html>'))).rejects.toThrow();
  });
});
