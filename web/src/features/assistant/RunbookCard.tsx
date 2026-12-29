import { Viewer } from '../../mcp-graph/Viewer';
import { isGraph } from '../../mcp-graph/model';
import graphStyles from '../../mcp-graph/style.css?inline';
import type { Card } from './types';

type Book = Extract<Card, { kind: 'runbook' }>;
export default function RunbookCard({ card }: { card: Book }) {
  if (!isGraph(card.graph))
    return (
      <p className="text-sm text-fg-muted">
        Graph unavailable. Open the runbook to review its steps.
      </p>
    );
  return (
    <div className="assistant-graph min-w-0">
      <style
        href="assistant-graph"
        precedence="assistant"
      >{`@scope (.assistant-graph) { ${graphStyles} }`}</style>
      <Viewer graph={card.graph} />
    </div>
  );
}
