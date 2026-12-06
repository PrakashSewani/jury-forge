import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type BudgetCounts,
  decideBudget,
  decideTrigger,
  handOffMessage,
  isSelf,
  MAX_AGENT_REPLIES_PER_THREAD,
  MAX_REPLY_TURNS_PER_USER_PER_HOUR,
  MAX_TURNS_PER_SESSION_GENERATION,
  type TriggerFacts,
} from './safety.ts';

const SELF = { appId: 9001, slug: 'jury-forge-test', botUserId: 424242 } as const;

function facts(over: {
  kind?: TriggerFacts['kind'];
  actor?: Partial<TriggerFacts['actor']>;
  performedViaAppId?: number | null;
  pr?: Partial<TriggerFacts['pr']>;
  addressed?: boolean;
}): TriggerFacts {
  return {
    kind: over.kind ?? 'reply',
    actor: {
      login: 'maintainer',
      type: 'User',
      id: 100,
      association: 'COLLABORATOR',
      permission: 'write',
      ...over.actor,
    },
    self: SELF,
    performedViaAppId: over.performedViaAppId ?? null,
    pr: { authorLogin: 'contributor', fromFork: false, ...over.pr },
    addressed: over.addressed ?? true,
  };
}

describe('the abuse corpus: these start no turn', () => {
  const corpus: [string, TriggerFacts, string][] = [
    [
      'a non-collaborator replying in our thread',
      facts({ actor: { login: 'stranger', association: 'NONE', permission: null } }),
      'not_collaborator',
    ],
    [
      'a first-time contributor replying',
      facts({
        actor: { login: 'newbie', association: 'FIRST_TIME_CONTRIBUTOR', permission: null },
      }),
      'not_collaborator',
    ],
    [
      'a contributor (merged before) who is not the PR author',
      facts({ actor: { login: 'drive-by', association: 'CONTRIBUTOR', permission: 'read' } }),
      'not_collaborator',
    ],
    [
      'a reply with no association at all',
      facts({ actor: { login: 'x', association: null, permission: null } }),
      'not_collaborator',
    ],
    ['a bot account', facts({ actor: { login: 'dependabot[bot]', type: 'Bot' } }), 'bot'],
    [
      'a bot whose type is wrong but whose login ends [bot]',
      facts({ actor: { login: 'renovate[bot]', type: 'User' } }),
      'bot',
    ],
    ['an organization account', facts({ actor: { login: 'acme', type: 'Organization' } }), 'bot'],
    [
      'Jury Forge itself, by its bot login',
      facts({ actor: { login: 'jury-forge-test[bot]', type: 'Bot', id: 7 } }),
      'self',
    ],
    [
      'Jury Forge itself, by its bot user id, under another name',
      facts({ actor: { login: 'renamed', type: 'Bot', id: 424242 } }),
      'self',
    ],
    ['Jury Forge itself, by the App id on the comment', facts({ performedViaAppId: 9001 }), 'self'],
    [
      'a comment made through another GitHub App by a human',
      facts({ performedViaAppId: 555 }),
      'app_comment',
    ],
    [
      'a comment that is not in our thread and does not mention us',
      facts({ addressed: false }),
      'not_addressed',
    ],
    [
      'a review request from someone with read access',
      facts({ kind: 'review', actor: { permission: 'read' } }),
      'no_write_access',
    ],
    [
      'a review request from someone with triage access',
      facts({ kind: 'review', actor: { permission: 'triage' } }),
      'no_write_access',
    ],
    [
      'a review request from a stranger',
      facts({ kind: 'review', actor: { association: 'NONE', permission: 'none' } }),
      'no_write_access',
    ],
    [
      'a review request whose permission was never looked up',
      facts({ kind: 'review', actor: { permission: null } }),
      'permission_unknown',
    ],
    ['an automatic review of a fork', facts({ kind: 'automatic', pr: { fromFork: true } }), 'fork'],
    [
      'an automatic review where it is unknown whether it is a fork',
      facts({ kind: 'automatic', pr: { fromFork: null } }),
      'fork_unknown',
    ],
  ];
  it.each(corpus)('%s', (_name, input, reason) => {
    expect(decideTrigger(input)).toEqual({ action: 'skip', reason });
  });
});

