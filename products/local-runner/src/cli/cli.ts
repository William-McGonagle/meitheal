import { parseArgs, type ParseArgsConfig } from 'node:util';
import { PlatformError, toWireError, type WireError } from '@meitheal/contracts';

/**
 * Canonical CLI syntax (ADR-0003):  meitheal <group> [<subcommand>] [<positionals>] [--flags]
 * (`platform` remains a bin alias.) Global flags: --workspace <dir>, --json, --help.
 * Exit codes: 0 ok, 1 command failed, 2 usage error.
 * The command table is the single source of truth for both parsing and --help output.
 */

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  cwd(): string;
  env: Readonly<Record<string, string | undefined>>;
  /** Aborts long-running commands (`logs --follow`). Defaults to SIGINT/SIGTERM when omitted. */
  signal?: AbortSignal;
}

export interface CommandContext {
  io: CliIo;
  json: boolean;
  /** Explicit --workspace value; undefined means "discover from cwd" (Phase 02). Never guessed here. */
  workspace: string | undefined;
  positionals: string[];
  values: Record<string, string | boolean | undefined>;
}

export interface CommandResult {
  /** Machine-readable payload for --json. */
  data: unknown;
  /** Human-readable rendering. */
  text: string;
  /** Non-zero marks failure without throwing (e.g. doctor found errors). */
  exitCode?: number;
}

export interface CommandDefinition {
  /** e.g. ['doctor'] or ['database', 'create'] */
  path: readonly string[];
  summary: string;
  usage?: string;
  options?: NonNullable<ParseArgsConfig['options']>;
  run(context: CommandContext): Promise<CommandResult> | CommandResult;
}

const GLOBAL_OPTIONS = {
  workspace: { type: 'string' },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const satisfies NonNullable<ParseArgsConfig['options']>;

export class UsageError extends PlatformError {
  constructor(message: string) {
    super('INVALID_REQUEST', message);
    this.name = 'UsageError';
  }
}

function matchCommand(commands: readonly CommandDefinition[], words: string[]) {
  let best: CommandDefinition | undefined;
  for (const command of commands) {
    if (command.path.length > words.length) continue;
    if (command.path.every((segment, i) => segment === words[i])) {
      if (!best || command.path.length > best.path.length) best = command;
    }
  }
  return best;
}

export function helpText(binName: string, commands: readonly CommandDefinition[]): string {
  const width = Math.max(...commands.map((c) => c.path.join(' ').length));
  const lines = commands
    .slice()
    .sort((a, b) => a.path.join(' ').localeCompare(b.path.join(' ')))
    .map((c) => `  ${c.path.join(' ').padEnd(width)}  ${c.summary}`);
  return [
    `Usage: ${binName} <command> [options]`,
    '',
    'Commands:',
    ...lines,
    '',
    'Global options:',
    '  --workspace <dir>  Operate on an explicit workspace directory (never guessed between workspaces)',
    '  --json             Machine-readable output',
    '  -h, --help         Show help',
    '',
  ].join('\n');
}

export async function runCli(
  argv: readonly string[],
  commands: readonly CommandDefinition[],
  io: CliIo,
  binName = 'meitheal',
): Promise<number> {
  if (argv.length === 1 && argv[0] === '--version') argv = ['version'];
  const wantsJson = argv.includes('--json');
  const emitError = (error: unknown): number => {
    const wire: WireError = toWireError(error);
    if (wantsJson) io.stdout(`${JSON.stringify({ ok: false, error: wire })}\n`);
    else io.stderr(`error: ${wire.message}${wire.code === 'INTERNAL' ? '' : ` (${wire.code})`}\n`);
    return error instanceof UsageError ? EXIT_USAGE : EXIT_FAILED;
  };

  try {
    // First pass: global flags + positionals to find the command, tolerating command-specific flags.
    const first = parseArgs({
      args: [...argv],
      options: GLOBAL_OPTIONS,
      allowPositionals: true,
      strict: false,
    });
    const words = first.positionals;
    if (words.length === 0 || (words[0] === 'help' && words.length === 1)) {
      io.stdout(helpText(binName, commands));
      return words.length === 0 && !first.values.help ? EXIT_USAGE : EXIT_OK;
    }
    const command = matchCommand(commands, words);
    if (!command)
      throw new UsageError(`Unknown command: ${words.join(' ')}. Run "${binName} help".`);

    if (first.values.help) {
      io.stdout(
        `${binName} ${command.path.join(' ')} — ${command.summary}\n${command.usage ? `\nUsage: ${command.usage}\n` : ''}`,
      );
      return EXIT_OK;
    }

    let parsed;
    try {
      parsed = parseArgs({
        args: [...argv],
        options: { ...GLOBAL_OPTIONS, ...command.options },
        allowPositionals: true,
        strict: true,
      });
    } catch (error) {
      throw new UsageError(error instanceof Error ? error.message : 'Invalid arguments');
    }
    const positionals = parsed.positionals.slice(command.path.length);
    const workspace = parsed.values['workspace'];
    const result = await command.run({
      io,
      json: parsed.values['json'] === true,
      workspace: typeof workspace === 'string' ? workspace : undefined,
      positionals,
      values: parsed.values as Record<string, string | boolean | undefined>,
    });
    const exitCode = result.exitCode ?? EXIT_OK;
    if (parsed.values['json'] === true)
      io.stdout(`${JSON.stringify({ ok: exitCode === EXIT_OK, data: result.data })}\n`);
    else io.stdout(result.text.endsWith('\n') ? result.text : `${result.text}\n`);
    return exitCode;
  } catch (error) {
    return emitError(error);
  }
}
