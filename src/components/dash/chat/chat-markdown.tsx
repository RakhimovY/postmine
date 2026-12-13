import { Fragment, type ReactNode } from 'react';

/** Bold, italics, code spans and http(s) links in one line. Built as React nodes, so no HTML is ever parsed from an answer. */
const INLINE = /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

export function inlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    // A code span shows its words, not the backticks: an answer names a field or a value in plain text.
    nodes.push(match[1] !== undefined ? <strong key={start}>{match[1]}</strong>
      : match[2] !== undefined ? <em key={start}>{match[2]}</em>
      : match[3] !== undefined ? <Fragment key={start}>{match[3]}</Fragment>
      : <a key={start} href={match[5]} target="_blank" rel="noopener noreferrer">{match[4]}</a>);
    last = start + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/** An answer's text: paragraphs, bullet and numbered lists, quotes, headings (as bold lines), bold and links. Enough for the chat's answers. */
export function ChatMarkdown({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let items: string[] = [];
  let lines: string[] = [];
  let quoted: string[] = [];
  const flushQuote = () => {
    if (quoted.length === 0) return;
    out.push(<blockquote key={out.length}><ChatMarkdown text={quoted.join('\n')} /></blockquote>);
    quoted = [];
  };
  const flushList = () => {
    if (items.length === 0) return;
    out.push(<ul key={out.length}>{items.map((item, index) => <li key={index}>{inlineMarkdown(item)}</li>)}</ul>);
    items = [];
  };
  const flushParagraph = () => {
    if (lines.length === 0) return;
    out.push(<p key={out.length}>{lines.map((line, index) => <Fragment key={index}>{index > 0 ? <br /> : null}{inlineMarkdown(line)}</Fragment>)}</p>);
    lines = [];
  };
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flushList();
      flushParagraph();
      quoted.push(quote[1]!);
      continue;
    }
    flushQuote();
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flushList();
      flushParagraph();
      out.push(<p key={out.length}><strong>{inlineMarkdown(heading[1]!)}</strong></p>);
      continue;
    }
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    if (item) {
      flushParagraph();
      items.push(item[1]);
      continue;
    }
    flushList();
    if (line.trim() === '') flushParagraph();
    else lines.push(line);
  }
  flushList();
  flushParagraph();
  flushQuote();
  return <>{out}</>;
}
