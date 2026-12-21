'use client';

import CurvedPhoneCarousel, { type PhoneSlide } from '@/components/ui/3d-curved-carousel';
import {
  AgentsScreen,
  ChatsScreen,
  EmailScreen,
  McpScreen,
  QuestionScreen,
  RunScreen,
  UsageScreen,
  WorkflowsScreen,
} from './app-screens';

const SLIDES: PhoneSlide[] = [
  {
    Screen: ChatsScreen,
    kicker: 'Chats',
    title: 'Every chat, one list',
    caption: 'All your sessions from every PC, updating as the agents work.',
    alt: 'Chats list: seven agent chats, one of them working, then waiting for an answer',
  },
  {
    Screen: QuestionScreen,
    kicker: 'Questions',
    title: 'Answer when it asks',
    caption: 'Pick an option or type your own. It goes straight to your PC.',
    alt: 'A chat where the agent asks whether to publish an update; an answer is picked and sent',
  },
  {
    Screen: WorkflowsScreen,
    kicker: 'Workflows',
    title: 'Work that runs itself',
    caption: 'See what ran, what is running now and what comes next.',
    alt: 'Workflows list: Morning inbox starts at its time, runs and succeeds; two more are scheduled',
  },
  {
    Screen: RunScreen,
    kicker: 'Run log',
    title: 'See what it did',
    caption: 'Every action of a run, app by app.',
    alt: 'A workflow run: labels emails in Gmail, adds Calendar events and writes a Notion page',
  },
  {
    Screen: EmailScreen,
    kicker: 'Connectors',
    title: 'Your tools, in the chat',
    caption: 'The agent drafts the email. You read it and press Send.',
    alt: 'A chat where the agent drafts an email from the git history, and it is sent from the chat',
  },
  {
    Screen: AgentsScreen,
    kicker: 'Agents',
    title: 'Your PCs and agents',
    caption: 'See which computers are online and which agents are ready on each.',
    alt: 'Agents screen: three computers with their coding agents; one comes back online',
  },
  {
    Screen: UsageScreen,
    kicker: 'Usage',
    title: 'Limits at a glance',
    caption: 'Know how much of your session and week is used before you start.',
    alt: 'Profile screen: session and weekly usage for Claude, then for Codex',
  },
  {
    Screen: McpScreen,
    kicker: 'MCP',
    title: 'Tools for your agents',
    caption: 'Tap Gmail, sign in with Google, and your agents can use it.',
    alt: 'MCP screen: Gmail is tapped, Google’s sign-in opens in the browser, and Gmail is connected with its tools',
  },
];

/** The app, screen by screen: drawn in code, the middle phone acting out what it does. */
export function AppCarousel({ className }: { className?: string }) {
  return (
    <CurvedPhoneCarousel
      slides={SLIDES}
      label="The Pocket Agent Android app, screen by screen"
      {...(className ? { className } : {})}
    />
  );
}
