/**
 * Finished rows in a list of steps: the check says that they are done, and the
 * words are quiet, so what is left stands out. No line runs through them: a
 * struck line is hard to read. A pointer on the row gives the words full ink.
 */
export const DONE_ROW = 'group/done-row';

/** The words of a finished row inside `DONE_ROW`. */
export const DONE_TEXT = 'text-muted-foreground group-hover/done-row:text-foreground group-focus-within/done-row:text-foreground';