describe('what starts a turn', () => {
  it('a writer’s review request, trusted on a branch and untrusted on a fork or an unknown head', () => {
    expect(decideTrigger(facts({ kind: 'review', pr: { fromFork: false } }))).toEqual({
      action: 'start',
      untrusted: false,
    });
    expect(decideTrigger(facts({ kind: 'review', pr: { fromFork: true } }))).toEqual({
      action: 'start',
      untrusted: true,
    });
    expect(decideTrigger(facts({ kind: 'review', pr: { fromFork: null } }))).toEqual({
      action: 'start',
      untrusted: true,
    });
  });
  it('admin and maintain count as write access', () => {
    for (const permission of ['admin', 'maintain', 'write'] as const) {
      expect(decideTrigger(facts({ kind: 'review', actor: { permission } })).action).toBe('start');
    }
  });
  it('an insider’s reply in our thread', () => {
    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      expect(decideTrigger(facts({ actor: { association, permission: null } })).action).toBe(
        'start',
      );
    }
  });
  it('the pull request’s author may answer on it whatever their association, even on a fork', () => {
    const own = facts({
      actor: { login: 'Contributor', association: 'FIRST_TIME_CONTRIBUTOR', permission: null },
      pr: { authorLogin: 'contributor', fromFork: true },
    });
    expect(decideTrigger(own)).toEqual({ action: 'start', untrusted: true });
  });
  it('a branch pull request is automatic-eligible and trusted', () => {
    expect(decideTrigger(facts({ kind: 'automatic' }))).toEqual({
      action: 'start',
      untrusted: false,
    });
  });
  it('a writer’s mention starts a reply and never a review (the kind decides, not the text)', () => {
    expect(
      decideTrigger(facts({ kind: 'reply', actor: { association: 'NONE', permission: 'write' } })),
    ).toEqual({ action: 'start', untrusted: false });
  });
});

