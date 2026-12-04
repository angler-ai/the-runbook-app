import { parse, stringify } from 'yaml';

export type Language = 'python' | 'typescript';
export type Declaration = {
  type: string;
  required?: boolean;
  default?: unknown;
  options?: string[];
  title?: string;
  description?: string;
  properties?: Declarations;
  items?: Declaration;
};
export type Declarations = Record<string, Declaration>;
export type Contract = { inputs: Declarations; outputs: Declarations; connections: string[] };

export const emptyContract: Contract = { inputs: {}, outputs: {}, connections: [] };
export const languageName = (language: Language) =>
  language === 'python' ? 'Python' : 'TypeScript';
export const extension = (language: Language) => (language === 'python' ? 'py' : 'ts');
export const profiles = (language: Language) =>
  language === 'python' ? ['python@3.12', 'python@3.13'] : ['node@26', 'node@24'];

export function mapping(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export const declarationTypes = [
  'string',
  'text',
  'number',
  'integer',
  'boolean',
  'enum',
  'multi_enum',
  'list',
  'object',
  'date',
  'datetime',
  'duration',
  'url',
  'email',
  'user',
] as const;
const types: ReadonlySet<string> = new Set(declarationTypes);
const fields = new Set([
  'type',
  'required',
  'default',
  'min',
  'max',
  'title',
  'description',
  'indexed',
  'locked',
  'options',
  'items',
  'properties',
  'pattern',
]);

function validDeclaration(declaration: unknown, depth: number): boolean {
  if (
    depth > 32 ||
    !mapping(declaration) ||
    typeof declaration.type !== 'string' ||
    !types.has(declaration.type)
  )
    return false;
  if (Object.keys(declaration).some((key) => !fields.has(key) && !key.startsWith('x-')))
    return false;
  if (declaration.required !== undefined && typeof declaration.required !== 'boolean') return false;
  if (declaration.type === 'enum' || declaration.type === 'multi_enum') {
    const options = declaration.options;
    if (
      !Array.isArray(options) ||
      !options.length ||
      new Set(options).size !== options.length ||
      options.some((item) => typeof item !== 'string')
    )
      return false;
  } else if (declaration.options !== undefined) return false;
  if (
    declaration.type === 'list'
      ? !validDeclaration(declaration.items, depth + 1)
      : declaration.items !== undefined
  )
    return false;
  return (
    declaration.properties === undefined ||
    (declaration.type === 'object' &&
      mapping(declaration.properties) &&
      Object.values(declaration.properties).every((property) =>
        validDeclaration(property, depth + 1),
      ))
  );
}

export function parseContract(text: string): Contract | null {
  try {
    const value: unknown = parse(text, { maxAliasCount: 0 });
    if (
      !mapping(value) ||
      Object.keys(value).length !== 3 ||
      !mapping(value.inputs) ||
      !mapping(value.outputs) ||
      !Array.isArray(value.connections) ||
      !value.connections.every((name) => typeof name === 'string')
    )
      return null;
    if (
      new Set(value.connections).size !== value.connections.length ||
      value.connections.length > 8
    )
      return null;
    if (
      ![...Object.values(value.inputs), ...Object.values(value.outputs)].every((decl) =>
        validDeclaration(decl, 0),
      )
    )
      return null;
    return value as Contract;
  } catch {
    return null;
  }
}

function header(language: Language, contract: Contract) {
  const yaml = stringify(contract);
  return language === 'python'
    ? `"""runbook-function:v1\n${yaml}"""`
    : `/* runbook-function:v1\n${yaml}*/`;
}

export function readContract(source: string, language: Language) {
  const start =
    language === 'python'
      ? /^(?:(?:[ \t]*#[^\r\n]*)?\r?\n)*("""|''')runbook-function:v1\r?\n/.exec(source)
      : /^\/\* runbook-function:v1\r?\n/.exec(source);
  if (!start) return null;
  const close = language === 'python' ? start[1]! : '*/';
  const end = source.indexOf(close, start[0].length);
  if (end < 0) return null;
  const contract = parseContract(source.slice(start[0].length, end));
  return contract ? { contract, end: end + close.length } : null;
}

export function writeContract(source: string, language: Language, contract: Contract) {
  const parsed = readContract(source, language);
  if (!parsed) return source;
  const prefix =
    language === 'python' ? (/^(?:(?:[ \t]*#[^\r\n]*)?\r?\n)*/.exec(source)?.[0] ?? '') : '';
  return prefix + header(language, contract) + source.slice(parsed.end);
}

export const starterContract: Contract = {
  inputs: { name: { type: 'string', required: true } },
  outputs: { greeting: { type: 'string' } },
  connections: [],
};

export function template(language: Language, inline = false) {
  const code =
    language === 'python'
      ? 'import json\nimport sys\n\nrequest = json.load(sys.stdin)\nname = request["inputs"]["name"]\nprint(json.dumps({"outputs": {"greeting": f"Hello, {name}"}}))\n'
      : "import { readFileSync } from 'node:fs';\n\nconst request = JSON.parse(readFileSync(0, 'utf8'));\nconst name: string = request.inputs.name;\nconsole.log(JSON.stringify({ outputs: { greeting: 'Hello, ' + name } }));\n";
  return inline ? code : `${header(language, starterContract)}\n\n${code}`;
}
