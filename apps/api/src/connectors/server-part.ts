/**
 * Strix reviews 18, 19 and 20: whether a Postman variable (`{{name}}`) writes
 * the scheme or host of a call target. A call renders such a variable from its
 * arguments (`call.ts` `renderPostmanTemplate`), so the caller chooses the
 * server. The server pin (`server-pin.ts`) approves no such server, and a call
 * attaches no credential to one (`call.ts`).
 *
 * The answer comes from the URL parser itself, never from slicing the text: the
 * parser drops tabs and newlines and reads a backslash as a slash, so a text
 * slice misses `https:/\t/{{host}}` (Strix review 20).
 */

/** The template syntax `call.ts` renders. */
const TEMPLATE = /{{\s*([^{}]+?)\s*}}/g;

/** What the parser reads as the server of `url`: scheme, user, password and host. Null: it does not parse. */
function serverOfUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return [parsed.protocol, parsed.username, parsed.password, parsed.host].join(' ');
  } catch {
    return null;
  }
}

/**
 * Whether a variable writes the scheme or host of `template`
 * (`{{proto}}://host`, `https://{{host}}`, `{{baseUrl}}/path`,
 * `https:/\t/{{host}}`): the template rendered with two different values
 * names two servers, or does not parse.
 */
export function namesServerThroughVariable(template: string): boolean {
  if (!new RegExp(TEMPLATE.source).test(template)) return false;
  const first = serverOfUrl(template.replace(TEMPLATE, 'a'));
  const second = serverOfUrl(template.replace(TEMPLATE, 'b'));
  return first === null || second === null || first !== second;
}

/** A URL's scheme and host part as written, for a message: the text before its path, query or fragment, with the tabs and newlines a parser drops removed. */
export function serverPartOf(value: string): string {
  const text = value.replace(/[\t\n\r]/g, '').trim();
  // The text up to the first `:` before any path, and its slashes: `https://`, `https:`, `{{proto}}://`.
  const scheme = /^[^/\\?#:]*:[\\/]*/.exec(text)?.[0] ?? '';
  const rest = text.slice(scheme.length);
  const end = rest.search(/[/\\?#]/);
  return scheme + (end < 0 ? rest : rest.slice(0, end));
}
