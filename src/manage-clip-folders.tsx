import { Action, ActionPanel, Form, LocalStorage, Toast, showToast } from "@raycast/api";
import { existsSync, statSync } from "fs";
import { useEffect, useState } from "react";

const CLIP_FOLDERS_KEY = "clip-folders";

type Values = {
  folder: string;
  existingFolder?: string;
};

export default function Command() {
  const [storedFolders, setStoredFolders] = useState<string[]>([]);
  const [formKey, setFormKey] = useState<number>(0);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  useEffect(() => {
    void (async () => {
      try {
        const stored = await LocalStorage.getItem<string>(CLIP_FOLDERS_KEY);
        setStoredFolders(parseFolders(stored ?? ""));
      } finally {
        setIsLoading(false);
      }
    })();
  }, []);

  async function handleSubmit(values: Values) {
    const folder = values.folder.trim();

    if (!folder) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Path is required",
      });
      return;
    }

    if (/[,\n;]/.test(folder)) {
      await showToast({
        style: Toast.Style.Failure,
        title: "One path at a time",
        message: "Submit a single folder path.",
      });
      return;
    }

    if (!isDirectory(folder)) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Invalid folder path",
        message: folder,
      });
      return;
    }

    if (storedFolders.includes(folder)) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Path already exists",
      });
      return;
    }

    const updatedFolders = [...storedFolders, folder];
    await saveFolders(updatedFolders);
    setFormKey((current) => current + 1);
    await showToast({
      style: Toast.Style.Success,
      title: "Folder added",
      message: `${updatedFolders.length} folder(s) configured`,
    });
  }

  async function handleRemove(values: Values) {
    const folderToRemove = (values.existingFolder ?? "").trim();

    if (!folderToRemove) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Choose a stored path",
      });
      return;
    }

    if (!storedFolders.includes(folderToRemove)) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Path not found",
      });
      return;
    }

    const updatedFolders = storedFolders.filter((folder) => folder !== folderToRemove);
    await saveFolders(updatedFolders);
    setFormKey((current) => current + 1);
    await showToast({
      style: Toast.Style.Success,
      title: "Folder removed",
      message: `${updatedFolders.length} folder(s) configured`,
    });
  }

  async function saveFolders(folders: string[]) {
    const normalized = folders.join("\n");
    await LocalStorage.setItem(CLIP_FOLDERS_KEY, normalized);
    setStoredFolders(folders);
  }

  return (
    <Form
      key={formKey}
      isLoading={isLoading}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Add Folder Path" onSubmit={handleSubmit} />
          <Action.SubmitForm
            title="Remove Selected Path"
            shortcut={{ modifiers: ["cmd"], key: "backspace" }}
            onSubmit={handleRemove}
          />
        </ActionPanel>
      }
    >
      <Form.Description text="Add one folder path per submit." />
      <Form.TextField
        id="folder"
        title="Folder Path"
        placeholder="/Users/you/Music/Soundboard"
      />
      <Form.Separator />
      {storedFolders.length > 0 ? (
        <Form.Dropdown id="existingFolder" title="Stored Paths" defaultValue={storedFolders[0]}>
          {storedFolders.map((folder) => (
            <Form.Dropdown.Item key={folder} value={folder} title={folder} />
          ))}
        </Form.Dropdown>
      ) : (
        <Form.Description text="No saved paths available to remove." />
      )}
      <Form.Description
        title="Currently Stored Paths"
        text={storedFolders.length > 0 ? storedFolders.join("\n") : "No folders saved yet."}
      />
    </Form>
  );
}

function parseFolders(value: string) {
  return value
    .split(/\r?\n|,|;/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function isDirectory(path: string) {
  if (!existsSync(path)) {
    return false;
  }

  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
