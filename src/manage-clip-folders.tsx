import { Action, ActionPanel, Form, LocalStorage, Toast, showToast } from "@raycast/api";
import { existsSync, statSync } from "fs";
import { useEffect, useState } from "react";

const CLIP_FOLDERS_KEY = "clip-folders";

type Values = {
  folder: string;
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
    const normalized = updatedFolders.join("\n");
    await LocalStorage.setItem(CLIP_FOLDERS_KEY, normalized);
    setStoredFolders(updatedFolders);
    setFormKey((current) => current + 1);
    await showToast({
      style: Toast.Style.Success,
      title: "Folder added",
      message: `${updatedFolders.length} folder(s) configured`,
    });
  }

  return (
    <Form
      key={formKey}
      isLoading={isLoading}
      actions={
        <ActionPanel>
          <Action.SubmitForm title="Add Folder Path" onSubmit={handleSubmit} />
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
