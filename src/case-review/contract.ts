import cases from "../../contracts/review.json" with { type: "json" };
import { opinion, optionsFor, type Summary } from "../../contracts/opinion.ts";

export function summaryFrom(value: unknown): Summary | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== "category,quality,signal"
  )
    return;
  const { category, signal, quality } = value as Summary;
  // Always use the trusted record, never forward a request object or its headers.
  return Object.values(cases).find(
    (s) =>
      s.category === category && s.signal === signal && s.quality === quality,
  );
}

export function prompt(summary: Summary) {
  const allowed = optionsFor(summary);
  return [
    "Act as a cautious second reviewer of a possible scam.",
    "Only a coarse local signal is available. Treat any voice or text pattern as experimental.",
    "No URL, message or recording has been provided. Never claim fraud, authenticity or safety.",
    "Choose caution for a meaningful warning, uncertain when evidence is ambiguous, insufficient when input is limited.",
    "Choose official to use an official app, sender to verify independently, call to use a known number, resend for a better sample.",
    'Return one raw JSON object with exactly the two string keys "assessment" and "action". No markdown or commentary.',
    "Allowed assessment values: " +
      allowed.assessments.join(", ") +
      ". Allowed action values: " +
      allowed.actions.join(", ") +
      ".",
    "Observation: " + JSON.stringify(summary),
  ].join("\n");
}

export function parseAnswer(content: unknown, summary: Summary) {
  if (
    typeof content !== "string" ||
    content.length > 256 ||
    (content.match(/"/g) ?? []).length !== 8 ||
    content.includes("\\")
  )
    throw new Error("invalid");
  const parsed = opinion(JSON.parse(content), summary);
  if (!parsed) throw new Error("invalid");
  return parsed;
}

export function parseSummary(raw: string) {
  // Only plain ASCII enums. Reject duplicate keys and escaped payloads.
  if ((raw.match(/"/g) ?? []).length !== 12 || raw.includes("\\")) return;
  try {
    return summaryFrom(JSON.parse(raw));
  } catch {
    return;
  }
}
