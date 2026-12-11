import { baseName, stripExtension } from './utils';

export interface UploadedFile {
  id: string;
  file: File;
  /** Path relative to the dropped folder, or just the file name. */
  path: string;
  normalizedPath: string;
  normalizedName: string;
}

export type MatchTier = 'exact' | 'basename' | 'suffix' | 'case-insensitive';

export const TIER_LABEL: Record<MatchTier, string> = {
  exact: 'Exact path',
  basename: 'File name',
  suffix: 'Path suffix',
  'case-insensitive': 'Case-insensitive',
};

export function normalizePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+/g, '/')
    .trim();
}

export function makeUploadedFile(file: File, id: string, explicitPath?: string): UploadedFile {
  const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  const rawPath = explicitPath && explicitPath.length > 0 ? explicitPath : relative && relative.length > 0 ? relative : file.name;
  const path = normalizePath(rawPath);
  return {
    id,
    file,
    path,
    normalizedPath: path,
    normalizedName: normalizePath(file.name),
  };
}

function segments(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function suffixMatch(pmxPath: string, filePath: string): boolean {
  const a = segments(pmxPath);
  const b = segments(filePath);
  if (b.length === 0 || b.length > a.length) return false;
  for (let i = 0; i < b.length; i++) {
    if (a[a.length - b.length + i] !== b[i]) return false;
  }
  return true;
}

/**
 * Finds the uploaded file for a texture path stored in the PMX, relative to
 * the model folder. Tiers are tried in this order: exact path/name, base name
 * without extension, path suffix, then any of those case-insensitively.
 */
export function matchTexturePath(
  pmxPath: string,
  files: UploadedFile[],
): { file: UploadedFile; tier: MatchTier } | null {
  const target = normalizePath(pmxPath);
  if (target.length === 0) return null;
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));

  for (const file of sorted) {
    if (file.normalizedPath === target || file.normalizedName === target) {
      return { file, tier: 'exact' };
    }
  }

  const targetBase = stripExtension(target).toLowerCase();
  const targetName = baseName(target).toLowerCase();
  for (const file of sorted) {
    const fileBase = stripExtension(file.normalizedName).toLowerCase();
    if (targetBase === fileBase || stripExtension(file.normalizedPath).toLowerCase() === targetBase) {
      return { file, tier: 'basename' };
    }
  }

  for (const file of sorted) {
    if (suffixMatch(target, file.normalizedPath) || suffixMatch(target, file.normalizedName)) {
      return { file, tier: 'suffix' };
    }
  }

  const lowerTarget = target.toLowerCase();
  for (const file of sorted) {
    if (file.normalizedPath.toLowerCase() === lowerTarget || file.normalizedName.toLowerCase() === lowerTarget) {
      return { file, tier: 'case-insensitive' };
    }
  }

  for (const file of sorted) {
    if (stripExtension(file.normalizedName).toLowerCase() === targetBase) {
      return { file, tier: 'case-insensitive' };
    }
  }

  for (const file of sorted) {
    if (
      suffixMatch(lowerTarget, file.normalizedPath.toLowerCase()) ||
      suffixMatch(lowerTarget, file.normalizedName.toLowerCase())
    ) {
      return { file, tier: 'case-insensitive' };
    }
  }

  // Avoid unused-variable lint while keeping the intent documented.
  void targetName;
  return null;
}

export function isImageFile(file: File): boolean {
  const name = file.name.toLowerCase();
  if (file.type.startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|bmp|gif|tga|dds)$/.test(name);
}
