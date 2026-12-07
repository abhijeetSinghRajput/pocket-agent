import { linkParts } from '@pocket-agent/core';
import { Fragment } from 'react';

/** Plain text with its web addresses as links (opened in a new tab). */
export function Linked({ text }: { text: string }) {
  return linkParts(text).map((p, i) =>
    p.href ? (
      <a
        key={i}
        href={p.href}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-primary underline underline-offset-2"
      >
        {p.text}
      </a>
    ) : (
      <Fragment key={i}>{p.text}</Fragment>
    ),
  );
}
