/**
 * Slots whose sandbox is gone but was never recorded as stopped. The scheduler
 * keeps a started, unstopped slot open (its sweep cannot tell a long-running
 * sandbox from a lost one), so a controller that crashed between removing a
 * sandbox and recording the stop would block that capacity forever. The
 * runtime inventory decides: a sandbox this controller neither holds nor can
 * find in the runtime is gone.
 *
 * Read the scheduler's list before the inventory: a sandbox started after the
 * list was read is not in it, and one removed after it is released anyway.
 * One sandbox controller serves each runner API database, so every started
 * slot in it belongs to this controller's runtime.
 */
export async function strandedSandboxes(unstopped: () => Promise<string[]>, inventory: () => Promise<Set<string>>,
  owns: (id: string) => boolean): Promise<string[]> {
  const open = await unstopped();
  if (!open.length) return [];
  const present = await inventory();
  return open.filter((id) => !present.has(id) && !owns(id));
}
