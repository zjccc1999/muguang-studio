export const TASK_ROUTES = {
  legacy: '/tasks',
  videos: '/tasks/videos',
  images: '/tasks/images'
} as const;

export type TaskCenter = 'videos' | 'images';

export function taskCenterForPath(pathname: string): TaskCenter | null {
  if (pathname === TASK_ROUTES.images || pathname.startsWith(`${TASK_ROUTES.images}/`)) return 'images';
  if (pathname === TASK_ROUTES.videos || pathname.startsWith(`${TASK_ROUTES.videos}/`)) return 'videos';
  return null;
}
