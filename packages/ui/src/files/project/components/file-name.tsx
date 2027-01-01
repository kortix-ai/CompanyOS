/** The letters a long name always keeps: its version and extension tell two files apart. */
const NAME_END = 9;

/** A file's name on one line. A long one gives way before its ending. */
export function FileName({ name }: { name: string }) {
  const cut = Math.max(0, name.length - NAME_END);
  return (
    <span className="flex min-w-0 whitespace-pre">
      <span className="min-w-0 truncate">{name.slice(0, cut)}</span>
      <span className="shrink-0">{name.slice(cut)}</span>
    </span>
  );
}
