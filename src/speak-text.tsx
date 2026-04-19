import { Action, ActionPanel, Form, getPreferenceValues, showToast, Toast } from "@raycast/api";
import { execFile } from "child_process";
import { existsSync } from "fs";
import { useState } from "react";
import { promisify } from "util";

type Preferences = {
  virtualMicDeviceName?: string;
};

type FormValues = {
  text?: string;
  voice?: string;
};

const VIRTUAL_DEVICE_HINTS = ["blackhole", "loopback", "soundflower", "vb-cable", "background music"];
const BLACKHOLE_SETUP_HINT =
  "BlackHole: brew install blackhole-2ch, or https://existential.audio/blackhole/, run the pkg, allow the system audio driver if prompted, System Settings - Sound - Output must list BlackHole 2ch, set this extension preference to exactly BlackHole 2ch, meeting app mic to BlackHole 2ch, quit and reopen Raycast.";
const execFileAsync = promisify(execFile);

/** When unset, `say` uses an English default that cannot speak Chinese; pick a zh voice instead. */
let cachedChineseVoiceName: string | null | undefined;

export default function Command() {
  const preferences = getPreferenceValues<Preferences>();
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(values: FormValues) {
    const text = (values.text ?? "").trim();
    const voice = (values.voice ?? "").trim();

    if (!text) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Enter text to speak",
      });
      return;
    }

    setIsSubmitting(true);
    try {
      await speakThroughVirtualMic(text, voice, preferences.virtualMicDeviceName);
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
    </Form>
  );
}

async function speakThroughVirtualMic(text: string, voice: string, virtualMicDeviceName?: string) {
  const deviceName = (virtualMicDeviceName ?? "").trim();
  if (!deviceName) {
    throw new Error("Set Virtual Mic Device Name in Speak Text preferences first.");
  }

  const switchAudioSourceBinary = await resolveSwitchAudioSourceBinary();
  if (!switchAudioSourceBinary) {
    throw new Error("Install switchaudio-osx first: brew install switchaudio-osx");
  }

  const toast = await showToast({
    style: Toast.Style.Animated,
    title: "Speaking through virtual mic...",
  });

  let originalOutput = "";
  let switched = false;

  try {
    const { targetDeviceName } = await resolveTargetOutputDeviceName(switchAudioSourceBinary, deviceName);
    originalOutput = (await runCommand(switchAudioSourceBinary, ["-c", "-t", "output"])).trim();
    await runCommand(switchAudioSourceBinary, ["-s", targetDeviceName, "-t", "output"]);
    switched = true;

    const sayPrefix = await buildSayArgs(text, voice);
    await runCommand("say", [...sayPrefix, text]);

    toast.style = Toast.Style.Success;
    toast.title = "Spoken through virtual mic";
    toast.message = targetDeviceName;
  } catch (error) {
    await toast.hide();
    await showToast({
      style: Toast.Style.Failure,
      title: "TTS failed",
      message: getErrorMessage(error),
    });
    throw error;
  } finally {
    if (switched && originalOutput) {
      try {
        await runCommand(switchAudioSourceBinary, ["-s", originalOutput, "-t", "output"]);
      } catch {
        // Ignore restore failures to keep result visible.
      }
    }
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
    return { targetDeviceName: exact };
  }

  const preferredLower = preferredDeviceName.toLowerCase();
  const caseInsensitive = outputs.find((name) => name.toLowerCase() === preferredLower);
  if (caseInsensitive) {
    return { targetDeviceName: caseInsensitive };
  }

  const containsPreferred = outputs.find((name) => name.toLowerCase().includes(preferredLower));
  if (containsPreferred) {
    return { targetDeviceName: containsPreferred };
  }

  const hintedVirtual = outputs.find((name) => {
    const lower = name.toLowerCase();
    return VIRTUAL_DEVICE_HINTS.some((hint) => lower.includes(hint));
  });
  if (hintedVirtual) {
    return { targetDeviceName: hintedVirtual };
  }

  const availableOutputs = outputs.join(", ");
  throw new Error(
    outputs.length > 0
      ? `Output device not found: ${preferredDeviceName}. Available outputs: ${availableOutputs}. ${BLACKHOLE_SETUP_HINT}`
      : `Output device not found: ${preferredDeviceName}. No output devices were returned by SwitchAudioSource. ${BLACKHOLE_SETUP_HINT}`,
  );
}

async function listOutputDevices(switchAudioSourceBinary: string) {
  const outputsRaw = await runCommand(switchAudioSourceBinary, ["-a", "-t", "output"]);
  return outputsRaw
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function runCommand(command: string, args: string[]) {
  const { stdout } = await execFileAsync(command, args);
  return stdout;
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

async function buildSayArgs(text: string, explicitVoice: string): Promise<string[]> {
  const trimmed = explicitVoice.trim();
  if (trimmed) {
    return ["-v", trimmed];
  }
  if (!shouldAutoPickChineseVoice(text)) {
    return [];
  }
  const zhVoice = await getPreferredChineseVoice();
  if (!zhVoice) {
    throw new Error(
      "Chinese text needs a Chinese system voice. Enable one in System Settings → Accessibility → Spoken Content → System voice, or enter a voice name (e.g. Tingting).",
    );
  }
  return ["-v", zhVoice];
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
