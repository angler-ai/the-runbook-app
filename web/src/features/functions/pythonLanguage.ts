import * as monaco from 'monaco-editor/editor/editor.api.js';
import { language } from 'monaco-editor/languages/definitions/python/python.js';

let registered = false;

/**
 * Monaco's Python monarch language has no triple-quoted f-string state:
 * `f"""..."""` enters the single-line f-string body, whose end-of-line rule
 * pops back to the root, so the closing quotes flip the string state and
 * everything after a multi-line f-string is coloured as a string. Register
 * the upstream language with two added triple-quoted f-string states that
 * stay open across lines until the closing quotes.
 */
export function registerPythonLanguage() {
  if (registered) return;
  registered = true;
  monaco.languages.setMonarchTokensProvider('python', {
    ...language,
    tokenizer: {
      ...language.tokenizer,
      strings: [
        [/f'''/, 'string.escape', '@fTripleSingleStringBody'],
        [/f"""/, 'string.escape', '@fTripleDblStringBody'],
        ...(language.tokenizer.strings ?? []),
      ],
      fTripleSingleStringBody: [
        [/'''/, 'string.escape', '@pop'],
        [/[{][^}':!=]+/, 'identifier', '@fStringDetail'],
        [/[^\\'{}]+/, 'string'],
        [/\\./, 'string'],
        [/'/, 'string'],
        [/[{}]/, 'string'],
      ],
      fTripleDblStringBody: [
        [/"""/, 'string.escape', '@pop'],
        [/[{][^}':!=]+/, 'identifier', '@fStringDetail'],
        [/[^\\"{}]+/, 'string'],
        [/\\./, 'string'],
        [/"/, 'string'],
        [/[{}]/, 'string'],
      ],
    },
  });
}
