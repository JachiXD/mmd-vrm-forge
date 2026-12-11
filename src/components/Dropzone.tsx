import { useRef, useState, type DragEvent } from 'react';
import { Icon } from './Icon';

export interface DroppedFile {
  file: File;
  /** Relative path, preserving folder names from a folder drop or folder picker. */
  path: string;
}

interface DropzoneProps {
  title: string;
  hint: string;
  accept: string;
  multiple?: boolean;
  folder?: boolean;
  compact?: boolean;
  disabled?: boolean;
  onFiles: (files: DroppedFile[]) => void;
}

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file?: (callback: (file: File) => void, error?: (error: unknown) => void) => void;
  createReader?: () => {
    readEntries: (callback: (entries: FileSystemEntryLike[]) => void, error?: (error: unknown) => void) => void;
  };
}

async function readEntryFile(entry: FileSystemEntryLike, prefix: string): Promise<DroppedFile[]> {
  if (entry.isFile && entry.file) {
    const file = await new Promise<File>((resolve, reject) => entry.file!(resolve, reject));
    return [{ file, path: `${prefix}${entry.name}` }];
  }
  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    const entries: FileSystemEntryLike[] = [];
    await new Promise<void>((resolve, reject) => {
      const readBatch = () => {
        reader.readEntries((batch) => {
          if (batch.length === 0) {
            resolve();
            return;
          }
          entries.push(...batch);
          readBatch();
        }, reject);
      };
      readBatch();
    });
    const nested = await Promise.all(
      entries.map((child) => readEntryFile(child, `${prefix}${entry.name}/`)),
    );
    return nested.flat();
  }
  return [];
}

async function filesFromDataTransfer(dataTransfer: DataTransfer): Promise<DroppedFile[]> {
  const items = Array.from(dataTransfer.items ?? []);
  const entries: FileSystemEntryLike[] = [];
  for (const item of items) {
    const withEntry = item as unknown as { webkitGetAsEntry?: () => FileSystemEntryLike | null };
    const entry = withEntry.webkitGetAsEntry?.();
    if (entry) entries.push(entry);
  }

  if (entries.length > 0) {
    const collected = await Promise.all(entries.map((entry) => readEntryFile(entry, '')));
    const flat = collected.flat();
    if (flat.length > 0) return flat;
  }

  return Array.from(dataTransfer.files ?? []).map((file) => {
    const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    return { file, path: relative && relative.length > 0 ? relative : file.name };
  });
}

export function Dropzone({
  title,
  hint,
  accept,
  multiple = false,
  folder = false,
  compact = false,
  disabled = false,
  onFiles,
}: DropzoneProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const handleDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (disabled) return;
    const files = await filesFromDataTransfer(event.dataTransfer);
    if (files.length > 0) onFiles(files);
  };

  return (
    <div
      className={`dropzone${dragging ? ' dragging' : ''}${compact ? ' compact' : ''}`}
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) fileInput.current?.click();
      }}
      onKeyDown={(event) => {
        if (!disabled && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          fileInput.current?.click();
        }
      }}
      onDragOver={(event) => {
        event.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      <div className="dz-icon">
        <Icon name="upload" size={21} />
      </div>
      <div className="dz-title">{title}</div>
      <div className="dz-hint">
        {hint} <span className="dz-browse">Browse</span>
        {folder ? (
          <>
            {' '}
            or{' '}
            <button
              type="button"
              className="link-btn"
              onClick={(event) => {
                event.stopPropagation();
                folderInput.current?.click();
              }}
            >
              choose a folder
            </button>
          </>
        ) : null}
      </div>
      <input
        ref={fileInput}
        className="file-input"
        type="file"
        accept={accept}
        multiple={multiple}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []).map((file) => {
            const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
            return { file, path: relative && relative.length > 0 ? relative : file.name };
          });
          if (files.length > 0) onFiles(files);
          event.target.value = '';
        }}
      />
      {folder && (
        <input
          ref={folderInput}
          className="file-input"
          type="file"
          multiple
          {...{ webkitdirectory: '' }}
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []).map((file) => {
              const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
              return { file, path: relative && relative.length > 0 ? relative : file.name };
            });
            if (files.length > 0) onFiles(files);
            event.target.value = '';
          }}
        />
      )}
    </div>
  );
}
