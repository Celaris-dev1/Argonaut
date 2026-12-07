// Slash command registry (contract §6): commands register themselves here and
// the completion popup, palette and /help read the list back.

import { ArgoError } from '../../core/errors.ts';

export interface SlashCtx {
  app: unknown;
  client: unknown;
  print(text: string): void;
  /** Optional working directory; defaults to `process.cwd()`. */
  cwd?: string;
}

export interface SlashCommand {
  name: string;
  description: string;
  args?: string;
  run(args: string, ctx: SlashCtx): Promise<void> | void;
}

export class SlashRegistry {
  private readonly commands = new Map<string, SlashCommand>();

  /** Add a command. A second command with the same name is an error. */
  register(c: SlashCommand): void {
    const name = normalize(c.name);
    if (this.commands.has(name)) {
      throw new ArgoError('command.duplicate', `slash command already registered: /${name}`);
    }
    this.commands.set(name, c);
  }

  /** Look up by name, with or without the leading slash. */
  get(name: string): SlashCommand | undefined {
    return this.commands.get(normalize(name));
  }

  /** Every command, in registration order. */
  list(): SlashCommand[] {
    return [...this.commands.values()];
  }
}

function normalize(name: string): string {
  return name.startsWith('/') ? name.slice(1) : name;
}
