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
} from 'lucide-react-native';
import { View } from 'react-native';
import { useTheme } from '@/lib/theme';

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
  const { c } = useTheme();
  const kind = folderKind(path);
  if (!kind) return <Folder size={34} color={c.warning} fill={c.warning} strokeWidth={1.2} />;
  const Icon = ICONS[kind];
  return (
    <View
      style={{
        width: 34,
        height: 34,
        borderRadius: 9,
        backgroundColor: FOLDER_KIND_COLOR[kind],
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Icon size={19} color="#ffffff" strokeWidth={2} />
    </View>
  );
}
