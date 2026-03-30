import { Action, ActionPanel, Icon, List, LocalStorage } from "@raycast/api";
import { execFile } from "child_process";
import { readdirSync, statSync } from "fs";
import { basename, extname, join } from "path";
import { useEffect, useState } from "react";

const CLIP_FOLDERS_KEY = "clip-folders";
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav"]);

type ClipFile = {
  name: string;
  path: string;
  folder: string;
};

export default function Command() {
  const [clips, setClips] = useState<ClipFile[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);

  useEffect(() => {
    void loadClips();
  }, []);

  async function loadClips() {
    setIsLoading(true);
    setErrorMessage(undefined);

    try {
      const stored = await LocalStorage.getItem<string>(CLIP_FOLDERS_KEY);
      const folders = parseFolders(stored ?? "");

      if (folders.length === 0) {
        setClips([]);
        return;
      }

      const allClips = folders.flatMap((folder) => readAudioFiles(folder));
      const uniqueByPath = new Map(allClips.map((clip) => [clip.path, clip]));
      const sorted = Array.from(uniqueByPath.values()).sort((a, b) => a.name.localeCompare(b.name));
      setClips(sorted);
    } catch {
      setErrorMessage("Could not load clip folders.");
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Search clips..."
      isShowingDetail
      actions={
        <ActionPanel>
          <Action title="Refresh Clips" icon={Icon.ArrowClockwise} onAction={loadClips} />
        </ActionPanel>
      }
    >
      {errorMessage ? <List.EmptyView title="Error" description={errorMessage} /> : null}

      {!errorMessage && clips.length === 0 ? (
        <List.EmptyView title="No Clips Found" description="Add folders in Manage Clip Folders first." />
      ) : null}

      {clips.map((clip) => (
        <List.Item
          key={clip.path}
          icon={Icon.Music}
          title={clip.name}
          subtitle={clip.folder}
          actions={
            <ActionPanel>
              <Action title="Play Sound" icon={Icon.Play} onAction={() => playSound(clip.path)} />
              <Action.CopyToClipboard title="Copy File Path" content={clip.path} />
              <Action.OpenWith path={clip.path} />
              <Action title="Refresh Clips" icon={Icon.ArrowClockwise} onAction={loadClips} />
            </ActionPanel>
          }
          detail={
            <List.Item.Detail
              metadata={
                <List.Item.Detail.Metadata>
                  <List.Item.Detail.Metadata.Label title="File" text={clip.name} />
                  <List.Item.Detail.Metadata.Label title="Path" text={clip.path} />
                  <List.Item.Detail.Metadata.Label title="Folder" text={clip.folder} />
                </List.Item.Detail.Metadata>
              }
            />
          }
        />
      ))}
    </List>
  );
}

function playSound(path: string) {
  execFile("open", [path]);
}

function parseFolders(value: string) {
  return value
    .split(/\r?\n|,|;/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function readAudioFiles(folderPath: string): ClipFile[] {
  const files: ClipFile[] = [];

  try {
    const items = readdirSync(folderPath);

    for (const item of items) {
      const fullPath = join(folderPath, item);
      const stats = statSync(fullPath);

      if (stats.isDirectory()) {
        files.push(...readAudioFiles(fullPath));
        continue;
      }

      if (!stats.isFile()) {
        continue;
      }

      const extension = extname(item).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(extension)) {
        continue;
      }

      files.push({
        name: basename(item),
        path: fullPath,
        folder: folderPath,
      });
    }
  } catch {
    return files;
  }

  return files;
}
