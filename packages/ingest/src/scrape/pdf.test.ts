import { describe, expect, it } from 'vitest';
import { pdfText } from './pdf';
import { disclosure } from './test-pdf';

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
