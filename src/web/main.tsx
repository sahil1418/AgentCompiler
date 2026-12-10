import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';
import { Layout } from './App';
import { AgentDetail } from './pages/AgentDetail';
import { Agents } from './pages/Agents';
import { ApprovalDetail, Approvals } from './pages/Approvals';
import { Compile } from './pages/Compile';
import { Console } from './pages/Console';
import { RunDetail } from './pages/RunDetail';
import { StartHere } from './pages/StartHere';
import './styles.css';

const root = document.getElementById('root');
if (!root) throw new Error('#root element missing from index.html');

const queryClient = new QueryClient({
  defaultOptions: {
    // No background refetching on window focus: reads happen when a screen opens, on a user action,
    // or by an explicit poll while something is unfinished (SPEC §10.11: let Neon sleep).
    queries: { refetchOnWindowFocus: false, retry: false },
  },
});

const router = createBrowserRouter([
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, element: <Agents /> },
      { path: 'start', element: <StartHere /> },
      { path: 'agents/new', element: <Compile /> },
      { path: 'compile/:sessionId', element: <Compile /> },
      { path: 'agents/:agentId', element: <AgentDetail /> },
      { path: 'console', element: <Console /> },
      { path: 'console/:conversationId', element: <Console /> },
      { path: 'runs/:runId', element: <RunDetail /> },
      { path: 'approvals', element: <Approvals /> },
      { path: 'approvals/:approvalId', element: <ApprovalDetail /> },
    ],
  },
]);

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
