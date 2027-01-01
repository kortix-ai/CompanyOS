import { type CtxOpts } from '../command-helpers.ts';
import { LABEL_MAX } from './provider-accounts.ts';
import { CLAUDE_CLI_PROVIDER, type ClaudeFlags } from './provider-credentials.ts';
import { type CustomFlags } from './provider-custom.ts';
import { rejectUnknownArgs, splitHelp } from '../command-argv.ts';
import { fail, takeFlagBool, takeFlagValue, takeFlagValues } from '../command-helpers.ts';
import { C, help, status } from '../style.ts';
import { claudeLogin, providersLogin } from './provider-credentials.ts';
import { providersCustom } from './provider-custom.ts';
import { providersControl, providersRetry, providersUsage, providersCatalog, providersLs, providersSet, providersRm, parseUsageLimit } from './provider-accounts.ts';
export { PROVIDER_CATALOG_ID, PROVIDER_ENV_VARS, isProviderConnected } from './provider-catalog.ts';
export { parseUsageLimit, coolingSecrets, planAccountText, planUsageLines, type PlanUsage, type PlanAccount } from './provider-accounts.ts';
export { parseCustomModel } from './provider-custom.ts';

const HELP = help`Usage: kortix providers <subcommand> [options]

Configure LLM providers for the linked Kortix workspace. Three paths:

  • OAuth (zero config) — uses the upstream provider's device-code flow
    (ChatGPT Pro/Plus, an OpenCode Console account for OpenCode Zen or Go).
    Tokens land encrypted on the workspace; Kortix refreshes them.

  • API key — stored encrypted as a provider key of the workspace, listed
    in the web under Models → Providers. Shared with everyone in this
    workspace by default; --private keeps it to you. The Kortix LLM
    gateway uses it; the key never enters a sandbox.

  • Custom endpoint — any OpenAI-compatible API (vLLM, LiteLLM, Ollama
    behind a public host). The gateway serves its models as <id>/<model>.

Subcommands:
  ls [--json]                       List configured providers: OAuth, the
                                    provider keys under Models → Providers
                                    (label, who can use each) and API-key
                                    workspace secrets that map to known
                                    providers.
  ls --catalog [--search <query>]    Browse the bundled provider catalog,
                                    filtered by id or name. --json supported.
                                    env lists workspace secrets to configure
                                    with \`kortix secrets set NAME=value\`.
  login <provider>                  Run the OAuth device-code flow.
                                    Providers: openai, opencode (Zen),
                                    opencode-go. Zen and Go each need
                                    their own login.
  set <provider> [<key>] [--label <label>] [--private]
                                    Save an API key as a provider key under
                                    Models → Providers. It is shared with
                                    everyone in this workspace; --private
                                    keeps it to you. --label names it
                                    (default "<Provider> key"). Your key
                                    with the same label gets the new value
                                    and keeps its access. Kortix checks
                                    the key with one small request to the
                                    provider and says if it was refused;
                                    a refused key stays saved.
                                    Provider → env-var mapping below.
                                    With no <key>, reads from stdin.
                                    bedrock also needs --region <region>;
                                    it stays a workspace secret.
  rm <provider> [--label <label>]   Remove the OAuth credential, the
                                    matching API-key secret(s) and the
                                    provider keys you added. --label
                                    removes only the key with that label.
  usage [<provider>] [--json]       Show the plan usage of each ChatGPT and
                                    Claude login: the 5-hour and weekly
                                    windows, the share used and when each
                                    resets. Kortix asks the provider at most
                                    once a minute per login; this spends no
                                    plan quota. openai, chatgpt and codex
                                    name ChatGPT; claude names Claude.
                                    Includes the logins stored on the
                                    workspace (--workspace, default: linked).
  pause <label>                     Pause one provider key or ChatGPT/Claude
                                    account: the gateway skips it until it is
                                    resumed. <label> is its name under Models
                                    → Providers (any case), or its id.
  resume <label>                    Resume a paused key or account.
  limit <label> <percent|off>       Stop using a ChatGPT or Claude account
                                    while its 5-hour or weekly window is at or
                                    above <percent> (1–99); it serves again
                                    when that window resets. off removes the
                                    limit.
  retry [<provider>]                End the rate-limit rest of the account's
                                    stored provider accounts now (e.g. after
                                    resetting ChatGPT usage). openai, chatgpt
                                    and codex name ChatGPT connections. With no
                                    provider, every account still cooling down.
                                    Otherwise the gateway re-tries one every
                                    15 min on its own. Includes the logins
                                    stored on the workspace (--workspace,
                                    default: linked).
  custom ls [--json]                List custom OpenAI-compatible endpoints.
  custom set <id> --base-url <url> --model <model>[=<name>] [--model …]
             [--import-models] [--name <name>] [--key-stdin]
                                    Create or replace an endpoint. --model
                                    repeats; it replaces the model list
                                    (at most 500). --import-models adds
                                    every model the endpoint's GET /models
                                    lists, read by Kortix with the saved
                                    key; run it again to refresh. --name
                                    defaults to <id>. --key-stdin saves
                                    the API key read from stdin as
                                    CUSTOM_<ID>_API_KEY.
  custom rm <id>                    Remove the endpoint and its
                                    CUSTOM_<ID>_API_KEY secret.

Known API-key providers (provider → workspace secret(s)):
  anthropic       → ANTHROPIC_API_KEY
  openai          → OPENAI_API_KEY
  openrouter      → OPENROUTER_API_KEY
  google          → GOOGLE_GENERATIVE_AI_API_KEY
  groq            → GROQ_API_KEY
  xai             → XAI_API_KEY
  deepseek        → DEEPSEEK_API_KEY
  mistral         → MISTRAL_API_KEY
  opencode        → OPENCODE_API_KEY (OpenCode Zen)
  opencode-go     → OPENCODE_GO_API_KEY (OpenCode Go)
  bedrock         → AWS_BEARER_TOKEN_BEDROCK + AWS_REGION (--region)
  platinum        → PLATINUM_API_KEY (Platinum Inference; models listed live)

Global options:
  --workspace <id>   Operate on this workspace id (default: linked).
  --host <name>      Operate against a non-default Kortix host.
  --region <region>  (set bedrock) AWS region, e.g. us-east-1.
  --label <label>    (set, rm) The provider key's name, as Models →
                     Providers shows it.
  --private          (set) Only you can use the new key.
  -h, --help         Show this help.

Examples:
  kortix providers set anthropic "$KEY"
  kortix providers set openrouter "$KEY" --private --label "My OpenRouter key"
  kortix providers rm openrouter --label "My OpenRouter key"
  printf %s "$KEY" | kortix providers custom set my-vllm \\
    --base-url https://llm.example.com/v1 --model "qwen-3=Qwen 3" --key-stdin
`;

