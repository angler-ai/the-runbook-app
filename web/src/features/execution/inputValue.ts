// Execution inputs are plain JSON. Keep common credential fields out of
// both the run and its confirmation, including nested object properties.
const credential =
  /password|passwd|secret|token|api[_-]?key|private[_-]?key|authorization|credential/i;

export function inputValue(name: string, value: unknown): string {
  if (credential.test(name)) return '••••';
  return value !== null && typeof value === 'object'
    ? JSON.stringify(value, (key, entry) => (credential.test(key) ? '••••' : entry))
    : String(value);
}
