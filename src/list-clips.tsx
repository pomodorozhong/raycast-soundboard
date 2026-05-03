import {
  Action,
  ActionPanel,
  Clipboard,
  confirmAlert,
  getPreferenceValues,
  Grid,
  Icon,
  List,
  LocalStorage,
  Toast,
  showToast,
} from "@raycast/api";
import { execFile, spawn } from "child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { basename, extname, join } from "path";
import { useEffect, useMemo, useState } from "react";
import { promisify } from "util";

const CLIP_FOLDERS_KEY = "clip-folders";
const CLIP_PLAY_COUNTS_KEY = "clip-play-counts";
const RELAY_PID_KEY = "mic-relay-pid";
const RELAY_ORIGINAL_OUTPUT_KEY = "mic-relay-original-output";
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav"]);
const VIRTUAL_DEVICE_HINTS = ["blackhole", "loopback", "soundflower", "vb-cable", "background music"];

/** Shown in toasts / thrown errors when setup is wrong (single line). */
const BLACKHOLE_SETUP_HINT =
  "BlackHole: brew install blackhole-2ch, or https://existential.audio/blackhole/, run the pkg, allow the system audio driver if prompted, System Settings - Sound - Output must list BlackHole 2ch, set this extension preference to exactly BlackHole 2ch, meeting app mic to BlackHole 2ch, quit and reopen Raycast.";

/** Full steps for the install confirmation dialog. */
const BLACKHOLE_GUIDE_ALERT = `BlackHole adds a virtual output so macOS can route sound into apps that use a microphone.

1) Install (pick one):
   • Terminal: brew install blackhole-2ch
   • Or download: https://existential.audio/blackhole/

2) Open the installer and finish all steps. If macOS blocks the driver, go to System Settings → Privacy & Security and allow it, then retry.

3) System Settings → Sound → Output — confirm “BlackHole 2ch” appears.

4) Raycast → List Clips preferences → Virtual Mic Device Name = exactly BlackHole 2ch

5) Zoom / Meet / etc. → Microphone = BlackHole 2ch

6) Quit and reopen Raycast so SwitchAudioSource sees the new device.`;

/** When BlackHole is installed but CoreAudio still hides it from SwitchAudioSource. */
const BLACKHOLE_NOT_VISIBLE_GUIDE = `This usually means the BlackHole driver is not loaded yet (not a Raycast bug).

Try in order:

1) Restart your Mac — virtual audio drivers often need a full reboot before they appear.

2) System Settings → Privacy & Security — if you see a blocked system extension from Existential Audio Inc. (or similar), click Allow, then restart again.

3) Open Audio MIDI Setup (Spotlight). If "BlackHole 2ch" is missing there, the driver is not installed. Reinstall from https://existential.audio/blackhole/ using the official .pkg and complete every installer step.

4) If you used Homebrew and the device never appears: run the cask so Apple’s installer runs (then reboot):
   brew install --cask blackhole-2ch
   Plain "brew install blackhole-2ch" may not run the same driver installer on your setup.

5) System Settings → Sound → Output — confirm "BlackHole 2ch" is listed. Until it appears here, this extension cannot select it.

6) Quit Raycast completely (Cmd+Q) and reopen after the device shows in Sound.`;

type ClipFile = {
  name: string;
  path: string;
  folder: string;
  configuredFolder: string;
  title?: string;
  description?: string;
};

type SoundboardMetadata = {
  clipFileName: string;
  title: string;
  description?: string;
};

type SoundboardMetadataReadResult = {
  metadataByFileName: Map<string, SoundboardMetadata>;
  warning?: string;
};

type Preferences = {
  virtualMicDeviceName?: string;
};

type SortOption = "title-asc" | "title-desc" | "file-asc" | "file-desc" | "folder-asc" | "frequency-desc";
type LayoutOption = "list" | "grid";

const execFileAsync = promisify(execFile);

