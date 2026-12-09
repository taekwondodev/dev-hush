// Failed agent children come from dev's `details`, never from model-visible content:
// `work` results carry a WorkResult (an inspection holds its run under `run`), outcome
// messages carry their full outcome entries.
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const failedAgents = (items: readonly unknown[]): string[] => {
  let out: string[] | undefined;
  let seen: Set<string> | undefined;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (
      !record(item) ||
      item.kind !== "agent" ||
      item.status !== "failed" ||
      typeof item.id !== "string" ||
      !UUID_RE.test(item.id)
    ) {
      continue;
    }
    if (!out) {
      out = [item.id];
    } else if (out.length === 1) {
      if (out[0] !== item.id) out.push(item.id);
    } else {
      if (!seen) seen = new Set(out);
      if (!seen.has(item.id)) {
        seen.add(item.id);
        out.push(item.id);
      }
    }
  }
  return out ?? [];
};

export function failedDevWorkChildren(details: unknown): string[] {
  if (!record(details)) return [];
  switch (details.kind) {
    case "run":
      return failedAgents([details.run]);
    case "inspection":
      return record(details.inspection) ? failedAgents([details.inspection.run]) : [];
    case "runs":
      return record(details.runs) && Array.isArray(details.runs.records) ? failedAgents(details.runs.records) : [];
    default:
      return [];
  }
}

export function failedDevWorkOutcomeChildren(details: unknown): string[] {
  return record(details) && Array.isArray(details.outcomes) ? failedAgents(details.outcomes) : [];
}

export function hushChildFailureNotice(ids: readonly string[]): string {
  return ids.map((id) => `\x1b[31mChild failed: ${id}. Use /hush to show details.\x1b[39m`).join("\n");
}
