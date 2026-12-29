// dsh-take-a-number: the human-readable label for one session's queue card.
//
// The dashboard titles a card with the lease's `sessionTitle` and prints the
// composed `description` underneath, so these two fields are what answers "what
// is that?" on the board. dsh's own session title is the best text available —
// except in the two cases this plugin actually runs in:
//
//   - a profile with no title provider. The ACP profile (the one T3 Code drives)
//     disables `session-title-llm`, so the title is dsh's deterministic
//     first-message fallback, capped at a few words;
//   - a harness that puts its own scaffolding in the first human message. T3 Code
//     sends `<t3_code_instructions> … <runtime_info> … <user_request> …` as one
//     human message, so the raw fallback reads
//     "<t3_code_instructions> ## T3 Code intera" — process noise on the card.
//
// So: take dsh's title when it is a real title (renamed by a person, or written
// by a title provider); otherwise clean it, and when nothing survives, derive the
// label from the session's own human messages, preferring the block that carries
// the actual request. Everything here is pure and synchronous: it runs on the
// model-call path, so it must never throw and never wait.

/** Blocks a harness wraps its own scaffolding in. Their text is not the human's words. */
export const HARNESS_BLOCKS = [
  't3_code_instructions',
  'system-reminder',
  'system_instructions',
  'runtime_info',
  'pull_request_linking',
  'skill_content',
  'available_skills',
];

/**
 * The block a harness nests the human's own request in, in preference order.
 * Its content IS the label; the surrounding scaffolding is not.
 */
export const REQUEST_BLOCKS = ['user_request', 'user_query'];

/** Longest label kept. The dashboard shows it on one line; the daemon clamps the description at 160. */
export const LABEL_MAX_CHARS = 120;

/** How many session events a label scan looks at, and how many human messages it tries. */
const MAX_EVENTS_SCANNED = 600;
const MAX_MESSAGES_SCANNED = 16;

/**
 * One block's inner text, tolerant of a block that is never closed — a truncated
 * title ends mid-block, and the text after the opening tag is still the block's.
 * @returns the inner text, or null when the block is absent or empty.
 */
function blockText(text, tag) {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)(?:</${tag}>|$)`, 'i').exec(text);
  const inner = match?.[1]?.trim();
  return inner === undefined || inner === '' ? null : inner;
}

/** Remove every harness block, including one left open at the end of the text. */
function stripHarnessBlocks(text) {
  let out = text;
  for (const tag of HARNESS_BLOCKS) {
    out = out.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?(?:</${tag}>|$)`, 'gi'), ' ');
  }
  return out;
}

/** Collapse to one line and clamp to `maxChars`. Returns null when nothing is left. */
export function cleanLabel(text, { maxChars = LABEL_MAX_CHARS } = {}) {
  if (typeof text !== 'string') return null;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine === '') return null;
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars - 1).trimEnd()}…` : oneLine;
}

/**
 * The label for one human message's text: the request block a harness nested,
 * else the message with its scaffolding removed.
 */
export function labelFromText(text) {
  if (typeof text !== 'string') return null;
  for (const tag of REQUEST_BLOCKS) {
    const inner = blockText(text, tag);
    if (inner !== null) return cleanLabel(inner);
  }
  return cleanLabel(stripHarnessBlocks(text));
}

/** The plain text of a session `user/message` payload (a string, or content parts). */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part !== null && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

/**
 * The label from a session event log: the first human message that says anything
 * once its scaffolding is gone. dsh stamps harness-injected text with its own
 * `source.kind` (agent-instructions, runtime-context, skill-catalog), so only
 * `source.kind === 'user'` counts — the same rule dsh's own title fallback uses.
 *
 * @param {Array<{type?: string, data?: {source?: {kind?: string}, content?: unknown}}>|undefined} events
 */
export function labelFromEvents(events) {
  if (!Array.isArray(events)) return null;
  let scanned = 0;
  let human = 0;
  for (const event of events) {
    if (scanned >= MAX_EVENTS_SCANNED || human >= MAX_MESSAGES_SCANNED) break;
    scanned += 1;
    if (event?.type !== 'user/message') continue;
    if (event?.data?.source?.kind !== 'user') continue;
    human += 1;
    const label = labelFromText(messageText(event.data.content));
    if (label !== null) return label;
  }
  return null;
}

/**
 * The card label for one session.
 *
 * A title a person renamed or a title provider wrote is authoritative: it is
 * already a summary. dsh's deterministic fallback is only a guess at the first
 * message, and under a harness that wraps its scaffolding into that message it
 * is not a label at all — then the session log is the better source.
 *
 * @param {{title?: string|null, source?: string|null, events?: Array<object>|null}} input
 * @returns {string|null}
 */
export function sessionLabel({ title, source, events }) {
  const cleaned = cleanLabel(title);
  if (cleaned !== null && (source === 'user' || source === 'provider')) return cleaned;
  return labelFromEvents(events) ?? cleaned;
}
