import { useLocalSearchParams } from 'expo-router';
import { ChatScreen } from '@/features/chat/chat-screen';

export default function ChatRoute() {
  // `focus`: a chat row to bring into view (coming back to a card after a sign-in that closed the app).
  const { id, focus } = useLocalSearchParams<{ id: string; focus?: string }>();
  return <ChatScreen id={id} focus={focus} />;
}

/** A screen that fails to draw shows a way out instead of closing the app. */
export { CrashScreen as ErrorBoundary } from '@/ui/crash';
