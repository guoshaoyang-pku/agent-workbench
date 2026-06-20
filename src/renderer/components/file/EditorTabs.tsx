import Editor from "@monaco-editor/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FileWriteResult } from "../../../shared/types";
import type { FileEditorDocument } from "../../lib/fileModel";
import {
  canSaveDocument,
  formatFileSize,
  getDirtyState,
  inferLanguageFromPath,
  isMarkdownDocument
} from "../../lib/fileModel";
import { DirtyStateBadge } from "./DirtyStateBadge";
import { MarkdownPreview } from "./MarkdownPreview";
import { ReadOnlyBinaryMessage } from "./ReadOnlyBinaryMessage";
import "./fileWorkbench.css";

export type EditorTabsProps = {
  documents: readonly FileEditorDocument[];
  activePath?: string | null;
  className?: string;
  onActivePathChange?: (path: string) => void;
  onClose?: (path: string) => void;
  onChange?: (path: string, content: string, document: FileEditorDocument) => void;
  onSave?: (document: FileEditorDocument) => void | FileWriteResult | Promise<void | FileWriteResult>;
  onTogglePreview?: (path: string, preview: boolean, document: FileEditorDocument) => void;
  onRevealFile?: (document: FileEditorDocument) => void;
  onRetryOpen?: (document: FileEditorDocument) => void;
};

function tabTitle(document: FileEditorDocument): string {
  return document.name || document.relativePath || document.path;
}

