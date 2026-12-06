// What a reply says when it is posted (WP 1-36). Pure. A reply is model text posted under the App's name, so it
// gets the same treatment as a finding (mentions broken, markers and HTML neutralised, bounded), and one that
// holds a link, an image, or HTML is not posted at all: a fixed sentence is posted in its place. Each reply
// carries a hidden marker with its turn's id, which is how a retry finds the reply it already made.

import { hasForbiddenContent } from './ground.ts';
import { sanitise } from './publish.ts';
import { proposesResolution, RESOLUTION_PROPOSAL } from './thread-sync.ts';

export const REPLY_BODY_MAX_CHARS = 2_000;

/** Posted when a reply cannot be: it never quotes what was refused. */
export const REPLY_FALLBACK =
  'I could not put together a reply I am able to post here. A maintainer should take a look at this thread.';

export const replyMarker = (turnId: string): string => `<!-- jury-forge-reply:${turnId} -->`;

export interface ReplyPlan {
  body: string;
  /** The model's own words were not used (they held a link, image, or HTML). */
  replaced: boolean;
}

export function planReplyPost(input: { reply: string; stance: string; turnId: string }): ReplyPlan {
  const unusable = hasForbiddenContent(input.reply) || input.reply.trim() === '';
  const text = unusable ? REPLY_FALLBACK : sanitise(input.reply, REPLY_BODY_MAX_CHARS - 200);
  const stance = unusable ? 'unsure' : sanitise(input.stance, 20);
  // A reply that concedes proposes the thread is settled; a person resolves it (suggest mode: the agent never does).
  const proposal =
    !unusable && proposesResolution(input.stance) ? `\n\n${RESOLUTION_PROPOSAL}` : '';
  return {
    body: `${text}${proposal}\n\n<sub>Jury Forge · ${stance}</sub>\n${replyMarker(input.turnId)}`,
    replaced: unusable,
  };
}
