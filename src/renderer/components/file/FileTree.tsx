import { useMemo, useState } from "react";
import type { CSSProperties, ChangeEvent, MouseEvent } from "react";
import type { FileNode } from "../../../shared/types";
import { filterFileTree, formatFileSize, sortFileTree } from "../../lib/fileModel";
import "./fileWorkbench.css";

export type FileTreeProps = {
  nodes: readonly FileNode[];
  selectedPath?: string | null;
  dirtyPaths?: Iterable<string>;
  expandedPaths?: ReadonlySet<string>;
  defaultExpandedPaths?: Iterable<string>;
  searchQuery?: string;
  showSearch?: boolean;
  sort?: boolean;
  title?: string;
  className?: string;
  emptyLabel?: string;
  onSearchQueryChange?: (query: string) => void;
  onExpandedPathsChange?: (paths: ReadonlySet<string>) => void;
  onOpenFile?: (node: FileNode) => void;
  onSelectDirectory?: (node: FileNode) => void;
  onRevealFile?: (node: FileNode) => void;
};

type FileTreeNodeProps = {
  node: FileNode;
  depth: number;
  selectedPath?: string | null;
  dirtyPathSet: ReadonlySet<string>;
  expandedPathSet: ReadonlySet<string>;
  onToggleDirectory: (node: FileNode) => void;
  onOpenFile?: (node: FileNode) => void;
  onSelectDirectory?: (node: FileNode) => void;
  onRevealFile?: (node: FileNode) => void;
};

function toSet(values?: Iterable<string>): Set<string> {
  return new Set(values ?? []);
}

function FileTreeNode({
  node,
  depth,
  selectedPath,
  dirtyPathSet,
  expandedPathSet,
  onToggleDirectory,
  onOpenFile,
  onSelectDirectory,
  onRevealFile
}: FileTreeNodeProps) {
  const isDirectory = node.kind === "directory";
  const isExpanded = isDirectory && expandedPathSet.has(node.path);
  const hasChildren = Boolean(node.children?.length);
  const isSelected = selectedPath === node.path;
  const isDirty = dirtyPathSet.has(node.path);
  const style = { "--file-tree-depth": depth } as CSSProperties;

  const handleClick = () => {
    if (isDirectory) {
      onToggleDirectory(node);
      onSelectDirectory?.(node);
      return;
    }

    onOpenFile?.(node);
  };

  const handleContextMenu = (event: MouseEvent) => {
    if (!onRevealFile) {
      return;
    }

    event.preventDefault();
    onRevealFile(node);
  };

  return (
    <li className="file-tree-item">
      <button
        type="button"
        className={[
          "file-tree-row",
          isSelected ? "is-selected" : "",
          isDirectory ? "is-directory" : "is-file",
          node.binary ? "is-binary" : ""
        ]
          .filter(Boolean)
          .join(" ")}
        style={style}
        title={node.relativePath || node.path}
        aria-expanded={isDirectory ? isExpanded : undefined}
        aria-current={isSelected ? "page" : undefined}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
      >
        <span className="file-tree-disclosure" aria-hidden="true">
          {isDirectory && hasChildren ? (isExpanded ? "v" : ">") : ""}
        </span>
        <span className="file-tree-icon" aria-hidden="true" />
        <span className="file-tree-name">{node.name}</span>
        {isDirty ? <span className="file-tree-dirty" title="Unsaved" aria-label="Unsaved" /> : null}
        {node.binary ? <span className="file-tree-pill">BIN</span> : null}
        {!isDirectory && node.size !== undefined ? <span className="file-tree-size">{formatFileSize(node.size)}</span> : null}
      </button>
      {isDirectory && isExpanded && hasChildren ? (
        <ul className="file-tree-children">
          {node.children?.map((child) => (
            <FileTreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              dirtyPathSet={dirtyPathSet}
              expandedPathSet={expandedPathSet}
              onToggleDirectory={onToggleDirectory}
              onOpenFile={onOpenFile}
              onSelectDirectory={onSelectDirectory}
              onRevealFile={onRevealFile}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function FileTree({
  nodes,
  selectedPath,
  dirtyPaths,
  expandedPaths,
  defaultExpandedPaths,
  searchQuery,
  showSearch = true,
  sort = true,
  title = "Files",
  className = "",
  emptyLabel = "No files",
  onSearchQueryChange,
  onExpandedPathsChange,
  onOpenFile,
  onSelectDirectory,
  onRevealFile
}: FileTreeProps) {
  const [internalExpandedPaths, setInternalExpandedPaths] = useState(() => toSet(defaultExpandedPaths));
  const [internalSearchQuery, setInternalSearchQuery] = useState("");
  const expandedPathSet = expandedPaths ?? internalExpandedPaths;
  const resolvedSearchQuery = searchQuery ?? internalSearchQuery;
  const dirtyPathSet = useMemo(() => toSet(dirtyPaths), [dirtyPaths]);
  const visibleNodes = useMemo(() => {
    const orderedNodes = sort ? sortFileTree(nodes) : [...nodes];
    return filterFileTree(orderedNodes, resolvedSearchQuery);
  }, [nodes, resolvedSearchQuery, sort]);

  const updateExpandedPaths = (nextPaths: Set<string>) => {
    if (!expandedPaths) {
      setInternalExpandedPaths(nextPaths);
    }

    onExpandedPathsChange?.(nextPaths);
  };

  const toggleDirectory = (node: FileNode) => {
    const nextPaths = new Set(expandedPathSet);

    if (nextPaths.has(node.path)) {
      nextPaths.delete(node.path);
    } else {
      nextPaths.add(node.path);
    }

    updateExpandedPaths(nextPaths);
  };

  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextQuery = event.target.value;

    if (searchQuery === undefined) {
      setInternalSearchQuery(nextQuery);
    }

    onSearchQueryChange?.(nextQuery);
  };

  return (
    <aside className={`file-tree-panel ${className}`.trim()}>
      <div className="file-tree-header">
        <h2>{title}</h2>
        <span>{visibleNodes.length}</span>
      </div>
      {showSearch ? (
        <label className="file-tree-search">
          <span className="sr-only">Search files</span>
          <input value={resolvedSearchQuery} placeholder="Search files" onChange={handleSearchChange} />
        </label>
      ) : null}
      <div className="file-tree-scroll" role="tree" aria-label={title}>
        {visibleNodes.length > 0 ? (
          <ul className="file-tree-list">
            {visibleNodes.map((node) => (
              <FileTreeNode
                key={node.path}
                node={node}
                depth={0}
                selectedPath={selectedPath}
                dirtyPathSet={dirtyPathSet}
                expandedPathSet={expandedPathSet}
                onToggleDirectory={toggleDirectory}
                onOpenFile={onOpenFile}
                onSelectDirectory={onSelectDirectory}
                onRevealFile={onRevealFile}
              />
            ))}
          </ul>
        ) : (
          <div className="file-tree-empty">{emptyLabel}</div>
        )}
      </div>
    </aside>
  );
}
