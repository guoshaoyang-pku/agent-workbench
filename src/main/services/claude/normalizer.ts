import type { ClaudeEvent } from "../../../shared/types";
import { redactSensitiveValue, redactText } from "./redaction";

type ClaudeMessageRole = Extract<ClaudeEvent, { type: "message" }>["role"];

export type JsonLineItem =
  | {
      kind: "json";
      value: unknown;
    }
  | {
      kind: "text";
      value: string;
    };

export class JsonLineDecoder {
  private buffer = "";

  push(chunk: string): JsonLineItem[] {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    return lines.flatMap((line) => this.parseLine(line));
  }

  flush(): JsonLineItem[] {
    if (this.buffer.trim().length === 0) {
      this.buffer = "";
      return [];
    }

    const line = this.buffer;
    this.buffer = "";
    return this.parseLine(line);
  }

  private parseLine(line: string): JsonLineItem[] {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      return [];
    }

    try {
      return [{ kind: "json", value: JSON.parse(trimmed) as unknown }];
    } catch {
      return [{ kind: "text", value: redactText(trimmed) }];
    }
  }
}

export function extractProviderSessionId(raw: unknown): string | undefined {
  const value = asRecord(raw);
  const nestedMessage = asRecord(value?.message);
  const candidates = [
    value?.session_id,
    value?.sessionId,
    value?.conversation_id,
    value?.conversationId,
    nestedMessage?.session_id,
    nestedMessage?.sessionId
  ];

  return candidates.find((candidate): candidate is string => typeof candidate === "string" && candidate.length > 0);
}

export function extractErrorMessage(raw: unknown): string | undefined {
  const value = asRecord(raw);

  if (!value) {
    return undefined;
  }

  const type = stringValue(value.type);
  const subtype = stringValue(value.subtype);
  const error = value.error;
  const nestedError = asRecord(error);
  const message = [value.message, nestedError?.message, value.detail, value.stderr]
    .map(stringValue)
    .find((candidate) => candidate && candidate.length > 0);

  if (type === "error" || subtype === "error" || error) {
    return message ? redactText(message) : "Claude reported an error";
  }

  return undefined;
}

export function isResultPayload(raw: unknown): boolean {
  return stringValue(asRecord(raw)?.type) === "result";
}

export function normalizeClaudeMessages(sessionId: string, raw: unknown, at: number): Array<ClaudeEvent> {
  const role = extractRole(raw);
  const text = extractText(raw);

  if (!text) {
    return [];
  }

  return [
    {
      type: "message",
      sessionId,
      role,
      text,
      raw: redactSensitiveValue(raw),
      at
    }
  ];
}

function extractRole(raw: unknown): ClaudeMessageRole {
  const value = asRecord(raw);
  const rawType = stringValue(value?.type);
  const messageRole = stringValue(asRecord(value?.message)?.role);

  if (isRole(messageRole)) {
    return messageRole;
  }

  if (isRole(rawType)) {
    return rawType;
  }

  if (rawType === "tool_use" || rawType === "tool_result") {
    return "tool";
  }

  if (rawType === "result") {
    return "assistant";
  }

  return "system";
}

function extractText(raw: unknown): string | undefined {
  const value = asRecord(raw);

  if (typeof raw === "string") {
    return redactText(raw);
  }

  if (!value) {
    return undefined;
  }

  const content = [
    value.result,
    value.text,
    value.delta,
    value.content,
    asRecord(value.message)?.content,
    asRecord(value.message)?.text
  ]
    .map(collectText)
    .filter((text): text is string => Boolean(text && text.trim().length > 0));

  if (content.length > 0) {
    return redactText(content.join("\n\n"));
  }

  const type = stringValue(value.type);

  if (type === "tool_use") {
    const name = stringValue(value.name) ?? "tool";
    return `Using tool: ${name}`;
  }

  return undefined;
}

function collectText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    const joined = value.map(collectText).filter((text): text is string => Boolean(text)).join("\n\n");
    return joined.length > 0 ? joined : undefined;
  }

  const record = asRecord(value);

  if (!record) {
    return undefined;
  }

  if (stringValue(record.type) === "tool_use") {
    const name = stringValue(record.name) ?? "tool";
    return `Using tool: ${name}`;
  }

  return [record.text, record.content, record.result, asRecord(record.message)?.content]
    .map(collectText)
    .find((text) => text && text.length > 0);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isRole(value: string | undefined): value is ClaudeMessageRole {
  return value === "user" || value === "assistant" || value === "system" || value === "tool";
}