export default function Command() {
  const [clips, setClips] = useState<ClipFile[]>([]);
  const [sortOption, setSortOption] = useState<SortOption>("title-asc");
  const [layoutOption, setLayoutOption] = useState<LayoutOption>("list");
  const [clipPlayCounts, setClipPlayCounts] = useState<Record<string, number>>({});
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const [inputDevices, setInputDevices] = useState<string[]>([]);
  const [relayRunning, setRelayRunning] = useState(false);
  const preferences = getPreferenceValues<Preferences>();

  useEffect(() => {
    void loadClipPlayCounts();
    void loadClips();
    void refreshRelayState();
  }, []);

  async function loadClips() {
    setIsLoading(true);
    setErrorMessage(undefined);

    try {
      const stored = await LocalStorage.getItem<string>(CLIP_FOLDERS_KEY);
      const folders = parseFolders(stored ?? "");
      const metadataWarnings: string[] = [];

      if (folders.length === 0) {
        setClips([]);
        return;
      }

      const allClips = folders.flatMap((folder) => {
        const { metadataByFileName, warning } = readSoundboardMetadataByFileName(folder);
        if (warning) {
          metadataWarnings.push(warning);
        }
        return readAudioFiles(folder, folder, metadataByFileName);
      });
      const uniqueByPath = new Map(allClips.map((clip) => [clip.path, clip]));
      setClips(Array.from(uniqueByPath.values()));

      if (metadataWarnings.length > 0) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Some .soundboard.json files are malformed",
          message: metadataWarnings.join(" | "),
        });
      }
    } catch {
      setErrorMessage("Could not load clip folders.");
    } finally {
      setIsLoading(false);
    }
  }

  async function loadClipPlayCounts() {
    const stored = await LocalStorage.getItem<string>(CLIP_PLAY_COUNTS_KEY);
    if (!stored) {
      setClipPlayCounts({});
      return;
    }

    try {
      const parsed: unknown = JSON.parse(stored);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setClipPlayCounts({});
        return;
      }

      const normalized = Object.fromEntries(
        Object.entries(parsed).map(([path, count]) => [path, typeof count === "number" ? Math.max(0, count) : 0]),
      );
      setClipPlayCounts(normalized);
    } catch {
      setClipPlayCounts({});
    }
  }

  async function incrementClipPlayCount(clipPath: string) {
    setClipPlayCounts((current) => {
      const nextCount = (current[clipPath] ?? 0) + 1;
      const updated = { ...current, [clipPath]: nextCount };
      void LocalStorage.setItem(CLIP_PLAY_COUNTS_KEY, JSON.stringify(updated));
      return updated;
    });
  }

  async function handlePlayClip(clipPath: string) {
    await playThroughVirtualMic(clipPath, preferences.virtualMicDeviceName);
    await incrementClipPlayCount(clipPath);
  }

  const sortedClips = useMemo(() => {
    return [...clips].sort((a, b) => compareClips(a, b, sortOption, clipPlayCounts));
  }, [clips, sortOption, clipPlayCounts]);

  const layoutActions = (
    <>
      <Action
        title="View as List"
        icon={Icon.List}
        shortcut={{ modifiers: ["cmd", "shift"], key: "l" }}
        onAction={() => setLayoutOption("list")}
      />
      <Action
        title="View as Grid"
        icon={Icon.AppWindowGrid2x2}
        shortcut={{ modifiers: ["cmd", "shift"], key: "g" }}
        onAction={() => setLayoutOption("grid")}
      />
    </>
  );

  async function refreshRelayState() {
    const pidRaw = await LocalStorage.getItem<string>(RELAY_PID_KEY);
    const pid = Number(pidRaw ?? "");
    if (!Number.isNaN(pid) && pid > 0 && isProcessRunning(pid)) {
      setRelayRunning(true);
    } else {
      setRelayRunning(false);
      await clearRelayState();
    }

    const switchAudioSourceBinary = await resolveSwitchAudioSourceBinary();
    if (!switchAudioSourceBinary) {
      setInputDevices([]);
      return;
    }

    try {
      const devices = await listInputDevices(switchAudioSourceBinary);
      setInputDevices(devices);
    } catch {
      setInputDevices([]);
    }
  }

  if (layoutOption === "grid") {
    return (
      <Grid
        isLoading={isLoading}
        searchBarPlaceholder="Search clips..."
        searchBarAccessory={
          <Grid.Dropdown tooltip="Sort Clips" storeValue onChange={(value) => setSortOption(value as SortOption)}>
            <Grid.Dropdown.Item title="Title (A-Z)" value="title-asc" />
            <Grid.Dropdown.Item title="Title (Z-A)" value="title-desc" />
            <Grid.Dropdown.Item title="File Name (A-Z)" value="file-asc" />
            <Grid.Dropdown.Item title="File Name (Z-A)" value="file-desc" />
            <Grid.Dropdown.Item title="Folder (A-Z)" value="folder-asc" />
            <Grid.Dropdown.Item title="Frequency (Most Played)" value="frequency-desc" />
          </Grid.Dropdown>
        }
        actions={
          <ActionPanel>
            <Action
              title={relayRunning ? "Mic Relay Running" : "Start Mic Relay"}
              icon={Icon.Microphone}
              shortcut={{ modifiers: ["cmd"], key: "r" }}
              onAction={async () => {
                await startRealMicRelay(preferences.virtualMicDeviceName);
                await refreshRelayState();
              }}
            />
            <ActionPanel.Submenu title="Relay Real Mic to Virtual Mic" icon={Icon.Microphone}>
              <Action
                title={relayRunning ? "Relay Running (Current Input)" : "Start Relay (Current Input)"}
                icon={Icon.Play}
                onAction={async () => {
                  await startRealMicRelay(preferences.virtualMicDeviceName);
                  await refreshRelayState();
                }}
              />
              {inputDevices.map((inputDeviceName) => (
                <Action
                  key={inputDeviceName}
                  title={`Start Relay (${inputDeviceName})`}
                  icon={Icon.Microphone}
                  onAction={async () => {
                    await startRealMicRelay(preferences.virtualMicDeviceName, inputDeviceName);
                    await refreshRelayState();
                  }}
                />
              ))}
              <Action
                title="Stop Relay"
                icon={Icon.Stop}
                onAction={async () => {
                  await stopRealMicRelay();
                  await refreshRelayState();
                }}
              />
            </ActionPanel.Submenu>
            <Action
              title="Reinitialize Virtual Mic"
              icon={Icon.RotateClockwise}
              onAction={() => reinitializeVirtualMic(preferences.virtualMicDeviceName)}
            />
            {layoutActions}
            <Action title="Refresh Clips" icon={Icon.ArrowClockwise} onAction={loadClips} />
          </ActionPanel>
        }
      >
        {errorMessage ? <Grid.EmptyView title="Error" description={errorMessage} /> : null}
        {!errorMessage && clips.length === 0 ? (
          <Grid.EmptyView title="No Clips Found" description="Add folders in Manage Clip Folders first." />
        ) : null}
        {sortedClips.map((clip) => (
          <Grid.Item
            key={clip.path}
            content={{ source: Icon.Music }}
            title={clip.title ?? clip.name}
            subtitle={clip.description ?? clip.folder}
            actions={
              <ActionPanel>
                <Action
                  title="Play Through Virtual Mic"
                  icon={Icon.Microphone}
                  onAction={() => handlePlayClip(clip.path)}
                />
                <Action
                  title={relayRunning ? "Mic Relay Running" : "Start Mic Relay"}
                  icon={Icon.Microphone}
                  shortcut={{ modifiers: ["cmd"], key: "r" }}
                  onAction={async () => {
                    await startRealMicRelay(preferences.virtualMicDeviceName);
                    await refreshRelayState();
                  }}
                />
                <ActionPanel.Submenu title="Relay Real Mic to Virtual Mic" icon={Icon.Microphone}>
                  <Action
                    title={relayRunning ? "Relay Running (Current Input)" : "Start Relay (Current Input)"}
                    icon={Icon.Play}
                    onAction={async () => {
                      await startRealMicRelay(preferences.virtualMicDeviceName);
                      await refreshRelayState();
                    }}
                  />
                  {inputDevices.map((inputDeviceName) => (
                    <Action
                      key={inputDeviceName}
                      title={`Start Relay (${inputDeviceName})`}
                      icon={Icon.Microphone}
                      onAction={async () => {
                        await startRealMicRelay(preferences.virtualMicDeviceName, inputDeviceName);
                        await refreshRelayState();
                      }}
                    />
                  ))}
                  <Action
                    title="Stop Relay"
                    icon={Icon.Stop}
                    onAction={async () => {
                      await stopRealMicRelay();
                      await refreshRelayState();
                    }}
                  />
                </ActionPanel.Submenu>
                <Action
                  title="Reinitialize Virtual Mic"
                  icon={Icon.RotateClockwise}
                  onAction={() => reinitializeVirtualMic(preferences.virtualMicDeviceName)}
                />
                {layoutActions}
                <Action.CopyToClipboard title="Copy File Path" content={clip.path} />
                <Action.OpenWith path={clip.path} />
                <Action title="Refresh Clips" icon={Icon.ArrowClockwise} onAction={loadClips} />
              </ActionPanel>
            }
          />
        ))}
      </Grid>
    );
  }

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Search clips..."
      searchBarAccessory={
        <List.Dropdown tooltip="Sort Clips" storeValue onChange={(value) => setSortOption(value as SortOption)}>
          <List.Dropdown.Item title="Title (A-Z)" value="title-asc" />
          <List.Dropdown.Item title="Title (Z-A)" value="title-desc" />
          <List.Dropdown.Item title="File Name (A-Z)" value="file-asc" />
          <List.Dropdown.Item title="File Name (Z-A)" value="file-desc" />
          <List.Dropdown.Item title="Folder (A-Z)" value="folder-asc" />
          <List.Dropdown.Item title="Frequency (Most Played)" value="frequency-desc" />
        </List.Dropdown>
      }
      actions={
        <ActionPanel>
          <Action
            title={relayRunning ? "Mic Relay Running" : "Start Mic Relay"}
            icon={Icon.Microphone}
            shortcut={{ modifiers: ["cmd"], key: "r" }}
            onAction={async () => {
              await startRealMicRelay(preferences.virtualMicDeviceName);
              await refreshRelayState();
            }}
          />
          <ActionPanel.Submenu title="Relay Real Mic to Virtual Mic" icon={Icon.Microphone}>
            <Action
              title={relayRunning ? "Relay Running (Current Input)" : "Start Relay (Current Input)"}
              icon={Icon.Play}
              onAction={async () => {
                await startRealMicRelay(preferences.virtualMicDeviceName);
                await refreshRelayState();
              }}
            />
            {inputDevices.map((inputDeviceName) => (
              <Action
                key={inputDeviceName}
                title={`Start Relay (${inputDeviceName})`}
                icon={Icon.Microphone}
                onAction={async () => {
                  await startRealMicRelay(preferences.virtualMicDeviceName, inputDeviceName);
                  await refreshRelayState();
                }}
              />
            ))}
            <Action
              title="Stop Relay"
              icon={Icon.Stop}
              onAction={async () => {
                await stopRealMicRelay();
                await refreshRelayState();
              }}
            />
          </ActionPanel.Submenu>
          <Action
            title="Reinitialize Virtual Mic"
            icon={Icon.RotateClockwise}
            onAction={() => reinitializeVirtualMic(preferences.virtualMicDeviceName)}
          />
          {layoutActions}
          <Action title="Refresh Clips" icon={Icon.ArrowClockwise} onAction={loadClips} />
        </ActionPanel>
      }
    >
      {errorMessage ? <List.EmptyView title="Error" description={errorMessage} /> : null}

      {!errorMessage && clips.length === 0 ? (
        <List.EmptyView title="No Clips Found" description="Add folders in Manage Clip Folders first." />
      ) : null}

      {sortedClips.map((clip) => (
        <List.Item
          key={clip.path}
          icon={Icon.Music}
          title={clip.title ?? clip.name}
          accessories={clip.description ? [{ text: clip.description }] : undefined}
          subtitle={clip.folder}
          actions={
            <ActionPanel>
              <Action
                title="Play Through Virtual Mic"
                icon={Icon.Microphone}
                onAction={() => handlePlayClip(clip.path)}
              />
              <Action
                title={relayRunning ? "Mic Relay Running" : "Start Mic Relay"}
                icon={Icon.Microphone}
                shortcut={{ modifiers: ["cmd"], key: "r" }}
                onAction={async () => {
                  await startRealMicRelay(preferences.virtualMicDeviceName);
                  await refreshRelayState();
                }}
              />
              <ActionPanel.Submenu title="Relay Real Mic to Virtual Mic" icon={Icon.Microphone}>
                <Action
                  title={relayRunning ? "Relay Running (Current Input)" : "Start Relay (Current Input)"}
                  icon={Icon.Play}
                  onAction={async () => {
                    await startRealMicRelay(preferences.virtualMicDeviceName);
                    await refreshRelayState();
                  }}
                />
                {inputDevices.map((inputDeviceName) => (
                  <Action
                    key={inputDeviceName}
                    title={`Start Relay (${inputDeviceName})`}
                    icon={Icon.Microphone}
                    onAction={async () => {
                      await startRealMicRelay(preferences.virtualMicDeviceName, inputDeviceName);
                      await refreshRelayState();
                    }}
                  />
                ))}
                <Action
                  title="Stop Relay"
                  icon={Icon.Stop}
                  onAction={async () => {
                    await stopRealMicRelay();
                    await refreshRelayState();
                  }}
                />
              </ActionPanel.Submenu>
              <Action
                title="Reinitialize Virtual Mic"
                icon={Icon.RotateClockwise}
                onAction={() => reinitializeVirtualMic(preferences.virtualMicDeviceName)}
              />
              {layoutActions}
              <Action.ToggleQuickLook title="Play Sound" icon={Icon.Play} />
              <Action.CopyToClipboard title="Copy File Path" content={clip.path} />
              <Action.OpenWith path={clip.path} />
              <Action title="Refresh Clips" icon={Icon.ArrowClockwise} onAction={loadClips} />
            </ActionPanel>
          }
          quickLook={{ path: clip.path }}
        />
      ))}
    </List>
  );
}