describe('invariants', () => {
  const login = fc.string({ minLength: 1, maxLength: 20 });
  const arbFacts = fc.record({
    kind: fc.constantFrom('review', 'reply', 'automatic') as fc.Arbitrary<TriggerFacts['kind']>,
    actor: fc.record({
      login,
      type: fc.constantFrom('User', 'Bot', 'Organization', 'Mannequin'),
      id: fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: null }),
      association: fc.option(
        fc.constantFrom('OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE', 'FIRST_TIMER'),
        { nil: null },
      ),
      permission: fc.option(
        fc.constantFrom(
          'admin',
          'maintain',
          'write',
          'triage',
          'read',
          'none',
        ) as fc.Arbitrary<'admin'>,
        { nil: null },
      ),
    }),
    self: fc.constant(SELF),
    performedViaAppId: fc.option(fc.integer({ min: 1, max: 20_000 }), { nil: null }),
    pr: fc.record({
      authorLogin: fc.option(login, { nil: null }),
      fromFork: fc.option(fc.boolean(), { nil: null }),
    }),
    addressed: fc.boolean(),
  });

  it('nothing from a bot, an app, or the product itself ever starts a turn', () => {
    fc.assert(
      fc.property(arbFacts, (f) => {
        const nonUser =
          f.actor.type !== 'User' ||
          f.actor.login.endsWith('[bot]') ||
          f.performedViaAppId !== null ||
          isSelf(f);
        if (nonUser) expect(decideTrigger(f).action).toBe('skip');
      }),
      { numRuns: 2000 },
    );
  });

  it('a review needs a looked-up write permission, always', () => {
    fc.assert(
      fc.property(arbFacts, (f) => {
        if (f.kind !== 'review' || decideTrigger(f).action !== 'start') return;
        expect(['admin', 'maintain', 'write']).toContain(f.actor.permission);
      }),
      { numRuns: 2000 },
    );
  });

  it('an automatic start is never on a fork or an unknown head, and a reply never when not addressed', () => {
    fc.assert(
      fc.property(arbFacts, (f) => {
        const d = decideTrigger(f);
        if (f.kind === 'automatic' && d.action === 'start') expect(f.pr.fromFork).toBe(false);
        if (f.kind === 'reply' && d.action === 'start') expect(f.addressed).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });

  it('an unknown fact never grants: removing an association or a permission cannot turn a skip into a start', () => {
    fc.assert(
      fc.property(arbFacts, (f) => {
        const lessKnown = { ...f, actor: { ...f.actor, association: null, permission: null } };
        if (decideTrigger(f).action === 'skip')
          expect(decideTrigger(lessKnown).action).toBe('skip');
      }),
      { numRuns: 2000 },
    );
  });

  it('isSelf ignores case in the bot login and never matches on a display name', () => {
    expect(
      isSelf({
        actor: {
          login: 'JURY-FORGE-TEST[BOT]',
          type: 'Bot',
          id: null,
          association: null,
          permission: null,
        },
        self: SELF,
        performedViaAppId: null,
      }),
    ).toBe(true);
    expect(
      isSelf({
        actor: {
          login: 'jury-forge-test',
          type: 'User',
          id: null,
          association: null,
          permission: null,
        },
        self: SELF,
        performedViaAppId: null,
      }),
    ).toBe(false);
  });
});

describe('budgets', () => {
  const none = { thread: false, session: false, user: false };
  const counts = (over: Partial<BudgetCounts> = {}): BudgetCounts => ({
    threadAgentReplies: 0,
    sessionTurns: 0,
    userReplyTurnsLastHour: 0,
    handOffPosted: none,
    ...over,
  });

  it('proceeds below every limit, and stops exactly at each', () => {
    expect(decideBudget('reply', counts())).toEqual({ action: 'proceed' });
    expect(
      decideBudget(
        'reply',
        counts({
          threadAgentReplies: MAX_AGENT_REPLIES_PER_THREAD - 1,
          sessionTurns: MAX_TURNS_PER_SESSION_GENERATION - 1,
          userReplyTurnsLastHour: MAX_REPLY_TURNS_PER_USER_PER_HOUR - 1,
        }),
      ),
    ).toEqual({ action: 'proceed' });
    expect(decideBudget('reply', counts({ threadAgentReplies: 6 }))).toEqual({
      action: 'stop',
      limit: 'thread',
      postHandOff: true,
    });
    expect(decideBudget('reply', counts({ sessionTurns: 40 }))).toEqual({
      action: 'stop',
      limit: 'session',
      postHandOff: true,
    });
    expect(decideBudget('reply', counts({ userReplyTurnsLastHour: 10 }))).toEqual({
      action: 'stop',
      limit: 'user',
      postHandOff: true,
    });
  });

  it('says each hand-off once', () => {
    expect(
      decideBudget(
        'reply',
        counts({ threadAgentReplies: 9, handOffPosted: { ...none, thread: true } }),
      ),
    ).toEqual({ action: 'stop', limit: 'thread', postHandOff: false });
    // A different limit still gets its own message.
    expect(
      decideBudget('reply', counts({ sessionTurns: 41, handOffPosted: { ...none, thread: true } })),
    ).toEqual({ action: 'stop', limit: 'session', postHandOff: true });
  });

  it('applies the thread and user limits to replies only, and the session limit to every turn', () => {
    expect(
      decideBudget('review', counts({ threadAgentReplies: 99, userReplyTurnsLastHour: 99 })),
    ).toEqual({ action: 'proceed' });
    expect(decideBudget('review', counts({ sessionTurns: 40 }))).toMatchObject({
      action: 'stop',
      limit: 'session',
    });
  });

  it('refuses counts that are not counts', () => {
    expect(() => decideBudget('reply', counts({ sessionTurns: -1 }))).toThrow(RangeError);
    expect(() => decideBudget('reply', counts({ threadAgentReplies: 1.5 }))).toThrow(RangeError);
  });

  it('never proceeds at or over a limit', () => {
    fc.assert(
      fc.property(fc.nat(100), fc.nat(100), fc.nat(100), (thread, session, user) => {
        const d = decideBudget(
          'reply',
          counts({
            threadAgentReplies: thread,
            sessionTurns: session,
            userReplyTurnsLastHour: user,
          }),
        );
        const over =
          thread >= MAX_AGENT_REPLIES_PER_THREAD ||
          session >= MAX_TURNS_PER_SESSION_GENERATION ||
          user >= MAX_REPLY_TURNS_PER_USER_PER_HOUR;
        expect(d.action === 'stop').toBe(over);
      }),
    );
  });

  it('the hand-off message is fixed text that quotes nothing', () => {
    for (const limit of ['thread', 'session', 'user'] as const) {
      const text = handOffMessage(limit);
      expect(text).toContain('handing this to a human');
      expect(text).not.toMatch(/@|<|http/);
    }
  });
});
