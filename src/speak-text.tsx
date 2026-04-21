import { Action, ActionPanel, Form, getPreferenceValues, showToast, Toast } from "@raycast/api";
import { execFile } from "child_process";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { useState } from "react";
import { promisify } from "util";

type Preferences = {
  virtualMicDeviceName?: string;
};

type FormValues = {
  text?: string;
  voice?: string;
  speed?: string;
};

const VIRTUAL_DEVICE_HINTS = ["blackhole", "loopback", "soundflower", "vb-cable", "background music"];
const BLACKHOLE_SETUP_HINT =
  "BlackHole: brew install blackhole-2ch, or https://existential.audio/blackhole/, run the pkg, allow the system audio driver if prompted, System Settings - Sound - Output must list BlackHole 2ch, set this extension preference to exactly BlackHole 2ch, meeting app mic to BlackHole 2ch, quit and reopen Raycast.";
const execFileAsync = promisify(execFile);
const DEFAULT_SPEECH_RATE = "220";

const SPEECH_RATE_OPTIONS: Array<{ title: string; value: string }> = [
  { title: "0.8x (Slow)", value: "140" },
  { title: "1.0x (Normal)", value: "175" },
  { title: "1.25x (Fast)", value: "220" },
  { title: "1.5x (Faster)", value: "260" },
  { title: "1.75x (Very Fast)", value: "300" },
];

/** When unset, `say` uses an English default that cannot speak Chinese; pick a zh voice instead. */
let cachedChineseVoiceName: string | null | undefined;

export default function Command() {
  const preferences = getPreferenceValues<Preferences>();
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(values: FormValues) {
    const text = (values.text ?? "").trim();
    const voice = (values.voice ?? "").trim();
    const speed = (values.speed ?? DEFAULT_SPEECH_RATE).trim();

    if (!text) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Enter text to speak",
      });
      return;
    }

    setIsSubmitting(true);
    try {
      await speakThroughVirtualMic(text, voice, speed, preferences.virtualMicDeviceName);
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Form
      isLoading={isSubmitting}
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Speak Through Virtual Mic"
            shortcut={{ modifiers: [], key: "return" }}
            onSubmit={handleSubmit}
          />
        </ActionPanel>
      }
    >
      <Form.TextField id="text" title="Text" placeholder="Type what you want to speak..." />
      <Form.TextField
        id="voice"
        title="Voice (Optional)"
        placeholder="e.g. Samantha — leave empty for auto Chinese (Tingting/Meijia)"
      />
      <Form.Dropdown id="speed" title="Speed" defaultValue={DEFAULT_SPEECH_RATE}>
        {SPEECH_RATE_OPTIONS.map((option) => (
          <Form.Dropdown.Item key={option.value} value={option.value} title={option.title} />
        ))}
      </Form.Dropdown>
    </Form>
  );
}