async function showDetailedError(title: string, body: string) {
  await confirmAlert({
    title,
    message: body,
    primaryAction: { title: "OK" },
    dismissAction: {
      title: "Copy details",
      onAction: () => {
        void Clipboard.copy(body);
      },
    },
  });
}

async function playThroughVirtualMic(filePath: string, virtualMicDeviceName?: string) {
  const deviceName = (virtualMicDeviceName ?? "").trim();
  if (!deviceName) {
    await showDetailedError(
      "Set virtual mic device name",
      "Open List Clips extension preferences and set Virtual Mic Device Name (e.g. BlackHole 2ch).",
    );
    return;
  }

  const toast = await showToast({
    style: Toast.Style.Animated,
    title: "Playing through virtual mic...",
  });

  const ffmpegBinary = await resolveBinary(["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"], "ffmpeg");
  if (!ffmpegBinary) {
    await toast.hide();
    await showDetailedError(
      "ffmpeg not installed",
      "Direct virtual mic playback requires ffmpeg so system output is not interrupted.\n\nInstall:\n- brew install ffmpeg",
    );
    return;
  }

  try {
    const { targetDeviceIndex, targetDeviceName } = await resolveTargetAudioToolboxDevice(ffmpegBinary, deviceName);
    await Promise.all([
      playAudioFileToAudioToolboxDevice(filePath, ffmpegBinary, targetDeviceIndex),
      playAudioFileToSystemOutput(filePath),
    ]);
    toast.style = Toast.Style.Success;
    toast.title = "Playback finished";
    toast.message = `Sent to ${targetDeviceName} and played locally`;
  } catch (error) {
    await toast.hide();
    await showDetailedError("Virtual mic playback failed", getErrorMessage(error));
  }
}

