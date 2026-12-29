import { createRoot } from 'react-dom/client';
import { Workflow } from 'lucide-react';
import { connect } from './host';
import { isGraph } from './model';
import { Viewer } from './Viewer';
import '../styles/tokens.css';
import './style.css';

const root = createRoot(document.querySelector('main')!);
let revision = 0;
function show(status: string, graph?: unknown, open?: (href: string) => void) {
  root.render(
    isGraph(graph) ? (
      <Viewer key={++revision} graph={graph} open={open} />
    ) : (
      <div role="status">
        <Workflow />
        <div>
          <h1>Runbook graph</h1>
          {status}
        </div>
      </div>
    ),
  );
}
show('Waiting for the runbook…');
connect(show, () => root.unmount());
