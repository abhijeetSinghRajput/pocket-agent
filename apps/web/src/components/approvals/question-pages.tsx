'use client';

import { ChevronLeft, ChevronRight, Send } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import type { AskedQuestion } from '@/lib/chat';
import { cn } from '@/lib/utils';

/**
 * Several questions from Claude at once: one per page, as in the app. A bar shows where you are
 * ("1 of 2", answered ones tinted); Previous / Next move between them; Submit on the last. Submit
 * with a question still open shows that question instead of refusing.
 */
export function useQuestionPages(questions: AskedQuestion[], answers: Record<string, string>) {
  const last = questions.length - 1;
  const [page, setPage] = useState(0);
  const go = (to: number) => setPage(Math.min(Math.max(0, to), Math.max(0, last)));
  /** The first unanswered question, or -1 when all are answered. */
  const open = () => questions.findIndex((q) => !answers[q.question]);
  return { paged: last > 0, page: Math.min(page, Math.max(0, last)), last, go, open };
}

/** The progress bar above the question: a segment per question, then "1 of 2". */
export function QuestionProgress({
  questions,
  answers,
  page,
  onGo,
}: {
  questions: AskedQuestion[];
  answers: Record<string, string>;
  page: number;
  onGo: (i: number) => void;
}) {
  return (
    <div
      className="flex items-center gap-1.5"
      aria-label={`Question ${page + 1} of ${questions.length}`}
      data-testid="question-progress"
    >
      {questions.map((q, i) => (
        <button
          key={q.question}
          type="button"
          aria-label={`Question ${i + 1}`}
          aria-current={i === page ? 'step' : undefined}
          onClick={() => onGo(i)}
          className="flex-1 py-1.5 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <span
            className={cn(
              'block h-1 rounded-full transition-colors',
              i === page ? 'bg-primary' : answers[q.question] ? 'bg-primary/45' : 'bg-muted-foreground/25',
            )}
          />
        </button>
      ))}
      <span className="ml-1.5 text-xs font-medium text-muted-foreground tabular-nums">
        {page + 1} of {questions.length}
      </span>
    </div>
  );
}

/** Skip (first page) or Previous, then Next or Submit. */
export function QuestionNav({
  page,
  last,
  busy,
  disabled,
  skip,
  onGo,
  onSubmit,
  className,
}: {
  page: number;
  last: number;
  busy: 'send' | 'skip' | null;
  disabled: boolean;
  /** The Skip button (first page only). */
  skip: ReactNode;
  onGo: (i: number) => void;
  onSubmit: () => void;
  className?: string;
}) {
  return (
    <div className="grid grid-cols-[auto_1fr] gap-2">
      {page === 0 ? (
        skip
      ) : (
        <Button
          variant="outline"
          className={cn('bg-transparent px-4', className)}
          disabled={!!busy}
          onClick={() => onGo(page - 1)}
          data-testid="question-previous"
        >
          <ChevronLeft aria-hidden /> Previous
        </Button>
      )}
      {page < last ? (
        <Button
          className={className}
          disabled={!!busy || disabled}
          onClick={() => onGo(page + 1)}
          data-testid="question-next"
        >
          Next <ChevronRight aria-hidden />
        </Button>
      ) : (
        <Button
          className={className}
          disabled={!!busy || disabled}
          onClick={onSubmit}
          data-testid="send-answer"
        >
          <Send aria-hidden /> {busy === 'send' ? 'Sending…' : 'Submit'}
        </Button>
      )}
    </div>
  );
}
