import { BaselineError } from './errors.mjs';

const MARKDOWN = { begin: '<!-- >>> baseline -->', end: '<!-- <<< baseline -->' };
const OTHER = { begin: '# >>> baseline', end: '# <<< baseline' };

export function markersFor(path) {
  return { ...(path.endsWith('.md') ? MARKDOWN : OTHER) };
}

const toLf = (text) => text.replaceAll('\r', '');

// The LF lines of `text` and the indexes of its marker lines, or null without markers.
function locate(text, { begin, end }) {
  const lines = toLf(text).split('\n');
  const begins = [];
  const ends = [];
  lines.forEach((line, index) => {
    if (line === begin) begins.push(index);
    else if (line === end) ends.push(index);
  });
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1 || ends[0] < begins[0]) {
    throw new BaselineError('malformed baseline markers');
  }
  return { lines, first: begins[0], last: ends[0] };
}

export function makeBlock(body, markers) {
  let text = toLf(body);
  if (text !== '' && !text.endsWith('\n')) text += '\n';
  if (text.split('\n').some((line) => line === markers.begin || line === markers.end)) {
    throw new BaselineError('a block body must not contain a marker line', 2);
  }
  return `${markers.begin}\n${text}${markers.end}\n`;
}

export function readBlock(text, markers) {
  const found = locate(text, markers);
  return found ? `${found.lines.slice(found.first, found.last + 1).join('\n')}\n` : null;
}

export function writeBlock(text, block, markers) {
  if (text === null) return block;
  const found = locate(text, markers);
  if (!found) {
    const content = toLf(text);
    return content.trim() === '' ? block : `${block}\n${content}`;
  }
  const before = found.lines.slice(0, found.first).map((line) => `${line}\n`);
  return before.join('') + block + found.lines.slice(found.last + 1).join('\n');
}

export function removeBlock(text, markers) {
  const found = locate(text, markers);
  if (!found) return toLf(text);
  found.lines.splice(found.first, found.last - found.first + 1);
  return found.lines.join('\n');
}
