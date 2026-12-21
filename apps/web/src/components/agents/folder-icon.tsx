import { FOLDER_KIND_COLOR, folderKind, type FolderKind } from '@pocket-agent/core';
import {
  Cloud,
  Download,
  FileText,
  Film,
  Folder,
  HardDrive,
  House,
  Image as ImageIcon,
  Monitor,
  Music,
  type LucideIcon,
} from 'lucide-react';

const ICONS: Record<FolderKind, LucideIcon> = {
  home: House,
  drive: HardDrive,
  onedrive: Cloud,
  desktop: Monitor,
  downloads: Download,
  documents: FileText,
  pictures: ImageIcon,
  music: Music,
  videos: Film,
};

/** A folder's icon in the picker: the yellow folder, or a coloured tile for Desktop, Downloads and the like. */
export function FolderIcon({ path }: { path: string }) {
  const kind = folderKind(path);
  if (!kind)
    return <Folder className="size-[34px] fill-warning text-warning" strokeWidth={1.2} aria-hidden />;
  const Icon = ICONS[kind];
  return (
    <span
      className="grid size-[34px] place-items-center rounded-[9px] text-white"
      style={{ backgroundColor: FOLDER_KIND_COLOR[kind] }}
      data-folder-kind={kind}
      aria-hidden
    >
      <Icon className="size-[19px]" strokeWidth={2} />
    </span>
  );
}
