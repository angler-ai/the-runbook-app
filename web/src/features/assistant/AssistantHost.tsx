import {
  createContext,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { ArrowUp, Sparkles } from 'lucide-react';
import { Button } from '../../ui/primitives/button';
import type { NamedSubject } from './types';

type Ask = (text: string) => boolean;
type Availability = 'hidden' | 'busy' | 'ready';
interface Host {
  skill?: NamedSubject;
  setSkill: (item?: NamedSubject) => void;
  ask: RefObject<Ask | null>;
  availability: Availability;
  setAvailability: (value: Availability) => void;
}
const Context = createContext<Host | null>(null);

// The panel lives in the top bar. Only the skills split view (which has no
// detail route) and the Home composer need to communicate with it.
export function AssistantHost({ children }: { children: ReactNode }) {
  const [skill, setSkill] = useState<NamedSubject>();
  const [availability, setAvailability] = useState<Availability>('hidden');
  const ask = useRef<Ask | null>(null);
  return (
    <Context.Provider value={{ skill, setSkill, ask, availability, setAvailability }}>
      {children}
    </Context.Provider>
  );
}
export function useAssistantSkill(project_id?: string, id?: string, name?: string) {
  const set = useContext(Context)?.setSkill;
  useLayoutEffect(() => {
    if (!set || !project_id || !id || !name) return;
    set({ kind: 'skill', project_id, id, name });
    return () => set();
  }, [set, project_id, id, name]);
}
export function useHomeQuestion(busy: boolean, ask: Ask) {
  const host = useContext(Context);
  const callback = host?.ask;
  const set = host?.setAvailability;
  useImperativeHandle(callback, () => ask, [ask]);
  useLayoutEffect(() => {
    if (!set) return;
    set(busy ? 'busy' : 'ready');
    return () => set('hidden');
  }, [set, busy]);
  return host?.skill;
}

export function HomeQuestion() {
  const host = useContext(Context);
  const [text, setText] = useState('');
  if (!host || host.availability === 'hidden') return null;
  return (
    <form
      className="flex min-w-0 items-center gap-3 rounded-xl border border-edge bg-surface py-2 pr-2 pl-4 shadow-card focus-within:ring-2 focus-within:ring-accent"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && host.ask.current?.(text.trim())) setText('');
      }}
    >
      <Sparkles aria-hidden className="size-4 shrink-0 text-accent" />
      <input
        className="min-w-0 flex-1 bg-transparent text-base placeholder:text-fg-muted focus:outline-none"
        aria-label="Ask the assistant"
        placeholder="Ask the assistant"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <Button
        size="icon"
        type="submit"
        disabled={!text.trim() || host.availability === 'busy'}
        aria-label="Send question"
      >
        <ArrowUp />
      </Button>
    </form>
  );
}