async function reinitializeVirtualMic(virtualMicDeviceName?: string) {
  const deviceName = (virtualMicDeviceName ?? "").trim();
  if (!deviceName) {
    await showDetailedError(
      "Set virtual mic device name",
      `Open List Clips extension preferences and set Virtual Mic Device Name (e.g. BlackHole 2ch).\n\n${BLACKHOLE_SETUP_HINT}`,
    );
    return;
  }

  const switchAudioSourceBinary = await resolveSwitchAudioSourceBinary();
  if (!switchAudioSourceBinary) {
    await showDetailedError(
      "SwitchAudioSource not installed",
      "Install switchaudio-osx, then quit and reopen Raycast so PATH updates.\n\nTerminal:\nbrew install switchaudio-osx",
    );
    return;
  }

  let outputs = await listOutputDevices(switchAudioSourceBinary);

  if (!hasVirtualAudioOutput(outputs)) {
    const shouldInstall = await confirmAlert({
      title: "Install BlackHole?",
      message: `${BLACKHOLE_GUIDE_ALERT}\n\nNo virtual output (e.g. BlackHole) was found. Install BlackHole 2ch with Homebrew now? (Requires network.)`,
      primaryAction: { title: "Install via Homebrew" },
      dismissAction: { title: "Cancel" },
    });

    if (!shouldInstall) {
      const lists = await describeDeviceListsForError(switchAudioSourceBinary);
      await showDetailedError(
        "Virtual mic init failed",
        `No virtual output detected.\n\n${BLACKHOLE_NOT_VISIBLE_GUIDE}\n\n${lists}\n\n${BLACKHOLE_SETUP_HINT}`,
      );
      return;
    }

    const installToast = await showToast({
      style: Toast.Style.Animated,
      title: "Installing BlackHole...",
    });

    try {
      await installBlackHoleViaHomebrew();
      installToast.style = Toast.Style.Success;
      installToast.title = "Homebrew finished";
      installToast.message =
        "Complete any installer prompts, allow the driver in Privacy & Security, restart Mac if BlackHole still missing, then quit and reopen Raycast.";
    } catch (error) {
      await installToast.hide();
      await showDetailedError("BlackHole install failed", `${getErrorMessage(error)}\n\n${BLACKHOLE_SETUP_HINT}`);
      return;
    }

    outputs = await listOutputDevices(switchAudioSourceBinary);
    if (!hasVirtualAudioOutput(outputs)) {
      const lists = await describeDeviceListsForError(switchAudioSourceBinary);
      await showDetailedError(
        "BlackHole not visible yet",
        `SwitchAudioSource still does not list BlackHole as an output. macOS has not loaded the driver (or the installer did not finish).\n\n${BLACKHOLE_NOT_VISIBLE_GUIDE}\n\n${lists}\n\n${BLACKHOLE_SETUP_HINT}`,
      );
      return;
    }
  }

  const toast = await showToast({
    style: Toast.Style.Animated,
    title: "Reinitializing virtual mic...",
  });

  let originalOutput = "";

  try {
    const { targetDeviceName, usedFallback } = await resolveTargetOutputDeviceName(switchAudioSourceBinary, deviceName);

    originalOutput = (await runCommand(switchAudioSourceBinary, ["-c", "-t", "output"])).trim();
    await runCommand(switchAudioSourceBinary, ["-s", targetDeviceName, "-t", "output"]);
    await runCommand(switchAudioSourceBinary, ["-s", originalOutput, "-t", "output"]);

    toast.style = Toast.Style.Success;
    toast.title = "Virtual mic reinitialized";
    toast.message = usedFallback ? `Detected: ${targetDeviceName} (update preference)` : targetDeviceName;
  } catch (error) {
    await toast.hide();
    await showDetailedError("Virtual mic init failed", getErrorMessage(error));
  }
}