export function EditorTabs({
  documents,
  activePath,
  className = "",
  onActivePathChange,
  onClose,
  onChange,
  onSave,
  onTogglePreview,
  onRevealFile,
  onRetryOpen
}: EditorTabsProps) {
  const [localPreviewPaths, setLocalPreviewPaths] = useState<Set<string>>(() => new Set());
  const [savingPaths, setSavingPaths] = useState<Set<string>>(() => new Set());
  const activeDocument = useMemo(() => {
    if (documents.length === 0) {
      return undefined;
    }

    return documents.find((document) => document.path === activePath) ?? documents[0];
  }, [activePath, documents]);
  const activeDocumentRef = useRef<FileEditorDocument | undefined>(activeDocument);

  useEffect(() => {
    activeDocumentRef.current = activeDocument;
  }, [activeDocument]);

  const isSaving = activeDocument ? savingPaths.has(activeDocument.path) : false;
  const previewEnabled = activeDocument
    ? activeDocument.preview ?? localPreviewPaths.has(activeDocument.path)
    : false;
  const markdown = activeDocument ? isMarkdownDocument(activeDocument) : false;
  const saveDisabled = !activeDocument || !canSaveDocument(activeDocument) || isSaving || !onSave;

  const handleSave = useCallback(
    async (document: FileEditorDocument | undefined = activeDocumentRef.current) => {
      if (!document || !onSave || !canSaveDocument(document) || savingPaths.has(document.path)) {
        return;
      }

      setSavingPaths((paths) => new Set(paths).add(document.path));

      try {
        await onSave(document);
      } finally {
        setSavingPaths((paths) => {
          const nextPaths = new Set(paths);
          nextPaths.delete(document.path);
          return nextPaths;
        });
      }
    },
    [onSave, savingPaths]
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSave(activeDocumentRef.current);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleSave]);

  const togglePreview = () => {
    if (!activeDocument) {
      return;
    }

    const nextPreview = !previewEnabled;

    if (activeDocument.preview === undefined) {
      setLocalPreviewPaths((paths) => {
        const nextPaths = new Set(paths);

        if (nextPreview) {
          nextPaths.add(activeDocument.path);
        } else {
          nextPaths.delete(activeDocument.path);
        }

        return nextPaths;
      });
    }

    onTogglePreview?.(activeDocument.path, nextPreview, activeDocument);
  };

  const handleEditorChange = (value: string | undefined) => {
    if (!activeDocument || activeDocument.readonly || activeDocument.binary || activeDocument.status !== "ready") {
      return;
    }

    onChange?.(activeDocument.path, value ?? "", activeDocument);
  };

  const dirtyState = activeDocument ? getDirtyState(activeDocument) : "clean";

  return (
    <section className={`file-editor-shell ${className}`.trim()}>
      <div className="file-tabs" role="tablist" aria-label="Open files">
        {documents.map((document) => {
          const selected = document.path === activeDocument?.path;
          const dirty = getDirtyState(document) === "dirty";

          return (
            <div key={document.path} className={`file-tab-wrap ${selected ? "is-selected" : ""}`.trim()}>
              <button
                type="button"
                role="tab"
                className="file-tab"
                aria-selected={selected}
                title={document.relativePath || document.path}
                onClick={() => onActivePathChange?.(document.path)}
              >
                <span className="file-tab-icon" aria-hidden="true" />
                <span className="file-tab-title">{tabTitle(document)}</span>
                {dirty ? <span className="file-tab-dirty" title="Unsaved" aria-label="Unsaved" /> : null}
              </button>
              {onClose ? (
                <button
                  type="button"
                  className="file-tab-close"
                  aria-label={`Close ${tabTitle(document)}`}
                  onClick={() => onClose(document.path)}
                >
                  x
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      {activeDocument ? (
        <>
          <div className="file-editor-toolbar">
            <div className="file-editor-title">
              <strong>{activeDocument.relativePath || activeDocument.path}</strong>
              <span>{formatFileSize(activeDocument.size)}</span>
            </div>
            <div className="file-editor-actions">
              <DirtyStateBadge state={dirtyState} />
              {markdown ? (
                <button
                  type="button"
                  className={`file-tool-button ${previewEnabled ? "is-active" : ""}`.trim()}
                  aria-pressed={previewEnabled}
                  onClick={togglePreview}
                >
                  Preview
                </button>
              ) : null}
              <button type="button" className="file-tool-button is-primary" disabled={saveDisabled} onClick={() => void handleSave()}>
                {isSaving ? "Saving" : "Save"}
              </button>
            </div>
          </div>

          <div className="file-editor-body">
            {activeDocument.status === "loading" ? (
              <ReadOnlyBinaryMessage document={activeDocument} reason="loading" onReveal={onRevealFile} />
            ) : activeDocument.status === "error" ? (
              <ReadOnlyBinaryMessage document={activeDocument} reason="error" onReveal={onRevealFile} onRetry={onRetryOpen} />
            ) : activeDocument.binary ? (
              <ReadOnlyBinaryMessage document={activeDocument} reason="binary" onReveal={onRevealFile} />
            ) : previewEnabled && markdown ? (
              <MarkdownPreview content={activeDocument.content} />
            ) : (
              <>
                {activeDocument.readonly ? (
                  <ReadOnlyBinaryMessage document={activeDocument} reason="readonly" variant="banner" onReveal={onRevealFile} />
                ) : null}
                <Editor
                  height="100%"
                  path={activeDocument.path}
                  value={activeDocument.content}
                  language={activeDocument.language || inferLanguageFromPath(activeDocument.path)}
                  theme="vs-dark"
                  onChange={handleEditorChange}
                  options={{
                    automaticLayout: true,
                    contextmenu: true,
                    cursorBlinking: "smooth",
                    fontFamily: "SFMono-Regular, Consolas, Liberation Mono, Menlo, monospace",
                    fontLigatures: true,
                    fontSize: 13,
                    lineHeight: 20,
                    minimap: { enabled: true },
                    overviewRulerBorder: false,
                    padding: { bottom: 16, top: 16 },
                    readOnly: activeDocument.readonly,
                    renderLineHighlight: "all",
                    scrollBeyondLastLine: false,
                    smoothScrolling: true,
                    tabSize: 2,
                    wordWrap: "on"
                  }}
                />
              </>
            )}
          </div>
        </>
      ) : (
        <div className="file-editor-empty">
          <strong>No file open</strong>
          <span>Select a file from the workspace.</span>
        </div>
      )}
    </section>
  );
}
