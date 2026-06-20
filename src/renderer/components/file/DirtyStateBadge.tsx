import type { FileDirtyState, FileEditorDocument } from "../../lib/fileModel";
import { getDirtyState } from "../../lib/fileModel";
import "./fileWorkbench.css";

export type DirtyStateBadgeProps = {
  document?: FileEditorDocument;
  state?: FileDirtyState;
  compact?: boolean;
  className?: string;
};

const labelByState: Record<FileDirtyState, string> = {
  binary: "Binary",
  clean: "Saved",
  dirty: "Unsaved",
  error: "Error",
  loading: "Loading",
  readonly: "Read only"
};

export function DirtyStateBadge({ document, state, compact = false, className = "" }: DirtyStateBadgeProps) {
  const resolvedState = state ?? (document ? getDirtyState(document) : "clean");
  const label = labelByState[resolvedState];

  return (
    <span
      className={[
        "file-dirty-badge",
        `is-${resolvedState}`,
        compact ? "is-compact" : "",
        className
      ]
        .filter(Boolean)
        .join(" ")}
      title={label}
      aria-label={label}
    >
      <span className="file-dirty-badge-dot" aria-hidden="true" />
      {!compact ? <span>{label}</span> : null}
    </span>
  );
}
