/**
 * repair — accept tool calls that are clear in meaning but slightly wrong in form.
 *
 * Smaller models often use another agent's tool or argument names, send numbers as
 * strings, or leave a trailing comma in the JSON. Refusing such a call costs a round
 * trip and often starts a loop. Only unambiguous repairs are made; anything else stays
 * as it is and fails with an explanation. Cut-off JSON is never completed: a file
 * written from half an argument would be worse than an error.
 */

type Obj = Record<string, unknown>;

/** Names other agents use for the same tool. */
const TOOL_ALIASES: Record<string, string> = {
  bash: 'shell',
  sh: 'shell',
  terminal: 'shell',
  exec: 'shell',
  exec_command: 'shell',
  execute_command: 'shell',
  run_command: 'shell',
  run_terminal_cmd: 'shell',
  read_file: 'read',
  view: 'read',
  cat: 'read',
  write_file: 'write',
  create_file: 'write',
  edit_file: 'edit',
  str_replace: 'edit',
  search_replace: 'edit',
  multi_edit: 'multiedit',
  apply_patch: 'patch',
  search: 'grep',
  grep_search: 'grep',
  find_files: 'glob',
  file_search: 'glob',
  web_fetch: 'webfetch',
  fetch: 'webfetch',
  web_search: 'websearch',
  todowrite: 'todo',
  todo_write: 'todo',
  update_plan: 'todo',
  task: 'subagent',
  agent: 'subagent',
};

/** Names other agents use for the same argument, by the name used here. */
const ARGUMENT_ALIASES: Record<string, string[]> = {
  path: ['file_path', 'filePath', 'filepath', 'file', 'filename', 'target_file'],
  old: ['old_string', 'oldString', 'old_str', 'oldText', 'old_text', 'search'],
  new: ['new_string', 'newString', 'new_str', 'newText', 'new_text', 'replace'],
  replace_all: ['replaceAll'],
  content: ['contents', 'text', 'file_text'],
  command: ['cmd', 'script'],
  workdir: ['cwd', 'working_directory', 'dir'],
  timeout: ['timeout_ms', 'timeoutMs'],
  background: ['run_in_background', 'is_background'],
  pattern: ['query', 'regex'],
  patch: ['patch_text', 'patchText', 'input', 'diff'],
  agent: ['subagent_type', 'agent_type'],
  todos: ['items', 'tasks'],
};

function isObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The registered tool a call means, or undefined. */
export function resolveToolName(name: string, known: (name: string) => boolean): string | undefined {
  if (known(name)) return name;
  const bare = name.trim().replace(/^(functions|tools|default_api)[.:/]/, '');
  const snake = bare
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
  const joined = snake.replace(/_/g, '');
  for (const candidate of [bare, bare.toLowerCase(), snake, joined, TOOL_ALIASES[snake], TOOL_ALIASES[joined]]) {
    if (candidate !== undefined && known(candidate)) return candidate;
  }
  return undefined;
}

/** Escape raw control characters inside strings and drop trailing commas. */
function tidyJson(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === '\\') {
        out += c + (text[++i] ?? '');
        continue;
      }
      if (c === '"') inString = false;
      if (c === '\n') out += '\\n';
      else if (c === '\r') out += '\\r';
      else if (c === '\t') out += '\\t';
      else out += c;
      continue;
    }
    if (c === '"') inString = true;
    if (c === ',' && /^\s*[}\]]/.test(text.slice(i + 1))) continue;
    out += c;
  }
  return out;
}

/** Parse streamed tool-call arguments into an object. Empty text is `{}`. */
export function parseArguments(json: string): Obj | undefined {
  const text = json.trim();
  if (text === '') return {};
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text)?.[1];
  for (const candidate of [text, fenced, tidyJson(fenced ?? text)]) {
    if (candidate === undefined) continue;
    try {
      let value: unknown = JSON.parse(candidate);
      // Some models encode the arguments twice.
      if (typeof value === 'string') value = JSON.parse(value);
      if (isObject(value)) return value;
      if (value === null) return {};
    } catch {
      // Try the next reading.
    }
  }
  return undefined;
}

function typesOf(schema: Obj): string[] {
  const type = schema.type;
  if (typeof type === 'string') return [type];
  return Array.isArray(type) ? type.filter((t): t is string => typeof t === 'string') : [];
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Convert one value to what its schema asks for, when there is only one way to read it. */
function repairValue(value: unknown, schema: unknown): unknown {
  if (!isObject(schema)) return value;
  const types = typesOf(schema);
  if (types.length !== 1) return value;
  switch (types[0]) {
    case 'number':
    case 'integer':
      return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
    case 'boolean':
      return value === 'true' ? true : value === 'false' ? false : value;
    case 'string':
      return typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
    case 'array': {
      let list = value;
      if (typeof list === 'string' && list.trimStart().startsWith('[')) list = parsed(list) ?? list;
      if (!Array.isArray(list)) {
        const item = isObject(schema.items) ? typesOf(schema.items)[0] : undefined;
        const fits = (item === 'object' && isObject(list)) || (item === 'string' && typeof list === 'string');
        if (!fits) return value;
        list = [list];
      }
      return (list as unknown[]).map((item) => repairValue(item, schema.items));
    }
    case 'object': {
      const object = typeof value === 'string' && value.trimStart().startsWith('{') ? parsed(value) : value;
      return isObject(object) ? repairObject(object, schema) : value;
    }
    default:
      return value;
  }
}

function repairObject(input: Obj, schema: Obj): Obj {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const out: Obj = { ...input };

  for (const name of Object.keys(properties)) {
    if (out[name] !== undefined) continue;
    const alias = (ARGUMENT_ALIASES[name] ?? []).find((a) => out[a] !== undefined && !(a in properties));
    if (alias === undefined) continue;
    out[name] = out[alias];
    delete out[alias];
  }
  for (const [name, value] of Object.entries(out)) {
    if (!(name in properties)) continue;
    if (value === null && !required.includes(name)) delete out[name];
    else out[name] = repairValue(value, properties[name]);
  }
  return out;
}

/** Repair a call's arguments against the tool's schema. */
export function repairInput(input: Obj, schema: Obj): Obj {
  const out = repairObject(input, schema);
  // A label for the user, not something worth failing the call over.
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.includes('description') && (typeof out.description !== 'string' || out.description.trim() === '')) {
    const source = out.command ?? out.prompt;
    if (typeof source === 'string' && source.trim() !== '') out.description = source.trim().split('\n')[0]!.slice(0, 80);
  }
  return out;
}

/** The arguments a tool takes, for an error message. */
export function describeArguments(schema: Obj): string {
  const properties = isObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(properties)
    .map(([name, p]) => `${name}${required.includes(name) ? '' : '?'}: ${isObject(p) ? typesOf(p).join('|') || 'any' : 'any'}`)
    .join(', ');
}
