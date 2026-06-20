const SECRET_KEY_PATTERN =
  /(api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|secret|password|credential|authorization)/i;

const REDACTION_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-ant-[A-Za-z0-9._-]{12,}\b/g, "[redacted-token]"],
  [/\b(Bearer)\s+([A-Za-z0-9._~+/=-]{16,})\b/gi, "$1 [redacted-token]"],
  [/\b(x-api-key\s*[:=]\s*)([A-Za-z0-9._-]{12,})\b/gi, "$1[redacted-token]"],
  [
    /\b((?:ANTHROPIC|CLAUDE|OPENAI|AWS|GOOGLE|AZURE)[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)([^\s'"]+)/gi,
    "$1[redacted-token]"
  ]
];

export function redactText(value: string): string {
  return REDACTION_PATTERNS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), value);
}

export function redactSensitive(value: unknown): string {
  if (value instanceof Error) {
    return redactText(value.stack || `${value.name}: ${value.message}`);
  }

  if (typeof value === "string") {
    return redactText(value);
  }

  try {
    return redactText(
      JSON.stringify(value, (key, nestedValue: unknown) => {
        if (SECRET_KEY_PATTERN.test(key)) {
          return "[redacted-token]";
        }

        return nestedValue;
      })
    );
  } catch {
    return redactText(String(value));
  }
}

export function redactSensitiveValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactText(value);
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  if (depth > 6) {
    return "[redacted-depth-limit]";
  }

  if (seen.has(value)) {
    return "[redacted-circular]";
  }

  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, depth + 1, seen));
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, nestedValue]) => [
      key,
      SECRET_KEY_PATTERN.test(key) ? "[redacted-token]" : redactSensitiveValue(nestedValue, depth + 1, seen)
    ])
  );
}

export function safeErrorMessage(error: unknown, fallback = "Claude bridge request failed"): string {
  const message = redactSensitive(error).trim();
  return message.length > 0 ? message : fallback;
}
