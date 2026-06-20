import { useMemo } from "react";
import type { FileNode, FileWriteResult } from "../../../shared/types";
import type { FileEditorDocument } from "../../lib/fileModel";
import { getDirtyPaths } from "../../lib/fileModel";
import { EditorTabs } from "./EditorTabs";
import { FileTree } from "./FileTree";
import "./fileWorkbench.css";

export type FileWorkbenchProps = {
  tree: readonly FileNode[];
  documents: readonly FileEditorDocument[];
  activePath?: string | null;
  expandedPaths?: ReadonlySet<string>;
  searchQuery?: string;
  className?: string;
  onSearchQueryChange?: (query: string) => void;
  onExpandedPathsChange?: (paths: ReadonlySet<string>) => void;
  onOpenFile?: (node: FileNode) => void;
  onSelectDirectory?: (node: FileNode) => void;
  onActivePathChange?: (path: string) => void;
  onCloseFile?: (path: string) => void;
  onChangeFile?: (path: string, content: string, document: FileEditorDocument) => void;
  onSaveFile?: (document: FileEditorDocument) => void | FileWriteResult | Promise<void | FileWriteResult>;
  onTogglePreview?: (path: string, preview: boolean, document: FileEditorDocument) => void;
  onRevealFile?: (target: FileNode | FileEditorDocument) => void;
  onRetryOpen?: (document: FileEditorDocument) => void;
};

export function FileWorkbench({
  tree,
  documents,
  activePath,
  expandedPaths,
  searchQuery,
  className = "",
  onSearchQueryChange,
  onExpandedPathsChange,
  onOpenFile,
  onSelectDirectory,
  onActivePathChange,
  onCloseFile,
  onChangeFile,
  onSaveFile,
  onTogglePreview,
  onRevealFile,
  onRetryOpen
}: FileWorkbenchProps) {
  const dirtyPaths = useMemo(() => getDirtyPaths(documents), [documents]);

  return (
    <div className={`file-workbench ${className}`.trim()}>
      <FileTree
        nodes={tree}
        selectedPath={activePath}
        dirtyPaths={dirtyPaths}
        expandedPaths={expandedPaths}
        searchQuery={searchQuery}
        onSearchQueryChange={onSearchQueryChange}
        onExpandedPathsChange={onExpandedPathsChange}
        onOpenFile={onOpenFile}
        onSelectDirectory={onSelectDirectory}
        onRevealFile={onRevealFile}
      />
      <EditorTabs
        documents={documents}
        activePath={activePath}
        onActivePathChange={onActivePathChange}
        onClose={onCloseFile}
        onChange={onChangeFile}
        onSave={onSaveFile}
        onTogglePreview={onTogglePreview}
        onRevealFile={onRevealFile}
        onRetryOpen={onRetryOpen}
      />
    </div>
  );
}
