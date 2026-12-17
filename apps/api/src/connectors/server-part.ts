/**
 * Strix reviews 18 and 19: the scheme and host part of a call target, and
 * whether a Postman variable (`{{name}}`) writes it. A call renders such a
 * variable from its arguments, so the caller chooses the server. The server
 * pin (`server-pin.ts`) approves no such server, and a call attaches no
 * credential to one (`call.ts`).
 */

/** A URL's scheme and host part: the text before its path, query or fragment. */
export function serverPartOf(value: string): string {
  // The text up to the first `:` before any path, and its slashes: `https://`, `https:`, `{{proto}}://`.
  const scheme = /^[^/\\?#:]*:[\\/]*/.exec(value)?.[0] ?? '';
  const rest = value.slice(scheme.length);
  const end = rest.search(/[/\\?#]/);
  return scheme + (end < 0 ? rest : rest.slice(0, end));
}

/** Whether a Postman variable writes the scheme or host of `template` (`{{proto}}://host`, `https://{{host}}`, `{{baseUrl}}/path`). */
export function namesServerThroughVariable(template: string): boolean {
  return serverPartOf(template.trim()).includes('{{');
}
