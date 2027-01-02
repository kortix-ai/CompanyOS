import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { LinkCard } from './link-card';

const text = (html: string) => html.replace(/<[^>]+>/g, '');

test('a card shows its parts in one order, and an empty part takes no line', () => {
  const full = renderToStaticMarkup(
    <LinkCard title="Launch plan" reference="File · Company" description="What ships first." facts={[null, <span key="a">2 KB</span>]} state={{ tone: 'merged', label: 'Merged', glyph: <i /> }} />,
  );
  expect(text(full)).toBe('Launch planFile · CompanyWhat ships first.2 KBMerged');
  expect(full).toContain('bg-kortix-purple/15');
  const bare = renderToStaticMarkup(<LinkCard title="Launch plan" reference="File" description=" " facts={[null]} />);
  expect(text(bare)).toBe('Launch planFile');
  expect(bare.match(/<p/g)).toHaveLength(2);
});
