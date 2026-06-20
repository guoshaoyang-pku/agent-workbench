import { describe, expect, it } from "vitest";
import { normalizeClaudeMessages } from "../src/main/services/claude/normalizer";
import { redactSensitive, redactText } from "../src/main/services/claude/redaction";

describe("Claude event normalization", () => {
  it("extracts assistant text from SDK-style message content", () => {
    const events = normalizeClaudeMessages(
      "session-1",
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "hello from claude" }]
        }
      },
      123
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "message",
      role: "assistant",
      text: "hello from claude",
      sessionId: "session-1",
      at: 123
    });
  });

  it("redacts token-like text and secret object keys", () => {
    expect(redactText("Authorization: Bearer abcdefghijklmnopqrstuvwxyz123")).toContain(
      "Bearer [redacted-token]"
    );

    expect(
      redactSensitive({
        ANTHROPIC_AUTH_TOKEN: "secret-token-value",
        nested: { apiKey: "secret-key-value" }
      })
    ).not.toContain("secret-token-value");
  });
});
