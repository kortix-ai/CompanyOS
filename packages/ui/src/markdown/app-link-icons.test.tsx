import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { IntlTestProvider } from '../test-utils/intl';
import { MarkdownLink } from './unified-markdown';

const mark = (href: string) =>
  renderToStaticMarkup(
    <IntlTestProvider locale="en" onError={() => {}}>
      <MarkdownLink href={href}>{href}</MarkdownLink>
    </IntlTestProvider>,
  );

test('each app link shows the logo in the colors of its app', () => {
  for (const [href, color] of [
    ['https://linear.app/example/issue/ENG-42/x', '#5E6AD2'],
    ['https://example.slack.com/archives/C123/p1234567890123456', '#36C5F0'],
    ['https://app.notion.com/p/0123456789abcdef0123456789abcdef', '#000000'],
    ['https://www.figma.com/design/abc123/Example', '#F24E1E'],
    ['https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/edit', '#3186FF'],
    ['https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/edit', '#0EBC5F'],
    ['https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/edit', '#F4B400'],
    ['https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp', '#FEC700'],
  ] as const) {
    const html = mark(href);
    expect(html).toContain(color);
    expect(html).not.toContain('text-muted-foreground');
  }
});

test('two marks on one page never share a gradient', () => {
  const href = 'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOp/edit';
  const html = renderToStaticMarkup(
    <IntlTestProvider locale="en" onError={() => {}}>
      <MarkdownLink href={href}>{href}</MarkdownLink>
      <MarkdownLink href={href}>{href}</MarkdownLink>
    </IntlTestProvider>,
  );
  const ids = [...html.matchAll(/<linearGradient id="([^"]+)"/g)].map((m) => m[1]);
  expect(new Set(ids).size).toBe(2);
});
