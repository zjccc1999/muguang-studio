import { lazy, Suspense, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { AppProvider, useApp } from './context';
import { AppShell, AdminShell } from './components/Shells';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Spinner } from './components/ui';
import { TASK_ROUTES } from './taskRoutes';

const LoginPage = lazy(() => import('./pages/LoginPage'));
const HomePage = lazy(() => import('./pages/HomePage'));
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'));
const ScriptWorkbenchPage = lazy(() => import('./pages/ScriptWorkbenchPage'));
const StudioPage = lazy(() => import('./pages/StudioPage'));
const VideoStudioHome = lazy(() => import('./pages/VideoStudioPage').then((m) => ({ default: m.VideoStudioHome })));
const VideoStudioEpisodesPage = lazy(() => import('./pages/VideoStudioPage').then((m) => ({ default: m.VideoStudioEpisodesPage })));
const ImageStudioPage = lazy(() => import('./pages/ImageStudioPage'));
const AssetsPage = lazy(() => import('./pages/AssetsPage'));
const TasksPage = lazy(() => import('./pages/TasksPage'));
const ImageTasksPage = lazy(() => import('./pages/ImageTasksPage'));
const CanvasPage = lazy(() => import('./pages/CanvasPage'));
const CanvasLibraryPage = lazy(() => import('./pages/CanvasLibraryPage'));
const AdminChannels = lazy(() => import('./pages/admin/AdminChannels'));
const AdminLlmChannels = lazy(() => import('./pages/admin/AdminLlmChannels'));
const AdminSkills = lazy(() => import('./pages/admin/AdminSkills'));
const AdminOverview = lazy(() => import('./pages/admin/AdminOverview').then((m) => ({ default: m.AdminOverview })));
const AdminPrompts = lazy(() => import('./pages/admin/AdminPrompts').then((m) => ({ default: m.AdminPrompts })));
const AdminUsers = lazy(() => import('./pages/admin/AdminUsers').then((m) => ({ default: m.AdminUsers })));
const AdminSettings = lazy(() => import('./pages/admin/AdminSettings').then((m) => ({ default: m.AdminSettings })));
const AdminLogs = lazy(() => import('./pages/admin/AdminLogs').then((m) => ({ default: m.AdminLogs })));
const AdminProjects = lazy(() => import('./pages/admin/AdminProjects').then((m) => ({ default: m.AdminProjects })));
const AdminImages = lazy(() => import('./pages/admin/AdminImages').then((m) => ({ default: m.AdminImages })));
const AdminAssets = lazy(() => import('./pages/admin/AdminMisc').then((m) => ({ default: m.AdminAssets })));
const AdminTasks = lazy(() => import('./pages/admin/AdminMisc').then((m) => ({ default: m.AdminTasks })));

function Splash() {
  return <div className="app-splash"><div className="splash-mark"><Spinner size={24}/></div><strong>幕光 AI</strong><span>正在进入片场…</span></div>;
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useApp();
  const location = useLocation();
  if (loading) return <Splash/>;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }}/>;
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: ReactNode }) {
  const { user, loading } = useApp();
  const location = useLocation();
  if (loading) return <Splash/>;
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }}/>;
  if (user.role !== 'admin') return <Navigate to="/" replace/>;
  return <>{children}</>;
}

function PublicOnly({ children }: { children: ReactNode }) {
  const { user, loading } = useApp();
  if (loading) return <Splash/>;
  if (user) return <Navigate to="/" replace/>;
  return <>{children}</>;
}

function ProjectRedirect() {
  const { id } = useParams();
  return <Navigate to={`/projects/${id}/script`} replace/>;
}

function ScriptProjectRoute() {
  const { id } = useParams();
  // Remount per project so drafts, uploads and polling state never leak across projects.
  return <ScriptWorkbenchPage key={id}/>;
}

function LegacyStudioRedirect() {
  const { id } = useParams();
  return <Navigate to={`/studio/${id}`} replace/>;
}

function CanvasEditorRoute() {
  const { id } = useParams();
  // Remount per canvas so a previous document never leaks into the next one.
  return <CanvasPage key={id}/>;
}

function AppRoutes() {
  const location = useLocation();
  return (
    <ErrorBoundary key={location.pathname}>
      <Suspense fallback={<Splash/>}>
        <Routes>
          <Route path="/login" element={<PublicOnly><LoginPage/></PublicOnly>}/>
          <Route element={<RequireAuth><AppShell/></RequireAuth>}>
            <Route path="/" element={<HomePage/>}/>
            <Route path="/projects" element={<ProjectsPage/>}/>
            <Route path="/projects/:id" element={<ProjectRedirect/>}/>
            <Route path="/projects/:id/script" element={<ScriptProjectRoute/>}/>
            <Route path="/projects/:id/studio" element={<LegacyStudioRedirect/>}/>
            <Route path="/studio" element={<VideoStudioHome/>}/>
            <Route path="/studio/:id" element={<VideoStudioEpisodesPage/>}/>
            <Route path="/studio/:id/episodes/:episodeId" element={<StudioPage/>}/>
            <Route path="/images" element={<ImageStudioPage/>}/>
            <Route path="/assets" element={<AssetsPage/>}/>
            <Route path={TASK_ROUTES.legacy} element={<Navigate to={TASK_ROUTES.videos} replace/>}/>
            <Route path={TASK_ROUTES.videos} element={<TasksPage/>}/>
            <Route path={TASK_ROUTES.images} element={<ImageTasksPage/>}/>
            <Route path="/canvas" element={<CanvasLibraryPage/>}/>
            <Route path="/canvas/:id" element={<CanvasEditorRoute/>}/>
          </Route>
          <Route element={<RequireAdmin><AdminShell/></RequireAdmin>}>
            <Route path="/admin" element={<AdminOverview/>}/>
            <Route path="/admin/channels" element={<AdminChannels/>}/>
            <Route path="/admin/llms" element={<AdminLlmChannels/>}/>
            <Route path="/admin/skills" element={<AdminSkills/>}/>
            <Route path="/admin/tasks" element={<AdminTasks/>}/>
            <Route path="/admin/images" element={<AdminImages/>}/>
            <Route path="/admin/projects" element={<AdminProjects/>}/>
            <Route path="/admin/assets" element={<AdminAssets/>}/>
            <Route path="/admin/prompts" element={<AdminPrompts/>}/>
            <Route path="/admin/users" element={<AdminUsers/>}/>
            <Route path="/admin/settings" element={<AdminSettings/>}/>
            <Route path="/admin/logs" element={<AdminLogs/>}/>
          </Route>
          <Route path="*" element={<Navigate to="/" replace/>}/>
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <ErrorBoundary>
        <AppProvider><AppRoutes/></AppProvider>
      </ErrorBoundary>
    </BrowserRouter>
  );
}
