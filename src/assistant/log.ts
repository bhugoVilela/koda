/**
 * A small log of the assistant's pipe, for finding out afterwards why a turn
 * stalled: what kind of line went each way and when, never what was said
 * (`traceIn` and `traceOut` in protocol.ts choose the words). Kept at
 * `<data>/assistant/pipe.log`, the one before it at `pipe.1.log`.
 */

/** Where the log goes: Koda's store in the app. */
export interface LogFiles {
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  append(path: string, line: string): Promise<void>;
}

export const LOG_FILE = "assistant/pipe.log";
export const OLD_LOG_FILE = "assistant/pipe.1.log";
/** A full log becomes the old one: at most twice this is kept. */
export const LOG_MAX = 256 * 1024;

/** A function that logs an event with its time. It never throws, and keeps the events' order. */
export function pipeLog(files: LogFiles, max = LOG_MAX, now: () => number = Date.now): (event: string) => void {
  let waiting: string[] = [];
  let writing = false;
  let size: number | null = null;
  const flush = async () => {
    writing = true;
    try {
      while (waiting.length) {
        // What came meanwhile goes in one write.
        const text = waiting.join("\n");
        waiting = [];
        size ??= (await files.read(LOG_FILE))?.length ?? 0;
        if (size && size + text.length > max) {
          await files.write(OLD_LOG_FILE, (await files.read(LOG_FILE)) ?? "");
          await files.write(LOG_FILE, "");
          size = 0;
        }
        await files.append(LOG_FILE, text);
        size += text.length + 1;
      }
    } catch (e) {
      console.warn("assistant: couldn't write its log", e);
    } finally {
      writing = false;
    }
  };
  return (event) => {
    waiting.push(`${new Date(now()).toISOString()} ${event.replace(/\s*\n\s*/g, " ")}`);
    if (!writing) void flush();
  };
}
