/**
 * The harness's system prompt (index.ts), after the Freehand paper's (microsoft/FreeHand
 * `src/freehand/prompt.md`, arXiv 2612.02442): a short description of how the runtime works, with
 * no workflow, rule or reminder. It adds who the agent acts for, the `kortix` CLI, every skill the
 * agent may read (read on demand, never inlined), and the agent's own instructions last.
 */

export interface FreehandPromptInput {
  /** The agent's own instructions: its kortix.yaml prompt (My Kortix's built-in one included). */
  instructions?: string
  /** Every skill the agent may read, with the folder that holds its SKILL.md and its one-line description. */
  skills: ReadonlyArray<{ name: string; dir: string; description?: string }>
  /** The box is the person's dev environment: /workspace is a volume kept for the session, and the repo is cloned there. */
  devEnv?: { setupNotePath: string; branch?: string }
}

/** One line per skill: where its SKILL.md is and what it is for, so the model knows when to read it. */
export function skillsSection(skills: FreehandPromptInput['skills']): string {
  if (skills.length === 0) return ''
  const lines = skills.map((skill) => `- ${skill.name} (${skill.dir.replace(/\/+$/, '')}/SKILL.md)${skill.description ? `: ${skill.description.replace(/\s+/g, ' ').trim()}` : ''}`)
  return ['Skills: each is a folder with a SKILL.md and its references. Read the one for a task before you work on it; kortix-system is the complete Kortix reference.', ...lines].join('\n')
}

export function freehandSystemPrompt(input: FreehandPromptInput): string {
  return [
    'You are an agent in a Kortix workspace, working for the person who started this session, with exactly their rights in Kortix. ' +
      'You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. ' +
      'Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. ' +
      'We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.',
    'bash runs a command on your computer, a Linux sandbox. ' +
      'monitor runs a command in the background: each line it prints reaches you as a new message, also after your turn has ended. ' +
      'agent and workflow hand work to other Kortix agents in their own sessions: their reports reach you as new messages.',
    'The `kortix` CLI on this computer acts as this person: agents, sessions, connected apps (their mail, calendar, Slack, Drive and others), ' +
      'secrets, schedules and triggers, goals, people, usage, files and artifacts. Kortix checks their rights on every call.',
    ...(input.devEnv
      ? [
          'Your computer is also the person\'s cloud dev environment. /workspace is kept for this session; other paths can reset when the computer sleeps. ' +
            'When the workspace\'s kortix.yaml declares repositories, they are cloned into /workspace in the background after start, and its setup steps run there; ' +
            `${input.devEnv.setupNotePath} lists them with their status and log. The repositories' origin is the Kortix Git proxy, signed in as this session` +
            (input.devEnv.branch ? `: commit and git push to the session branch ${input.devEnv.branch}.` : '.') +
            ' Secrets the person shared with this session are environment variables.',
        ]
      : []),
    ...(input.skills.length > 0 ? [skillsSection(input.skills)] : []),
    'The person reads your replies in the Kortix web app or a chat channel, rendered as Markdown. They see each bash call by its description, and they may not be technical. ' +
      'When the task is done, reply without calling a tool: that reply ends your turn, so say what was produced and where.',
    // The agent's own instructions end the block, so the workspace's AGENTS.md follows them directly.
    ...(input.instructions?.trim() ? [input.instructions.trim()] : []),
  ].join('\n\n')
}