async function resolveSwitchAudioSourceBinary() {
  const candidates = [
    "/opt/homebrew/bin/SwitchAudioSource",
    "/usr/local/bin/SwitchAudioSource",
    "/opt/homebrew/bin/switchaudiosource",
    "/usr/local/bin/switchaudiosource",
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const discovered = (await runCommand("which", ["SwitchAudioSource"])).trim();
    if (discovered) {
      return discovered;
    }
  } catch {
    // Fall through and return undefined.
  }

  return undefined;
}

async function resolveTargetOutputDeviceName(switchAudioSourceBinary: string, preferredDeviceName: string) {
  const outputs = await listOutputDevices(switchAudioSourceBinary);

  const exact = outputs.find((name) => name === preferredDeviceName);
  if (exact) {
    return { targetDeviceName: exact, usedFallback: false };
  }

  const preferredLower = preferredDeviceName.toLowerCase();
  const caseInsensitive = outputs.find((name) => name.toLowerCase() === preferredLower);
  if (caseInsensitive) {
    return { targetDeviceName: caseInsensitive, usedFallback: true };
  }

  const containsPreferred = outputs.find((name) => name.toLowerCase().includes(preferredLower));
  if (containsPreferred) {
    return { targetDeviceName: containsPreferred, usedFallback: true };
  }

  const hintedVirtual = outputs.find((name) => {
    const lower = name.toLowerCase();
    return VIRTUAL_DEVICE_HINTS.some((hint) => lower.includes(hint));
  });
  if (hintedVirtual) {
    return { targetDeviceName: hintedVirtual, usedFallback: true };
  }

  const inputs = await listInputDevices(switchAudioSourceBinary);
  const matchesInput = inputs.some((name) => name.toLowerCase() === preferredLower);

  if (matchesInput) {
    throw new Error(
      `Output device not found: ${preferredDeviceName}. It exists as an input device, but this command requires an output device. ${BLACKHOLE_SETUP_HINT}`,
    );
  }

  const availableOutputs = outputs.join(", ");
  const hasNoVirtualDriver = !outputs.some((name) => {
    const lower = name.toLowerCase();
    return VIRTUAL_DEVICE_HINTS.some((hint) => lower.includes(hint));
  });

  if (outputs.length > 0 && hasNoVirtualDriver) {
    throw new Error(
      `No virtual audio output on this Mac. “${preferredDeviceName}” is not a system output device. Current outputs: ${availableOutputs}. ${BLACKHOLE_SETUP_HINT}`,
    );
  }

  throw new Error(
    outputs.length > 0
      ? `Output device not found: ${preferredDeviceName}. Available outputs: ${availableOutputs}. ${BLACKHOLE_SETUP_HINT}`
      : `Output device not found: ${preferredDeviceName}. No output devices were returned by SwitchAudioSource. ${BLACKHOLE_SETUP_HINT}`,
  );
}

