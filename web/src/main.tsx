import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { QueryClientProvider } from '@tanstack/react-query';
import { Tooltip } from 'radix-ui';
import { Toaster } from 'sonner';
import './styles.css';
import { qc } from './lib.tsx';
import { Dialogs } from './dialogs.tsx';
import { Root } from './app.tsx';

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={qc}><Tooltip.Provider delayDuration={350}><BrowserRouter><Root /><Dialogs /><Toaster position="bottom-right" closeButton toastOptions={{ style: { background: 'var(--surface)', color: 'var(--ink)', border: '1px solid var(--rule)', borderRadius: '10px', boxShadow: 'var(--shadow-md)', fontFamily: 'inherit' } }} /></BrowserRouter></Tooltip.Provider></QueryClientProvider>);
