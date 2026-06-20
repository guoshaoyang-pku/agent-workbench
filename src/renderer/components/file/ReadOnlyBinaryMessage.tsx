import type { FileEditorDocument } from "../../lib/fileModel";
import { formatFileSize } from "../../lib/fileModel";
import "./fileWorkbench.css";

export type ReadOnlyBinaryMessageProps = {
  document?: FileEditorDocument;
  reason?: "binary" | "readonly" | "loading" | "error";
  variant?: "empty" | "banner";
  onReveal?: (document: FileEditorDocument) => void;
  onRetry?: (document: FileEditorDocument) => void;
};

const titleByReason: Record<NonNullable<ReadOnlyBinaryMessageProps["reason"]>, string> = {
  binary: "Binary file",
  error: "Unable to open file",
  loading: "Opening file",
  readonly: "Read-only file"
};

function getMessage(reason: NonNullable<ReadOnlyBinaryMessageProps["reason"]>, document?: FileEditorDocument): string {
  if (reason === "binary") {
    return "Text editing is unavailable for this file.";
  }

  if (reason === "readonly") {
    return "Changes are disabled for this path.";
  }

  if (reason === "loading") {
    return "Loading file content.";
  }

  return document?.error ?? "The file could not be loaded.";
}

export function ReadOnlyBinaryMessage({
  document,
  reason,
  variant = "empty",
  onReveal,
  onRetry
}: ReadOnlyBinaryMessageProps) {
  const resolvedReason = reason ?? (document?.binary ? "binary" : document?.status === "loading" ? "loading" : "readonly");
  const title = titleByReason[resolvedReason];
  const message = getMessage(resolvedReason, document);
  const details = [document?.relativePath, formatFileSize(document?.size)].filter(Boolean).join(" · ");

  return (
    <div className={`file-editor-message is-${variant} is-${resolvedReason}`} role="status">
      <div className="file-editor-message-icon" aria-hidden="true" />
      <div className="file-editor-message-copy">
        <strong>{title}</strong>
        <span>{message}</span>
        {details ? <small>{details}</small> : null}
      </div>
      {document && (onReveal || onRetry) ? (
        <div className="file-editor-message-actions">
          {resolvedReason === "error" && onRetry ? (
            <button type="button" className="file-tool-button" onClick={() => onRetry(document)}>
              Retry
            </button>
          ) : null}
          {onReveal ? (
            <button type="button" className="file-tool-button" onClick={() => onReveal(document)}>
              Reveal
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
