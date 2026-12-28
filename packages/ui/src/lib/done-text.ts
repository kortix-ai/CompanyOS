/**
 * Finished rows in a list of steps. At rest the words are quiet with a thin
 * line through them, so what is left stands out. A pointer on the row takes
 * the line away and gives the words full ink: a struck line is hard to read.
 * No fade: the words are readable in the same frame the pointer lands.
 */
export const DONE_ROW = 'group/done-row';

/** The words of a finished row inside `DONE_ROW`. */
export const DONE_TEXT =
  'text-muted-foreground decoration-muted-foreground/50 line-through group-hover/done-row:text-foreground group-hover/done-row:no-underline group-focus-within/done-row:text-foreground group-focus-within/done-row:no-underline';