const LOGIN_HELP = help`Usage: kortix providers login <provider> [options]

Start the OAuth device-code flow for openai, opencode, or opencode-go.
\`claude\` adds your own Claude Pro or Max subscription as a Claude account of the
workspace: Claude models (claude-agent/opus, fable, sonnet, haiku) run through
Claude Code on it. You approve on claude.com and paste the code it shows. The
account is shared with everyone in this workspace when you may share workspace
keys (project.secret.write); otherwise only you can use it. --private keeps it
to you. Change who can use it in the web under Models → Providers → Anthropic.

Options:
  --workspace <id>    Operate on this workspace id (default: linked).
  --host <name>       Operate against a non-default Kortix host.
  --token-stdin       (claude) Read a token made with \`claude setup-token\` from stdin.
  --share <who>       (claude) private (default) or workspace: every session of
                      the workspace uses the plan, triggered ones included.
  --start             (claude) Print the sign-in link and exit. For a shell with
                      no terminal, such as a coding agent's. --json.
  --flow <id> --code <code>
                      (claude) Finish the sign-in --start began.
  --private           (claude) Only you can use the new Claude account.
  -h, --help          Show this help without starting OAuth.

Example:
  kortix providers login claude
  claude setup-token   # on your computer, then:
  printf %s "$TOKEN" | kortix providers login claude --token-stdin
`;

