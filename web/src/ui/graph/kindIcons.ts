import {
  CircleStop,
  Clock,
  Folder,
  GitBranch,
  Repeat,
  RotateCw,
  ShieldCheck,
  Sliders,
  Split,
  Workflow,
  SquareCheck,
} from 'lucide-react';
import type { OutlineNodeKind } from '../types';
export const KIND_ICONS = {
  task: SquareCheck,
  group: Folder,
  parallel: Split,
  foreach: Repeat,
  loop: RotateCw,
  switch: GitBranch,
  wait: Clock,
  approval: ShieldCheck,
  set: Sliders,
  end: CircleStop,
  call: Workflow,
} satisfies Record<OutlineNodeKind, typeof SquareCheck>;
