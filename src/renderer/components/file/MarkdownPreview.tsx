import type { ReactNode } from "react";
import "./fileWorkbench.css";

export type MarkdownPreviewProps = {
  content: string;
  className?: string;
};

type MarkdownBlock =
  | { kind: "blockquote"; lines: string[] }
  | { kind: "code"; language: string; lines: string[] }
  | { kind: "heading"; level: number; text: string }
  | { kind: "hr" }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "paragraph"; lines: string[] };

function parseMarkdown(content: string): MarkdownBlock[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | undefined;
  let quote: string[] = [];
  let code: { language: string; lines: string[] } | undefined;

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ kind: "paragraph", lines: paragraph });
      paragraph = [];
    }
  };

  const flushList = () => {
    if (list) {
      blocks.push({ kind: "list", ordered: list.ordered, items: list.items });
      list = undefined;
    }
  };

  const flushQuote = () => {
    if (quote.length > 0) {
      blocks.push({ kind: "blockquote", lines: quote });
      quote = [];
    }
  };

  for (const line of lines) {
    const fence = line.match(/^```([\w-]*)\s*$/);

    if (fence) {
      if (code) {
        blocks.push({ kind: "code", language: code.language, lines: code.lines });
        code = undefined;
      } else {
        flushParagraph();
        flushList();
        flushQuote();
        code = { language: fence[1] ?? "", lines: [] };
      }

      continue;
    }

    if (code) {
      code.lines.push(line);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      flushList();
      flushQuote();
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);

    if (heading) {
      flushParagraph();
      flushList();
      flushQuote();
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2] });
      continue;
    }

    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      flushParagraph();
      flushList();
      flushQuote();
      blocks.push({ kind: "hr" });
      continue;
    }

    const quoteLine = line.match(/^>\s?(.*)$/);

    if (quoteLine) {
      flushParagraph();
      flushList();
      quote.push(quoteLine[1]);
      continue;
    }

    const unorderedItem = line.match(/^\s*[-*+]\s+(.+)$/);
    const orderedItem = line.match(/^\s*\d+\.\s+(.+)$/);
    const listMatch = unorderedItem ?? orderedItem;

    if (listMatch) {
      flushParagraph();
      flushQuote();

      const ordered = Boolean(orderedItem);
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, items: [] };
      }

      list.items.push(listMatch[1]);
      continue;
    }

    flushList();
    flushQuote();
    paragraph.push(line);
  }

  if (code) {
    blocks.push({ kind: "code", language: code.language, lines: code.lines });
  }

  flushParagraph();
  flushList();
  flushQuote();

  return blocks;
}

function safeHref(href: string): string | undefined {
  const trimmed = href.trim();

  if (/^(https?:|mailto:|file:)/i.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("#")) {
    return trimmed;
  }

  return undefined;
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    const key = `${keyPrefix}-${match.index}`;

    if (token.startsWith("`")) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**")) {
      nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), key)}</strong>);
    } else if (token.startsWith("*")) {
      nodes.push(<em key={key}>{renderInline(token.slice(1, -1), key)}</em>);
    } else {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      const href = link ? safeHref(link[2]) : undefined;
      nodes.push(
        href ? (
          <a key={key} href={href}>
            {link?.[1]}
          </a>
        ) : (
          token
        )
      );
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

export function MarkdownPreview({ content, className = "" }: MarkdownPreviewProps) {
  const blocks = parseMarkdown(content);

  return (
    <div className={`markdown-preview ${className}`.trim()}>
      {blocks.length === 0 ? <p className="markdown-preview-empty">Empty markdown file</p> : null}
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          const HeadingTag = `h${block.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
          return <HeadingTag key={index}>{renderInline(block.text, `heading-${index}`)}</HeadingTag>;
        }

        if (block.kind === "paragraph") {
          return <p key={index}>{renderInline(block.lines.join(" "), `paragraph-${index}`)}</p>;
        }

        if (block.kind === "blockquote") {
          return (
            <blockquote key={index}>
              {block.lines.map((line, lineIndex) => (
                <p key={lineIndex}>{renderInline(line, `quote-${index}-${lineIndex}`)}</p>
              ))}
            </blockquote>
          );
        }

        if (block.kind === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return (
            <ListTag key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{renderInline(item, `list-${index}-${itemIndex}`)}</li>
              ))}
            </ListTag>
          );
        }

        if (block.kind === "code") {
          return (
            <pre key={index}>
              <code>{block.lines.join("\n")}</code>
            </pre>
          );
        }

        return <hr key={index} />;
      })}
    </div>
  );
}
