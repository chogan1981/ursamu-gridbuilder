/**
 * Recursive JSON loader for grid room data files.
 *
 * Walks a directory tree and returns parsed GridRoom objects from
 * every .json file it finds.
 */

import * as dpath from "@std/path";

// ---- Types ----

export interface GridExit {
  key: string;
  destination: string;
  hidden?: Record<string, string>;
}

export interface GridRoom {
  key: string;
  area: string;
  desc: string;
  display_name?: string;
  unfindable?: boolean;
  locations?: GridExit[];
  directions?: GridExit[];
  exits?: GridExit[];
}

// ---- Evennia -> UrsaMU color code translation ----

const EVENNIA_COLOR_MAP: Record<string, string> = {
  "|r": "%cr", "|R": "%cR",
  "|g": "%cg", "|G": "%cG",
  "|y": "%cy", "|Y": "%cY",
  "|b": "%cb", "|B": "%cB",
  "|m": "%cm", "|M": "%cM",
  "|c": "%cc", "|C": "%cC",
  "|w": "%cw", "|W": "%cW",
  "|x": "%cx", "|X": "%cX",
  "|n": "%cn",
  "|h": "%ch",
  "|/": "\n",
  "|-": "%t",
};

const LINE_WIDTH = 78;

/**
 * Center a line of text within LINE_WIDTH, padding with spaces.
 * Strips color codes when measuring length so alignment is correct.
 */
function centerText(text: string): string {
  // Strip ANSI-style codes (%cx, %cn, %ch, %ct) for length measurement
  const stripped = text.replace(/%c[rRgGyYbBmMcCwWxXnh]|%cn|%ch|%ct/g, "");
  const pad = Math.max(0, Math.floor((LINE_WIDTH - stripped.length) / 2));
  return " ".repeat(pad) + text;
}

function convertEvenniaColors(text: string): string {
  // Step 1: Replace |x color codes with %cx equivalents
  let result = text.replace(/\|[rRgGyYbBmMcCwWxXnh/\-]/g, (match) => {
    return EVENNIA_COLOR_MAP[match] || match;
  });

  // Step 2: Convert <center>...</center> to centered text
  result = result.replace(/<center>([\s\S]*?)<\/center>/gi, (_match, content) => {
    // Center each line individually
    return content
      .split("\n")
      .map((line: string) => centerText(line.trim()))
      .join("\n");
  });

  return result;
}

// ---- Loader ----

/**
 * Recursively walk `dir` and parse every .json file as a GridRoom.
 * Returns an array of rooms and an array of warning strings.
 */
export async function loadGridFiles(
  dir: string,
): Promise<{ rooms: GridRoom[]; warnings: string[] }> {
  const rooms: GridRoom[] = [];
  const warnings: string[] = [];
  const seenKeys = new Map<string, string>(); // normalized key -> file path

  async function walk(current: string, areaFallback: string) {
    let entries: Deno.DirEntry[];
    try {
      entries = [];
      for await (const e of Deno.readDir(current)) entries.push(e);
    } catch {
      warnings.push(`Cannot read directory: ${current}`);
      return;
    }

    // Sort for deterministic order
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = dpath.join(current, entry.name);

      if (entry.isDirectory) {
        // Derive area name from folder (snake_case -> Title Case)
        const area = entry.name
          .replace(/_/g, " ")
          .replace(/-/g, " ")
          .replace(/\b\w/g, (c) => c.toUpperCase());
        await walk(fullPath, area);
        continue;
      }

      if (!entry.isFile || !entry.name.endsWith(".json")) continue;

      try {
        const raw = await Deno.readTextFile(fullPath);
        const data = JSON.parse(raw) as Record<string, unknown>;

        const room: GridRoom = {
          key: String(data.key || ""),
          area: String(data.area || areaFallback),
          desc: convertEvenniaColors(String(data.desc || "").replace(/^\n+/, "")).replace(/\t/g, "        ").replace(/%t/g, "        "),
        };

        if (!room.key) {
          warnings.push(`Missing "key" in ${fullPath}`);
          continue;
        }

        // Bug 11: detect duplicate keys across files
        const normKey = room.key.trim().toLowerCase().replace(/\s+/g, " ");
        const priorFile = seenKeys.get(normKey);
        if (priorFile) {
          warnings.push(`Duplicate room key "${room.key}" in ${fullPath} (first seen in ${priorFile})`);
          continue;
        }
        seenKeys.set(normKey, fullPath);

        if (data.display_name) room.display_name = String(data.display_name);
        if (data.unfindable) room.unfindable = true;

        for (const exitType of ["locations", "directions", "exits"] as const) {
          const list = data[exitType] as Array<Record<string, unknown>> | undefined;
          if (Array.isArray(list) && list.length > 0) {
            room[exitType] = list
              .filter((ex) => ex.key && ex.destination)
              .map((ex) => {
                const ge: GridExit = {
                  key: String(ex.key),
                  destination: String(ex.destination),
                };
                if (ex.hidden && typeof ex.hidden === "object" && !Array.isArray(ex.hidden)) {
                  ge.hidden = ex.hidden as Record<string, string>;
                }
                return ge;
              });
          }
        }

        rooms.push(room);
      } catch (e) {
        warnings.push(`Error parsing ${fullPath}: ${(e as Error).message}`);
      }
    }
  }

  await walk(dir, "General");
  return { rooms, warnings };
}
