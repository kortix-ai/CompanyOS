import { describe, expect, test } from 'bun:test';
import { BOT_PROMPT_MAX, botPrompt, botPromptVersion } from './prompt';

const base = {
  botId: '00000000-0000-4000-8000-000000000001',
  projectId: '00000000-0000-4000-8000-000000000002',
  name: 'product designer',
  description: '',
  instructions: '',
  memory: '/Bots/00000000-0000-4000-8000-000000000001/Memory',
  memoryMine: '/Users/someone/Memory/bots/00000000-0000-4000-8000-000000000001',
};

describe('botPrompt', () => {
  test('a Bot with no instructions answers as its name and infers its role from it', () => {
    const { text, instructionsCut } = botPrompt(base);
    expect(instructionsCut).toBe(false);
    expect(text).toContain('You are product designer, a Bot in this workspace.');
    expect(text).toContain('Never call yourself Kortix');
    expect(text).toContain('Infer your job from your name and description');
    expect(text).toContain('you inferred the role from your name');
    expect(text).not.toContain('Standing instructions');
    expect(text.length).toBeLessThanOrEqual(BOT_PROMPT_MAX);
  });

  test('carries the description, the rules, both memory folders and the inbox route', () => {
    const { text } = botPrompt({ ...base, description: 'Designs\nour onboarding' });
    expect(text).toContain('Your description: Designs our onboarding');
    expect(text).toContain('`run_in_background: true`');
    expect(text).toContain('start it once more with a sharper brief');
    expect(text).toContain('"kind":"decision"');
    expect(text).toContain('an image or a video file');
    expect(text).toContain(`/v1/projects/${base.projectId}/bots/${base.botId}/inbox`);
    expect(text).toContain(base.memory);
    expect(text).toContain(base.memoryMine);
    expect(text).toContain("Never use one person's private connector accounts for channel work");
  });

  test('tells the Bot to chat in short, separate messages and hide the work', () => {
    const { text } = botPrompt(base);
    const talk = text.slice(text.indexOf('## How you talk'), text.indexOf('## How you work'));
    for (const rule of [
      '1-3 short sentences',
      'No headings, no preamble, no restating the request',
      'A blank line separates messages',
      "Reply in the person's language. Hinglish gets Hinglish.",
      'Small talk or a quick question: one or two short messages',
      'A quick task (a reminder, a lookup, one change): do it, then send ONE line with the outcome',
      'Never announce what you will do.',
      'Long work only (child sessions, several steps, over a minute): one short line first',
      'Then work silently.',
      'or at most 4 one-line bullets) and where it lives',
      'Never narrate them.',
      'No tables and no long lists in the chat.',
      'ask one clear question, never a list',
      'Never claim work you did not do.',
    ]) {
      expect(talk).toContain(rule);
    }
  });

  test('a 120-character name and a 500-character description still leave the cut note under the bound', () => {
    const huge = botPrompt({ ...base, name: 'n'.repeat(200), description: 'd'.repeat(600), instructions: 'x'.repeat(20_000) });
    expect(huge.text.length).toBeLessThanOrEqual(BOT_PROMPT_MAX);
    expect(huge.text).toContain('field `instructions`');
    expect(botPrompt({ ...base, name: 'n'.repeat(200), description: 'd'.repeat(600) }).text.length).toBeLessThanOrEqual(BOT_PROMPT_MAX);
    expect(botPrompt(base).text.length).toBeLessThan(3_500);
  });

  test('short instructions go in whole; long ones are cut under one runtime_context value with the full-text route', () => {
    const short = botPrompt({ ...base, instructions: 'Review every new screen.' });
    expect(short.instructionsCut).toBe(false);
    expect(short.text).toContain('Standing instructions from the people who set you up\nReview every new screen.');
    expect(short.text).not.toContain('you inferred the role');

    const long = botPrompt({ ...base, description: 'd'.repeat(500), instructions: 'x'.repeat(20_000) });
    expect(long.instructionsCut).toBe(true);
    expect(long.text.length).toBeLessThanOrEqual(BOT_PROMPT_MAX);
    expect(long.text).toContain('field `instructions`');
  });

  test('the version follows name, description and instructions, not the memory folders', () => {
    const v = botPromptVersion(base);
    expect(botPromptVersion({ ...base })).toBe(v);
    expect(botPromptVersion({ ...base, instructions: 'new' })).not.toBe(v);
    expect(botPromptVersion({ ...base, description: 'new' })).not.toBe(v);
    expect(botPromptVersion({ ...base, name: 'researcher' })).not.toBe(v);
    expect(v).toBe(botPromptVersion({ ...base, name: '  product designer ' }));
  });
});