export async function runProviders(argv: string[]): Promise<number> {
  const sub = argv[0];
  const rest = argv.slice(1);
  // login/oauth own dedicated help text; every other subcommand shares HELP.
  const usage = sub === 'login' || sub === 'oauth' ? LOGIN_HELP : HELP;
  const helpCode = splitHelp(argv, usage);
  if (helpCode !== null) return helpCode;
  let projectFlag: string | undefined;
  let hostFlag: string | undefined;
  let regionFlag: string | undefined;
  let accountFlag: string | undefined;
  let json = false;
  let catalog = false;
  let search: string | undefined;
  let custom: CustomFlags = { models: [], keyStdin: false, importModels: false };
  let tokenStdin = false;
  let claude: ClaudeFlags = { start: false, private: false };
  let label: string | undefined;
  let privateKey = false;
  const removes = sub === 'rm' || sub === 'remove' || sub === 'unset';
  try {
    projectFlag = takeFlagValue(rest, ['--project', '--workspace']);
    hostFlag = takeFlagValue(rest, ['--host']);
    regionFlag = takeFlagValue(rest, ['--region']);
    accountFlag = takeFlagValue(rest, ['--account']);
    json = takeFlagBool(rest, ['--json']);
    if (sub === 'login' || sub === 'oauth') tokenStdin = takeFlagBool(rest, ['--token-stdin']);
    if (sub === 'set' || removes) label = takeFlagValue(rest, ['--label']);
    if (sub === 'set' || sub === 'login' || sub === 'oauth') privateKey = takeFlagBool(rest, ['--private']);
    if (sub === 'login' || sub === 'oauth') {
      claude = {
        start: takeFlagBool(rest, ['--start']),
        flow: takeFlagValue(rest, ['--flow']),
        code: takeFlagValue(rest, ['--code']),
        share: takeFlagValue(rest, ['--share']),
        private: privateKey,
      };
    }
    if (sub === 'ls' || sub === 'list') {
      catalog = takeFlagBool(rest, ['--catalog']);
      search = takeFlagValue(rest, ['--search']);
    }
    if (sub === 'custom') {
      custom = {
        name: takeFlagValue(rest, ['--name']),
        baseUrl: takeFlagValue(rest, ['--base-url']),
        models: takeFlagValues(rest, ['--model']),
        keyStdin: takeFlagBool(rest, ['--key-stdin']),
        importModels: takeFlagBool(rest, ['--import-models']),
      };
    }
  } catch (err) {
    return fail((err as Error).message);
  }
  // Every known flag is now consumed (splitHelp removed -h/--help above).
  // `ls` takes no positional, so anything left is unknown; the other
  // subcommands take positionals, so only a flag-shaped leftover is. The
  // shared grammar prints `unknown option "<first>"` + the usage, exit 2
  // (command-argv.ts) — the flag a customer guesses (`--available`) can no
  // longer masquerade as a no-op success.
  const leftovers =
    sub === 'ls' || sub === 'list' ? rest : rest.filter((arg) => arg.startsWith('-'));
  const unknown = rejectUnknownArgs(leftovers, usage);
  if (unknown !== null) return unknown;
  if (search !== undefined && !catalog) return fail('--search requires --catalog');
  if (label !== undefined) {
    label = label.trim();
    if (!label) return fail('--label is empty');
    if (label.length > LABEL_MAX) return fail(`--label is longer than ${LABEL_MAX} characters`);
  }
  const ctxOpts: CtxOpts = { projectArg: projectFlag, hostArg: hostFlag };

  switch (sub) {
    case 'ls':
    case 'list':
      return catalog ? providersCatalog(search, json) : providersLs(ctxOpts, json);
    case 'login':
    case 'oauth':
      if (rest[0] === CLAUDE_CLI_PROVIDER) return claudeLogin(ctxOpts, tokenStdin, claude, json);
      if (tokenStdin || claude.start || claude.flow || claude.code || claude.share) {
        return fail('--token-stdin, --start, --flow, --code and --share work with `kortix providers login claude` only');
      }
      if (privateKey) return fail('--private works with `kortix providers login claude` only');
      return providersLogin(rest[0], ctxOpts);
    case 'set':
      return providersSet(rest[0], rest[1], { region: regionFlag, label, private: privateKey }, ctxOpts);
    case 'rm':
    case 'remove':
    case 'unset':
      return providersRm(rest[0], label, ctxOpts);
    case 'pause':
    case 'resume':
      return providersControl(rest[0], { paused: sub === 'pause' }, ctxOpts, json);
    case 'limit': {
      const limit = parseUsageLimit(rest[1]);
      if (limit === undefined) return fail('limit takes a whole percent from 1 to 99, or off: kortix providers limit <label> 80');
      return providersControl(rest[0], { usage_limit_percent: limit }, ctxOpts, json);
    }
    case 'retry':
      return providersRetry(rest[0], accountFlag, ctxOpts, json);
    case 'usage':
      return providersUsage(rest[0], accountFlag, ctxOpts, json);
    case 'custom':
      return providersCustom(rest[0], rest[1], custom, ctxOpts, json, HELP);
    default:
      process.stderr.write(`${status.err(`unknown subcommand "${sub}"`)}\n\n${HELP}`);
      return 2;
  }
}

/** A stored account as `GET /accounts/:id/secret-resources` lists it (no value). */
/** `80` → 80, `off` → null; anything else (0, 100, 50.5, a word) → undefined. */
