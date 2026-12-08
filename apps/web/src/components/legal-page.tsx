import { readFile } from 'node:fs/promises';
import path from 'node:path';
import Link from 'next/link';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export async function LegalPage({ document, title }: { document: 'privacy' | 'terms'; title: string }) {
  const markdown = await readFile(path.join(process.cwd(), 'content', `${document}.md`), 'utf8');

  return (
    <main className="mx-auto max-w-3xl px-5 py-12 sm:px-8 sm:py-20">
      <Link href="/" className="text-sm font-medium text-primary hover:underline">
        Pocket Agent
      </Link>
      <h1 className="mt-5 text-4xl font-semibold tracking-tight sm:text-5xl">{title}</h1>
      <article className="mt-4 text-base leading-relaxed text-muted-foreground [&_a]:font-medium [&_a]:text-primary [&_a]:underline [&_a]:underline-offset-4 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-sm [&_code]:text-foreground [&_h2]:mt-9 [&_h2]:mb-3 [&_h2]:text-2xl [&_h2]:font-semibold [&_h2]:tracking-tight [&_h2]:text-foreground [&_li]:mt-2 [&_p]:my-4 [&_strong]:text-foreground [&_ul]:my-4 [&_ul]:list-disc [&_ul]:ps-6">
        <Markdown remarkPlugins={[remarkGfm]}>{markdown}</Markdown>
      </article>
      <nav aria-label="Legal" className="mt-10 flex flex-wrap gap-5 border-t pt-5 text-sm font-medium">
        {document === 'terms' ? (
          <Link href="/privacy" className="text-primary hover:underline">
            Privacy Policy
          </Link>
        ) : (
          <Link href="/terms" className="text-primary hover:underline">
            Terms of Use
          </Link>
        )}
      </nav>
    </main>
  );
}
