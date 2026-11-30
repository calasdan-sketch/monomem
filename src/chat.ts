// One chat window = one chat label, e.g. "claude-code@7f3a". Made when a stdio MCP connection starts, from the app's
// writer name plus 6 random hex digits. It is a CLAIM that tells two windows of the same app apart (so each keeps its own
// "last looked" marker and the feed can say which window wrote). It is not a login: any local program can pick any name.
// The "@" is deliberate: it is a character a change-feed consumer label allows, so the chat label is also its marker name.
import { randomBytes } from "node:crypto";

/** 6 random hex digits (16.7 million values: enough to tell your open windows apart, not a secret). */
export const newChatId = (): string => randomBytes(3).toString("hex");

/** "stdio:claude-code" + "7f3a" -> "claude-code@7f3a"; the plain writer "stdio" -> "stdio@7f3a". */
export function chatLabel(writer: string, id: string = newChatId()): string {
  const app = writer.startsWith("stdio:") ? writer.slice(6) : writer;
  return `${app.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40) || "app"}@${id}`;
}
