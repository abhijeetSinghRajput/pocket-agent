import { describe, expect, it } from 'vitest';
import type { ChatItem } from '../src/chat.js';
import { draftFinal, nextDraft, type ReplyDraft } from '../src/reply-draft.js';

/** M10: how the app follows a reply being written until its final form arrives. */
const user = (key: string, text = 'Do it'): ChatItem => ({ kind: 'user', key, at: '2026-12-12T10:00:00Z', text });
const reply = (key: string, text: string): ChatItem => ({ kind: 'assistant', key, at: '2026-12-12T10:00:01Z', text });
let n = 0;
const make = () => ({ key: `draft-${++n}`, at: '2026-12-12T10:00:02Z', now: n });

describe('reply drafts in the chat', () => {
  it('grows one draft, then hands over to the final reply (same start, spacing aside)', () => {
    const history = [user('u1')];
    let d = nextDraft(null, 'Let me', history, make);
    const key = d!.key;
    d = nextDraft(d, 'Let me check the  tests', history, make);
    expect(d).toMatchObject({ key, text: 'Let me check the  tests' });
    expect(draftFinal(d, history)).toBeUndefined();
    const final = reply('m1', 'Let me check the tests first.');
    expect(draftFinal(d, [...history, final])).toBe(final);
  });

  it('never takes an earlier reply of the turn as its final form', () => {
    const history = [user('u1'), reply('m1', 'Now I run them.')];
    const d = nextDraft(null, 'Now I fix it', history, make);
    expect(d).not.toBeNull();
    expect(draftFinal(d, history)).toBeUndefined();
    expect(draftFinal(d, [...history, reply('m2', 'Now I fix it.')])?.key).toBe('m2');
  });

  it('starts a new draft for the next reply, and ignores a late update of a final one', () => {
    const history = [user('u1'), reply('m1', 'First part done.')];
    expect(nextDraft(null, 'First part', history, make)).toBeNull(); // late: already final
    const prev: ReplyDraft = nextDraft(null, 'Second', [user('u1')], make)!;
    const next = nextDraft(prev, 'Different words', [user('u1')], make);
    expect(next!.key).not.toBe(prev.key);
  });

  it('drops the draft when the PC says the reply was dropped', () => {
    const d = nextDraft(null, 'Half', [user('u1')], make);
    expect(nextDraft(d, '', [user('u1')], make)).toBeNull();
  });

  it('only looks at the current turn', () => {
    const history = [user('u1'), reply('m1', 'Same words'), user('u2')];
    const d = nextDraft(null, 'Same words', history, make);
    expect(d).not.toBeNull(); // the old turn's reply doesn't count
    expect(draftFinal(d, history)).toBeUndefined();
  });
});
