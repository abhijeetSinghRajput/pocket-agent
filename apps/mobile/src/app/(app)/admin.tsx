import { AdminScreen } from '@/features/admin/admin-screen';

export default function AdminRoute() {
  return <AdminScreen />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
