// dev-hush - final-reply background adapter.
//
// Pi has no hook for the background of assistant messages, so this wraps the
// render of its component. A final reply is a completed message without tool
// calls; it is drawn on a near-neutral grey just above the user message
// background. Independent of /hush.
import { AssistantMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, colorToOkhsl, okhslColor, visibleWidth } from "@earendil-works/pi-tui";

type AssistantInternals = {
  lastMessage?: { stopReason?: string };
  hasToolCalls: boolean;
  isStreaming: boolean;
};

// Keyed on the prototype so /reload does not wrap render twice.
const ORIGINAL_RENDER = Symbol.for("dev-hush:final-reply-background");
const SATURATION = 0.08;
const LIGHTNESS_LIFT = 0.03;

type Prototype = typeof AssistantMessageComponent.prototype & {
  [ORIGINAL_RENDER]?: (width: number) => string[];
};

type CachedFinalReply = {
  source: string[];
  width: number;
  bg: string;
  lines: string[];
};

let cachedBg: {
  userMessageBg: Theme["colors"]["userMessageBg"];
  appearance: Theme["appearance"];
  colorMode: ReturnType<Theme["getColorMode"]>;
  ansi: string;
} | undefined;

function finalReplyBackground(theme: Theme): string {
  const userMessageBg = theme.colors.userMessageBg;
  const appearance = theme.appearance;
  const colorMode = theme.getColorMode();
  if (
    cachedBg !== undefined &&
    cachedBg.userMessageBg === userMessageBg &&
    cachedBg.appearance === appearance &&
    cachedBg.colorMode === colorMode
  ) {
    return cachedBg.ansi;
  }
  const { h, l } = colorToOkhsl(userMessageBg);
  const lift = appearance === "dark" ? LIGHTNESS_LIFT : -LIGHTNESS_LIFT;
  const ansi = backgroundAnsi(okhslColor(h, SATURATION, l + lift), colorMode);
  cachedBg = { userMessageBg, appearance, colorMode, ansi };
  return ansi;
}

// Pi marks the first and last line of a message with OSC 133 zone markers, and
// its main screen removes them only as a line prefix. Left behind a background
// sequence, 133;A reaches the terminal as a new shell prompt, which ends the
// program status (OSC 7501) the terminal holds. The markers therefore stay in
// front of the background.
const ZONE_MARKERS = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const BG_RESET_RE = /\x1b\[(?:0|49)?m/g;

function withBackground(line: string, width: number, bg: string): string {
  const markers = line.startsWith("\x1b]133;") ? (ZONE_MARKERS.exec(line)?.[0] ?? "") : "";
  const text = markers.length > 0 ? line.slice(markers.length) : line;
  const padCount = width - visibleWidth(text);
  const padded = padCount > 0 ? text + " ".repeat(padCount) : text;
  const painted = padded.includes("\x1b[") ? padded.replace(BG_RESET_RE, `$&${bg}`) : padded;
  return `${markers}${bg}${painted}\x1b[49m`;
}

// currentTheme returns undefined outside a TUI session; those renders stay stock.
export function installFinalReplyBackground(currentTheme: () => Theme | undefined): void {
  const prototype = AssistantMessageComponent?.prototype as Prototype | undefined;
  const original = prototype?.[ORIGINAL_RENDER] ?? prototype?.render;
  if (prototype === undefined || typeof original !== "function") {
    throw new Error("dev-hush requires Pi AssistantMessageComponent.render");
  }
  const cache = new WeakMap<AssistantMessageComponent, CachedFinalReply>();
  prototype[ORIGINAL_RENDER] = original;
  prototype.render = function (this: AssistantMessageComponent, width: number): string[] {
    const lines = original.call(this, width);
    const state = this as unknown as AssistantInternals;
    const isFinal = !state.isStreaming && !state.hasToolCalls && state.lastMessage?.stopReason === "stop";
    const theme = isFinal && lines.length > 0 ? currentTheme() : undefined;
    if (theme === undefined) return lines;

    const bg = finalReplyBackground(theme);
    const cached = cache.get(this);
    if (cached !== undefined && cached.source === lines && cached.width === width && cached.bg === bg) {
      return cached.lines;
    }
    const styled = lines.map((line) => withBackground(line, width, bg));
    cache.set(this, { source: lines, width, bg, lines: styled });
    return styled;
  };
}
