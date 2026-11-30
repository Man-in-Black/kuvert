import { lazy, Suspense } from 'react';
import { CheckSquare } from 'lucide-react';
import type { WebModule } from '@/modules/types';
import { Spinner } from '@/components/ui';
import { MailTaskAction } from './MailTaskAction';
import { tasksSearch } from './search';

const TasksPage = lazy(() => import('./TasksPage'));

const mod: WebModule = {
  id: 'tasks',
  search: [tasksSearch],
  nav: [{ path: 'tasks', label: 'Aufgaben', icon: CheckSquare, order: 40 }],
  routes: [
    {
      path: 'tasks/*',
      element: (
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center">
              <Spinner />
            </div>
          }
        >
          <TasksPage />
        </Suspense>
      ),
    },
  ],
  messageActions: [MailTaskAction],
};

export default mod;
