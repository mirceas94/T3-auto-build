import { hashOf } from './manifest.mjs';

export const CLAUDE_FILE = 'CLAUDE.md';
const START = Buffer.from('<!-- t3-auto-build:managed:start -->');
const END = Buffer.from('<!-- t3-auto-build:managed:end -->');

const bytes = (content) => Buffer.isBuffer(content) ? content : Buffer.from(String(content));

function markerLines(text, marker) {
  const found = [];
  let from = 0;
  while (from < text.length) {
    const index = text.indexOf(marker, from);
    if (index < 0) break;
    const afterMarker = index + marker.length;
    const startsLine = index === 0 || text[index - 1] === 0x0a;
    const endsLine = afterMarker === text.length || text[afterMarker] === 0x0a
      || (text[afterMarker] === 0x0d && text[afterMarker + 1] === 0x0a);
    if (startsLine && endsLine) {
      let lineEnd = afterMarker;
      if (text[lineEnd] === 0x0d) lineEnd += 1;
      if (text[lineEnd] === 0x0a) lineEnd += 1;
      found.push({ index, lineEnd });
    }
    from = afterMarker;
  }
  return found;
}

export function managedClaudeContent(content) {
  const text = bytes(content);
  if (claudeManagedSection(text)) return Buffer.from(text);
  const body = text.length && text[text.length - 1] === 0x0a ? text : Buffer.concat([text, Buffer.from('\n')]);
  return Buffer.concat([START, Buffer.from('\n'), body, END, Buffer.from('\n')]);
}

export function legacyClaudeTemplate(content) {
  const text = bytes(content);
  const section = claudeManagedSection(text);
  if (!section) return text;
  const start = section.startLineEnd - section.start;
  const end = section.endStart - section.start;
  return section.block.subarray(start, end);
}

/** Returns the marked section, including markers, or null when the markers are absent/ambiguous. */
export function claudeManagedSection(content) {
  const text = bytes(content);
  const starts = markerLines(text, START);
  const ends = markerLines(text, END);
  if (starts.length !== 1 || ends.length !== 1 || starts[0].index >= ends[0].index) return null;
  const start = starts[0].index;
  const end = ends[0].lineEnd;
  return {
    start, end, startLineEnd: starts[0].lineEnd, endStart: ends[0].index,
    block: text.subarray(start, end), before: text.subarray(0, start), after: text.subarray(end),
  };
}

export function claudeManagedHash(content) {
  const section = claudeManagedSection(content);
  return section ? hashOf(section.block) : null;
}

export function replaceClaudeManagedSection(content, desired) {
  const text = bytes(content);
  const section = claudeManagedSection(text);
  if (!section) return null;
  return Buffer.concat([section.before, bytes(desired), section.after]);
}

export function removeClaudeManagedSection(content) {
  const text = bytes(content);
  const section = claudeManagedSection(text);
  if (!section) return null;
  return Buffer.concat([section.before, section.after]);
}