async function speakThroughVirtualMic(text: string, voice: string, speed: string, virtualMicDeviceName?: string) {
  const deviceName = (virtualMicDeviceName ?? "").trim();
  if (!deviceName) {
    throw new Error("Set Virtual Mic Device Name in Speak Text preferences first.");
  }

  const ffmpegBinary = await resolveBinary(["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"], "ffmpeg");
  if (!ffmpegBinary) {
    throw new Error("Install ffmpeg first: brew install ffmpeg");
  }

  const toast = await showToast({
    style: Toast.Style.Animated,
    title: "Speaking through virtual mic...",
  });

  const sayPrefix = await buildSayArgs(text, voice, speed);
  const tempDir = mkdtempSync(join(tmpdir(), "raycast-speak-text-"));
  const tempFilePath = join(tempDir, "speech.aiff");

  try {
    const { targetDeviceIndex, targetDeviceName } = await resolveTargetAudioToolboxDevice(ffmpegBinary, deviceName);
    await runCommand("say", [...sayPrefix, "-o", tempFilePath, text]);
    await Promise.all([
      playAudioFileToAudioToolboxDevice(tempFilePath, ffmpegBinary, targetDeviceIndex),
      playAudioFileToSystemOutput(tempFilePath),
    ]);

    toast.style = Toast.Style.Success;
    toast.title = "Spoken through virtual mic";
    toast.message = `Sent to ${targetDeviceName} and played locally`;
  } catch (error) {
    await toast.hide();
    await showToast({
      style: Toast.Style.Failure,
      title: "TTS failed",
      message: getErrorMessage(error),
    });
    throw error;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

type AudioToolboxDevice = {
  index: string;
  name: string;
};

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

async function runCommand(command: string, args: string[]) {
  const { stdout } = await execFileAsync(command, args);
  return stdout;
}

async function runCommandWithStderr(command: string, args: string[]) {
  const { stdout, stderr } = await execFileAsync(command, args);
  return `${stdout}${stderr}`;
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

/** Han-only (or Han + Latin) text: use Chinese TTS. Skip when Japanese kana or Hangul is present. */
function shouldAutoPickChineseVoice(text: string): boolean {
  if (!/\p{Script=Han}/u.test(text)) {
    return false;
  }
  if (/\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(text)) {
    return false;
  }
  return true;
}

async function buildSayArgs(text: string, explicitVoice: string, speed: string): Promise<string[]> {
  const safeSpeed = /^\d+$/.test(speed) ? speed : DEFAULT_SPEECH_RATE;
  const args: string[] = ["-r", safeSpeed];
  const trimmed = explicitVoice.trim();
  if (trimmed) {
    args.push("-v", trimmed);
    return args;
  }
  if (!shouldAutoPickChineseVoice(text)) {
    return args;
  }
  const zhVoice = await getPreferredChineseVoice();
  if (!zhVoice) {
    throw new Error(
      "Chinese text needs a Chinese system voice. Enable one in System Settings → Accessibility → Spoken Content → System voice, or enter a voice name (e.g. Tingting).",
    );
  }
  args.push("-v", zhVoice);
  return args;
}

async function getPreferredChineseVoice(): Promise<string | null> {
  if (cachedChineseVoiceName !== undefined) {
    return cachedChineseVoiceName;
  }
  const voices = await listChineseVoicesFromSay();
  cachedChineseVoiceName = pickPreferredChineseVoice(voices);
  return cachedChineseVoiceName;
}

type SayChineseVoice = { name: string; locale: string };

async function listChineseVoicesFromSay(): Promise<SayChineseVoice[]> {
  const raw = await runCommand("say", ["-v", "?"]);
  const result: SayChineseVoice[] = [];
  for (const line of raw.split("\n")) {
    const match = line.match(/^(.+?)\s+(zh_CN|zh_TW|zh_HK)\s+#/);
    if (match) {
      result.push({ name: match[1].trim(), locale: match[2] });
    }
  }
  return result;
}

function pickPreferredChineseVoice(voices: SayChineseVoice[]): string | null {
  if (voices.length === 0) {
    return null;
  }
  const byName = new Map(voices.map((v) => [v.name, v] as const));
  for (const preferred of ["Tingting", "Meijia"]) {
    if (byName.has(preferred)) {
      return preferred;
    }
  }
  const zhCN = voices.filter((v) => v.locale === "zh_CN").sort((a, b) => a.name.localeCompare(b.name));
  if (zhCN.length > 0) {
    return zhCN[0].name;
  }
  const zhTW = voices.filter((v) => v.locale === "zh_TW").sort((a, b) => a.name.localeCompare(b.name));
  if (zhTW.length > 0) {
    return zhTW[0].name;
  }
  const zhHK = voices.filter((v) => v.locale === "zh_HK").sort((a, b) => a.name.localeCompare(b.name));
  return zhHK.length > 0 ? zhHK[0].name : null;
}

function getErrorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }
  return "Unknown error";
}
