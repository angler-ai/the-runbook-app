import { TriangleAlert } from 'lucide-react';
import type { Step } from './model';
import { KIND_LABELS } from '../ui/graph/labels';
import { KIND_ICONS } from '../ui/graph/kindIcons';
export function Card({ node, issue }: { node: Step; issue: boolean }) {
  const Icon = KIND_ICONS[node.kind];
  return (
    <>
      <span className="kind">
        <Icon />
        {KIND_LABELS[node.kind]}
        {node.change && <span className={node.change}>{node.change}</span>}
        {issue && <TriangleAlert aria-label="Problem" className="issue" />}
      </span>
      <strong>{node.title || node.id}</strong>
      <span className="caption">
        {node.executor === 'any' ? 'Anyone' : node.executor}
        {node.condition ? ' · Conditional' : ''}
      </span>
    </>
  );
}
