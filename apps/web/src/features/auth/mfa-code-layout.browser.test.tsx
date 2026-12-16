import { chromium, type Browser } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { Input } from '@kortix/ui/input';
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from '@kortix/ui/input-otp';

// The two-factor code field as the challenge screen draws it (mfa-step-up.tsx
// CodeCells, inside the dialog's `max-w-sm` column with `p-6`), next to the
// `Input size="xl"` its slots take their height from, laid out by real
// Chromium with the stylesheet @kortix/ui ships.
const css = readFileSync(import.meta.dir + '/../../../../../packages/ui/dist/styles.css', 'utf8');
const markup = renderToStaticMarkup(
  <main className="p-6">
    <div className="flex w-full max-w-sm flex-col">
      <Input size="xl" data-testid="reference" />
      <InputOTP maxLength={6} value="" onChange={() => {}} containerClassName="mt-2 gap-2 self-start">
        <InputOTPGroup>
          {[0, 1, 2].map((i) => (
            <InputOTPSlot key={i} index={i} />
          ))}
        </InputOTPGroup>
        <InputOTPSeparator />
        <InputOTPGroup>
          {[3, 4, 5].map((i) => (
            <InputOTPSlot key={i} index={i} />
          ))}
        </InputOTPGroup>
      </InputOTP>
    </div>
  </main>,
);

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_BROWSERS_PATH ? undefined : (Bun.which('chromium') ?? undefined),
    args: ['--no-sandbox'],
    timeout: 20_000,
  });
}, 30_000);

afterAll(async () => {
  await browser?.close();
});

for (const width of [375, 1358]) {
  for (const theme of ['light', 'dark']) {
    test(`six equal slots as tall as Input xl, no clipping or overflow at ${width}px, ${theme}`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.setContent(
        `<!doctype html><html class="${theme}"><head><style>${css}</style></head><body class="bg-background text-foreground">${markup}</body></html>`,
      );
      const layout = await page.evaluate(() => {
        const box = (el: Element) => {
          const { left, right, width, height } = el.getBoundingClientRect();
          return { left, right, width, height };
        };
        return {
          reference: box(document.querySelector('[data-testid="reference"]')!),
          slots: [...document.querySelectorAll('[data-slot="input-otp-slot"]')].map(box),
          separator: box(document.querySelector('[data-slot="input-otp-separator"]')!),
          viewport: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
        };
      });
      await page.close();

      const { reference, slots, separator } = layout;
      expect(slots).toHaveLength(6);
      // Every slot is a square as tall as the rendered Input xl (h-11).
      expect(reference.height).toBeGreaterThan(0);
      for (const slot of slots) {
        expect(slot.height).toBe(reference.height);
        expect(slot.width).toBe(slot.height);
      }
      // In order, touching within a group, never overlapping, separator between the groups.
      for (let i = 1; i < slots.length; i++) expect(slots[i].left).toBeGreaterThanOrEqual(slots[i - 1].right);
      expect(separator.width).toBeGreaterThan(0);
      expect(separator.left).toBeGreaterThanOrEqual(slots[2].right);
      expect(slots[3].left).toBeGreaterThanOrEqual(separator.right);
      // Inside the viewport, no horizontal scroll.
      expect(slots[0].left).toBeGreaterThanOrEqual(0);
      expect(slots[5].right).toBeLessThanOrEqual(layout.viewport);
      expect(layout.scrollWidth).toBeLessThanOrEqual(layout.viewport);
    }, 30_000);
  }
}
