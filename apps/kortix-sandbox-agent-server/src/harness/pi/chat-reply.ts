/**
 * An agent's own reply in its chat, told apart from every other bash line.
 *
 * In a chat session the person sees only what the agent posts with
 * `kortix board post`. An agent whose rules ask before a command asked the
 * person before each of its own answers too, and a refusal lost the answer.
 * So a call that only answers, or only reads, that chat needs no approval
 * (runtime.ts `rootRule`). A `deny` still refuses it.
 *
 * The whole line must be that one command with literal text. Anything the
 * shell fills in or runs (`$NAME`, a backtick, `;`, `|`, `>`, an unquoted
 * heredoc), a file (`--file`) and another place to send to (`--host`,
 * `--workspace`) make it an ordinary command, and the rules decide.
 */

const CHAT_COMMAND = /^kortix[ \t]+(?:board|chat)[ \t]+(?:post|send|history)(?=[ \t]|$)/
/** One quoted word the shell takes as it is written. */
const LITERAL = /'[^']*'|"(?:[^"\\$`]|\\["\\$`\n])*"/g
/** Words apart from each other: a plain one, or a quoted one (`\0`) alone or as an option's value. */
const WORDS = /^(?:[ \t]+(?:(?:--[a-z]+=)?\0|[\w@%+=:,./-]+))*[ \t]*$/
const LITERAL_HEREDOC = /[ \t]+<<[ \t]*(['"])(\w+)\1[ \t]*$/
/** The options that keep the message in this chat. */
const OPTIONS = new Set(['--artifact', '--json', '--limit', '--before', '--search', '--thread'])

/** Whether a bash line only posts to, or reads, the agent's own chat. Pure. */
export function isChatReply(line: string): boolean {
  let command = line.trim()
  const newline = command.indexOf('\n')
  const heredoc = newline < 0 ? null : LITERAL_HEREDOC.exec(command.slice(0, newline))
  if (heredoc) {
    // The body ends at the first line that is the mark: nothing may follow it.
    const body = command.slice(newline + 1).split('\n')
    if (body.indexOf(heredoc[2]!) !== body.length - 1) return false
    command = command.slice(0, heredoc.index)
  }
  const head = CHAT_COMMAND.exec(command)
  if (!head) return false
  const words = command.slice(head[0].length).replace(LITERAL, (quoted) => (quoted.startsWith('--', 1) ? '$' : '\0'))
  if (!WORDS.test(words)) return false
  return words.split(/[ \t]+/).every((word) => !word.startsWith('--') || OPTIONS.has(word.split('=', 1)[0]!))
}
