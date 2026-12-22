// language: TSX, file: frontend/src/pages/admin/AdminMisc.tsx
// Admin · thin re-exports of two embedded creator views. Each admin page lives in
// its own module next to this file, so the router can lazily load exactly the page
// it needs instead of pulling the whole admin surface on first visit.
import { AssetsContent } from '../AssetsPage';
import { TasksContent } from '../TasksPage';
import '../../styles/admin.css';

export function AdminAssets() { return <div className="admin-page"><AssetsContent embedded/></div>; }
export function AdminTasks() { return <div className="admin-page"><TasksContent admin/></div>; }