function hasVirtualAudioOutput(outputs: string[]) {
  return outputs.some((name) => {
    const lower = name.toLowerCase();
    return VIRTUAL_DEVICE_HINTS.some((hint) => lower.includes(hint));
  });
}

async function resolveBrewBinary() {
  const candidates = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const discovered = (await runCommand("which", ["brew"])).trim();
    if (discovered) {
      return discovered;
    }
  } catch {
    // Fall through.
  }

  return undefined;
}

async function installBlackHoleViaHomebrew() {
  const brew = await resolveBrewBinary();
  if (!brew) {
    throw new Error(
      "Homebrew not found. Install from https://brew.sh or use the pkg from https://existential.audio/blackhole/",
    );
  }

  await execFileAsync(brew, ["install", "blackhole-2ch"], {
    timeout: 600_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function listOutputDevices(switchAudioSourceBinary: string) {
  const outputsRaw = await runCommand(switchAudioSourceBinary, ["-a", "-t", "output"]);
  return outputsRaw
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function listInputDevices(switchAudioSourceBinary: string) {
  const inputsRaw = await runCommand(switchAudioSourceBinary, ["-a", "-t", "input"]);
  return inputsRaw
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function describeDeviceListsForError(switchAudioSourceBinary: string) {
  try {
    const outputs = await listOutputDevices(switchAudioSourceBinary);
    const inputs = await listInputDevices(switchAudioSourceBinary);
    const blackholeOutputs = outputs.filter((name) => name.toLowerCase().includes("blackhole"));
    const blackholeInputs = inputs.filter((name) => name.toLowerCase().includes("blackhole"));

    let note = "";
    if (blackholeInputs.length > 0 && blackholeOutputs.length === 0) {
      note =
        "\nNote: Something named like BlackHole appears under INPUTS only, not OUTPUTS. The output side is not registered — use reboot, Privacy & Security, or reinstall with the official .pkg / brew cask.\n";
    }

    return `Current OUTPUTS: ${outputs.join(", ") || "(none)"}\nCurrent INPUTS: ${
      inputs.join(", ") || "(none)"
    }${note}`;
  } catch {
    return "Could not list devices (SwitchAudioSource error).";
  }
}

async function runCommand(command: string, args: string[]) {
  const { stdout } = await execFileAsync(command, args);
  return stdout;
}

async function startRealMicRelay(virtualMicDeviceName?: string, preferredInputDeviceName?: string) {
  const existingPidRaw = await LocalStorage.getItem<string>(RELAY_PID_KEY);
  const existingPid = Number(existingPidRaw ?? "");
  if (!Number.isNaN(existingPid) && existingPid > 0 && isProcessRunning(existingPid)) {
    await showToast({
      style: Toast.Style.Success,
      title: "Relay already running",
      message: "Use Stop Relay to end it.",
    });
    return;
  }

  const deviceName = (virtualMicDeviceName ?? "").trim();
  if (!deviceName) {
    await showDetailedError(
      "Set virtual mic device name",
      "Open List Clips extension preferences and set Virtual Mic Device Name (e.g. BlackHole 2ch).",
    );
    return;
  }

  const switchAudioSourceBinary = await resolveSwitchAudioSourceBinary();
  if (!switchAudioSourceBinary) {
    await showDetailedError(
      "SwitchAudioSource not installed",
      "Install switchaudio-osx, then quit and reopen Raycast so PATH updates.\n\nTerminal:\nbrew install switchaudio-osx",
    );
    return;
  }

  const ffplayBinary = await resolveBinary(["/opt/homebrew/bin/ffplay", "/usr/local/bin/ffplay"], "ffplay");
  if (!ffplayBinary) {
    await showDetailedError(
      "ffplay not installed",
      "Real mic relay requires ffplay. Install FFmpeg tools:\n\nbrew install ffmpeg",
    );
    return;
  }

  const toast = await showToast({
    style: Toast.Style.Animated,
    title: "Starting real mic relay...",
  });

  let switched = false;
  let originalOutput = "";

  try {
    const { targetDeviceName } = await resolveTargetOutputDeviceName(switchAudioSourceBinary, deviceName);
    const inputDeviceName =
      preferredInputDeviceName?.trim() || (await runCommand(switchAudioSourceBinary, ["-c", "-t", "input"])).trim();
    if (!inputDeviceName) {
      throw new Error("No input device is currently selected in macOS.");
    }

    originalOutput = (await runCommand(switchAudioSourceBinary, ["-c", "-t", "output"])).trim();
    await runCommand(switchAudioSourceBinary, ["-s", targetDeviceName, "-t", "output"]);
    switched = true;

    const inputIndex = await resolveAvfoundationInputIndex(inputDeviceName);
    const inputSpecifier = inputIndex !== undefined ? `:${inputIndex}` : ":default";
    const child = spawn(
      ffplayBinary,
      [
        "-loglevel",
        "error",
        "-fflags",
        "nobuffer",
        "-flags",
        "low_delay",
        "-f",
        "avfoundation",
        "-i",
        inputSpecifier,
        "-nodisp",
      ],
      { detached: true, stdio: "ignore" },
    );
    child.unref();

    await LocalStorage.setItem(RELAY_PID_KEY, String(child.pid));
    await LocalStorage.setItem(RELAY_ORIGINAL_OUTPUT_KEY, originalOutput);

    toast.style = Toast.Style.Success;
    toast.title = "Mic relay started";
    toast.message = `${inputDeviceName} -> ${targetDeviceName}`;
  } catch (error) {
    if (switched && originalOutput) {
      try {
        await runCommand(switchAudioSourceBinary, ["-s", originalOutput, "-t", "output"]);
      } catch {
        // Ignore restore failures in fallback path.
      }
    }
    await clearRelayState();
    await toast.hide();
    await showDetailedError("Mic relay failed", getErrorMessage(error));
  }
}

async function stopRealMicRelay() {
  const pidRaw = await LocalStorage.getItem<string>(RELAY_PID_KEY);
  const pid = Number(pidRaw ?? "");
  if (Number.isNaN(pid) || pid <= 0) {
    await clearRelayState();
    await showToast({
      style: Toast.Style.Success,
      title: "Relay is not running",
    });
    return;
  }

  if (isProcessRunning(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process may already be gone.
    }
  }

  const switchAudioSourceBinary = await resolveSwitchAudioSourceBinary();
  const originalOutput = (await LocalStorage.getItem<string>(RELAY_ORIGINAL_OUTPUT_KEY)) ?? "";
  if (switchAudioSourceBinary && originalOutput) {
    try {
      await runCommand(switchAudioSourceBinary, ["-s", originalOutput, "-t", "output"]);
    } catch {
      // Ignore restore issues.
    }
  }

  await clearRelayState();
  await showToast({
    style: Toast.Style.Success,
    title: "Mic relay stopped",
  });
}

async function clearRelayState() {
  await LocalStorage.removeItem(RELAY_PID_KEY);
  await LocalStorage.removeItem(RELAY_ORIGINAL_OUTPUT_KEY);
}

function isProcessRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function resolveAvfoundationInputIndex(inputDeviceName: string) {
  const ffmpegBinary = await resolveBinary(["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"], "ffmpeg");
  if (!ffmpegBinary) {
    return undefined;
  }

  const allOutput = await runCommandWithStderr(ffmpegBinary, ["-f", "avfoundation", "-list_devices", "true", "-i", ""]);
  const entries = parseAvfoundationAudioDeviceEntries(allOutput);
  const target = inputDeviceName.trim().toLowerCase();

  const exact = entries.find((entry) => entry.name.toLowerCase() === target);
  if (exact) {
    return exact.index;
  }

  const contains = entries.find((entry) => entry.name.toLowerCase().includes(target));
  if (contains) {
    return contains.index;
  }

  return undefined;
}

async function runCommandWithStderr(command: string, args: string[]) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args);
    return `${stdout}\n${stderr}`;
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string };
    return `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
  }
}

function parseAvfoundationAudioDeviceEntries(output: string) {
  const lines = output.split("\n");
  const entries: Array<{ index: string; name: string }> = [];
  let inAudioSection = false;

  for (const line of lines) {
    if (line.includes("AVFoundation audio devices")) {
      inAudioSection = true;
      continue;
    }

    if (line.includes("AVFoundation video devices")) {
      continue;
    }

    if (!inAudioSection) {
      continue;
    }

    const match = line.match(/\[(\d+)\]\s+(.+)$/);
    if (!match) {
      continue;
    }

    entries.push({
      index: match[1],
      name: match[2].trim(),
    });
  }

  return entries;
}

type AudioToolboxDevice = {
  index: string;
  name: string;
};

async function listAudioToolboxOutputDevices(ffmpegBinary: string): Promise<AudioToolboxDevice[]> {
  const output = await runCommandWithStderr(ffmpegBinary, [
    "-hide_banner",
    "-f",
    "lavfi",
    "-i",
    "anullsrc",
    "-t",
    "0.05",
    "-f",
    "audiotoolbox",
    "-list_devices",
    "true",
    "-audio_device_index",
    "-1",
    "-",
  ]);

  const devices: AudioToolboxDevice[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(/\[(\d+)\]\s+(.+?)(?:,\s+.+)?$/);
    if (!match) {
      continue;
    }
    devices.push({ index: match[1], name: match[2].trim() });
  }

  return devices;
}

async function resolveTargetAudioToolboxDevice(ffmpegBinary: string, preferredDeviceName: string) {
  const outputs = await listAudioToolboxOutputDevices(ffmpegBinary);
  const exact = outputs.find((device) => device.name === preferredDeviceName);
  if (exact) {
    return { targetDeviceIndex: exact.index, targetDeviceName: exact.name };
  }

  const preferredLower = preferredDeviceName.toLowerCase();
  const caseInsensitive = outputs.find((device) => device.name.toLowerCase() === preferredLower);
  if (caseInsensitive) {
    return { targetDeviceIndex: caseInsensitive.index, targetDeviceName: caseInsensitive.name };
  }

  const containsPreferred = outputs.find((device) => device.name.toLowerCase().includes(preferredLower));
  if (containsPreferred) {
    return { targetDeviceIndex: containsPreferred.index, targetDeviceName: containsPreferred.name };
  }

  const hintedVirtual = outputs.find((device) => {
    const lower = device.name.toLowerCase();
    return VIRTUAL_DEVICE_HINTS.some((hint) => lower.includes(hint));
  });
  if (hintedVirtual) {
    return { targetDeviceIndex: hintedVirtual.index, targetDeviceName: hintedVirtual.name };
  }

  const availableOutputs = outputs.map((device) => device.name).join(", ");
  throw new Error(
    outputs.length > 0
      ? `Output device not found: ${preferredDeviceName}. Available outputs: ${availableOutputs}. ${BLACKHOLE_SETUP_HINT}`
      : `Output device not found: ${preferredDeviceName}. No audio outputs were returned by ffmpeg audiotoolbox. ${BLACKHOLE_SETUP_HINT}`,
  );
}

async function playAudioFileToAudioToolboxDevice(filePath: string, ffmpegBinary: string, deviceIndex: string) {
  await runCommandWithStderr(ffmpegBinary, [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-i",
    filePath,
    "-vn",
    "-f",
    "audiotoolbox",
    "-audio_device_index",
    deviceIndex,
    "-",
  ]);
}

async function playAudioFileToSystemOutput(filePath: string) {
  const afplayBinary = await resolveBinary(["/usr/bin/afplay"], "afplay");
  if (!afplayBinary) {
    throw new Error("Local monitoring failed: afplay not available on this Mac.");
  }

  await runCommandWithStderr(afplayBinary, [filePath]);
}

async function resolveBinary(candidates: string[], whichName: string) {
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const discovered = (await runCommand("which", [whichName])).trim();
    if (discovered) {
      return discovered;
    }
  } catch {
    // Fall through.
  }

  return undefined;
}

function getErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }

  return "Unknown error";
}

function parseFolders(value: string) {
  return value
    .split(/\r?\n|,|;/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function compareClips(a: ClipFile, b: ClipFile, sortOption: SortOption, clipPlayCounts: Record<string, number>) {
  const titleA = (a.title ?? a.name).toLowerCase();
  const titleB = (b.title ?? b.name).toLowerCase();
  const fileA = a.name.toLowerCase();
  const fileB = b.name.toLowerCase();
  const folderA = a.folder.toLowerCase();
  const folderB = b.folder.toLowerCase();
  const frequencyA = clipPlayCounts[a.path] ?? 0;
  const frequencyB = clipPlayCounts[b.path] ?? 0;

  switch (sortOption) {
    case "frequency-desc": {
      const byFrequency = frequencyB - frequencyA;
      return byFrequency !== 0 ? byFrequency : titleA.localeCompare(titleB);
    }
    case "title-desc":
      return titleB.localeCompare(titleA);
    case "file-asc":
      return fileA.localeCompare(fileB);
    case "file-desc":
      return fileB.localeCompare(fileA);
    case "folder-asc": {
      const byFolder = folderA.localeCompare(folderB);
      return byFolder !== 0 ? byFolder : titleA.localeCompare(titleB);
    }
    case "title-asc":
    default:
      return titleA.localeCompare(titleB);
  }
}

function readAudioFiles(
  folderPath: string,
  configuredFolder: string,
  metadataByFileName: Map<string, SoundboardMetadata>,
): ClipFile[] {
  const files: ClipFile[] = [];

  try {
    const items = readdirSync(folderPath);

    for (const item of items) {
      const fullPath = join(folderPath, item);
      const stats = statSync(fullPath);

      if (stats.isDirectory()) {
        files.push(...readAudioFiles(fullPath, configuredFolder, metadataByFileName));
        continue;
      }

      if (!stats.isFile()) {
        continue;
      }

      const extension = extname(item).toLowerCase();
      if (!AUDIO_EXTENSIONS.has(extension)) {
        continue;
      }

      const metadata = metadataByFileName.get(item);
      files.push({
        name: basename(item),
        path: fullPath,
        folder: folderPath,
        configuredFolder,
        title: metadata?.title?.trim() || undefined,
        description: metadata?.description?.trim() || undefined,
      });
    }
  } catch {
    return files;
  }

  return files;
}

function readSoundboardMetadataByFileName(folderPath: string): SoundboardMetadataReadResult {
  const metadataPath = join(folderPath, ".soundboard.json");
  if (!existsSync(metadataPath)) {
    return { metadataByFileName: new Map<string, SoundboardMetadata>() };
  }

  try {
    const raw = readFileSync(metadataPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return {
        metadataByFileName: new Map<string, SoundboardMetadata>(),
        warning: `${folderPath}: root must be a JSON array`,
      };
    }

    const entries = parsed
      .filter((item): item is Partial<SoundboardMetadata> => Boolean(item) && typeof item === "object")
      .map((item) => ({
        clipFileName: typeof item.clipFileName === "string" ? item.clipFileName.trim() : "",
        title: typeof item.title === "string" ? item.title.trim() : "",
        description: typeof item.description === "string" ? item.description.trim() : undefined,
      }))
      .filter((item) => item.clipFileName.length > 0 && item.title.length > 0);

    /**
     * Example `.soundboard.json` per configured folder:
     * [
     *   {
     *     "clipFileName": "airhorn.mp3",
     *     "title": "Air Horn",
     *     "description": "Loud horn for dramatic moments"
     *   },
     *   {
     *     "clipFileName": "drumroll.wav",
     *     "title": "Drum Roll"
     *   }
     * ]
     */
    return { metadataByFileName: new Map(entries.map((entry) => [entry.clipFileName, entry])) };
  } catch {
    return {
      metadataByFileName: new Map<string, SoundboardMetadata>(),
      warning: `${folderPath}: invalid JSON`,
    };
  }
}
