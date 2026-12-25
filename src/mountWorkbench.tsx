import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import type { TransportChannel } from './core/channelRouting';
import './styles.css';

export function mountWorkbench(channel: TransportChannel): void {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App channel={channel} />
    </StrictMode>
  );
}
