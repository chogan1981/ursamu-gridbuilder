/**
 * Grid builder -- creates and maintains rooms/exits from JSON data files.
 *
 * Staff command: @buildgrid, @buildgrid/apply, @buildgrid/reset, @buildgrid/nuke
 */

import { addCmd } from "../../services/commands/index.ts";
import { dbojs } from "../../services/Database/index.ts";
import { send } from "../../services/broadcast/index.ts";
import { getNextId } from "../../utils/getNextId.ts";
import { getConfig } from "../../services/Config/mod.ts";
import type { IDBOBJ } from "../../@types/IDBObj.ts";
import type { IUrsamuSDK } from "../../@types/UrsamuSDK.ts";
import { loadGridFiles } from "./loader.ts";
import type { GridRoom, GridExit } from "./loader.ts";

// ---- Cardinal directions ----

const CARDINAL_SET = new Set([
  "n", "s", "e", "w", "ne", "nw", "se", "sw",
  "north", "south", "east", "west",
  "northeast", "northwest", "southeast", "southwest",
  "u", "d", "up", "down",
]);

// ---- Debug Logger ----

const DEBUG = false;

function dbg(...args: unknown[]) {
  if (DEBUG) console.log("[GridBuilder:DEBUG]", ...args);
}

// ---- Helpers ----

function normalize(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function isStaffSDK(u: IUrsamuSDK): boolean {
  return (
    u.me.flags.has("superuser") ||
    u.me.flags.has("admin") ||
    u.me.flags.has("wizard")
  );
}

function addFlag(flags: string, flag: string): string {
  if (hasFlag(flags, flag)) return flags;
  return (flags + " " + flag).trim();
}

function removeFlag(flags: string, flag: string): string {
  return flags
    .split(/\s+/)
    .filter((f) => f.toLowerCase() !== flag.toLowerCase())
    .join(" ");
}

function hasFlag(flags: string, flag: string): boolean {
  return flags
    .split(/\s+/)
    .some((f) => f.toLowerCase() === flag.toLowerCase());
}

// ---- Build Logic ----

export async function buildGrid(
  dryRun: boolean,
): Promise<string[]> {
  const report: string[] = [];

  dbg("=== buildGrid START === dryRun:", dryRun);

  // Resolve the data directory from config
  const dataDir = getConfig<string>("plugins.gridbuilder.dataDir") || "data/grid";
  dbg("dataDir:", dataDir);

  // Load all room definitions
  const { rooms, warnings } = await loadGridFiles(dataDir);
  for (const w of warnings) report.push(`%cy[WARN]%cn ${w}`);

  if (rooms.length === 0) {
    report.push("No room data files found.");
    return report;
  }

  dbg("Loaded", rooms.length, "room definitions");
  report.push(`Loaded ${rooms.length} room definitions.`);

  // Build a set of all grid room keys for collision detection
  const gridKeySet = new Set<string>();
  for (const def of rooms) gridKeySet.add(normalize(def.key));

  // -------------------------------------------------------------------
  // Pass 1: Rooms
  // -------------------------------------------------------------------
  const allRooms = await dbojs.query({ flags: /room/i });
  dbg("Existing rooms in DB:", allRooms.length);
  for (const r of allRooms) {
    dbg("  DB room:", r.id, "name:", r.data?.name, "grid_key:", r.data?.grid_key || "(none)", "flags:", r.flags);
  }

  const gridRoomMap = new Map<string, IDBOBJ>();
  for (const r of allRooms) {
    if (r.data?.grid_key) {
      gridRoomMap.set(normalize(r.data.grid_key as string), r);
    }
  }
  dbg("gridRoomMap entries:", gridRoomMap.size);

  const nameToId = new Map<string, string>();
  for (const r of allRooms) {
    if (r.data?.name) {
      const normName = normalize(r.data.name as string);
      nameToId.set(normName, r.id);
    }
  }
  dbg("nameToId entries (from DB):", nameToId.size);

  const existingByName = new Map<string, IDBOBJ>();
  for (const r of allRooms) {
    if (r.data?.name) {
      const rawName = r.data.name as string;
      existingByName.set(normalize(rawName), r);
      const baseName = rawName.replace(/\s*#\d+$/, "");
      if (baseName !== rawName) {
        existingByName.set(normalize(baseName), r);
        dbg("  existingByName alias:", normalize(baseName), "->", r.id);
      }
    }
  }
  dbg("existingByName entries:", existingByName.size);

  let dryRunCounter = 0;
  let roomsCreated = 0;
  let roomsUpdated = 0;
  let roomsUnchanged = 0;
  let roomsAdopted = 0;

  for (const def of rooms) {
    const normKey = normalize(def.key);
    const existing = gridRoomMap.get(normKey);

    if (existing) {
      dbg("ROOM [UPDATE PATH]:", def.key, "-> existing #" + existing.id);
      let changed = false;
      const updates: Record<string, unknown> = {};

      if ((existing.data?.name as string) !== def.key) {
        updates["data.name"] = def.key;
        changed = true;
        dbg("  name change:", existing.data?.name, "->", def.key);
      }

      const existingDisplayName = (existing.data?.display_name as string) || undefined;
      if (existingDisplayName !== def.display_name) {
        if (def.display_name) {
          updates["data.display_name"] = def.display_name;
        } else if (existingDisplayName) {
          updates["data.display_name"] = "";
        }
        changed = true;
        dbg("  display_name change:", existingDisplayName, "->", def.display_name);
      }

      const existingDesc = (existing.description || existing.data?.description || "") as string;
      if (existingDesc !== def.desc) {
        updates["description"] = def.desc;
        updates["data.description"] = def.desc;
        changed = true;
        dbg("  description changed (length:", existingDesc.length, "->", def.desc.length, ")");
      }

      if ((existing.data?.grid_area as string) !== def.area) {
        updates["data.grid_area"] = def.area;
        changed = true;
        dbg("  area change:", existing.data?.grid_area, "->", def.area);
      }

      const shouldBeDark = def.unfindable || false;
      const isDark = hasFlag(existing.flags, "dark");
      if (shouldBeDark && !isDark) {
        updates["flags"] = addFlag(existing.flags, "dark");
        changed = true;
      } else if (!shouldBeDark && isDark) {
        updates["flags"] = removeFlag(existing.flags, "dark");
        changed = true;
      }

      if (changed) {
        if (!dryRun) {
          dbg("  WRITING modify #" + existing.id, "keys:", Object.keys(updates));
          await dbojs.modify({ id: existing.id }, "$set", updates as Partial<IDBOBJ>);
          dbg("  WRITE DONE #" + existing.id);
        }
        roomsUpdated++;
        report.push(
          `${dryRun ? "Would update" : "Updated"} room: ${def.key} (#${existing.id})`,
        );
      } else {
        roomsUnchanged++;
      }

      nameToId.set(normKey, existing.id);
    } else {
      const adoptable = existingByName.get(normKey);

      if (adoptable) {
        dbg("ROOM [ADOPT PATH]:", def.key, "-> adopting #" + adoptable.id,
          "(DB name:", adoptable.data?.name, ")");
        if (!dryRun) {
          const updates: Record<string, unknown> = {
            "data.name": def.key,
            "data.grid_key": def.key,
            "data.grid_area": def.area,
            "data.description": def.desc,
            "description": def.desc,
          };
          if (def.display_name) {
            updates["data.display_name"] = def.display_name;
          }
          if (def.unfindable && !hasFlag(adoptable.flags, "dark")) {
            updates["flags"] = addFlag(adoptable.flags, "dark");
          }
          dbg("  WRITING adopt modify #" + adoptable.id, "keys:", Object.keys(updates));
          dbg("  desc first 80 chars:", def.desc.substring(0, 80));
          await dbojs.modify({ id: adoptable.id }, "$set", updates as Partial<IDBOBJ>);
          dbg("  ADOPT WRITE DONE #" + adoptable.id);

          // Verify the write
          const verify = await dbojs.queryOne({ id: adoptable.id });
          dbg("  VERIFY #" + adoptable.id, "name:", verify?.data?.name,
            "grid_key:", verify?.data?.grid_key,
            "desc first 40:", (verify?.data?.description as string || "").substring(0, 40));

          report.push(`Adopted existing room: ${def.key} (#${adoptable.id})`);
        } else {
          report.push(`Would adopt existing room: ${def.key} (#${adoptable.id})`);
        }
        nameToId.set(normKey, adoptable.id);
        gridRoomMap.set(normKey, adoptable);
        roomsAdopted++;
      } else {
        dbg("ROOM [CREATE PATH]:", def.key);
        if (!dryRun) {
          const newId = await getNextId("objid");
          const roomFlags = def.unfindable ? "room dark" : "room";
          const newRoom: IDBOBJ = {
            id: newId,
            flags: roomFlags,
            description: def.desc,
            data: {
              name: def.key,
              description: def.desc,
              grid_key: def.key,
              grid_area: def.area,
              owner: "0",
            },
          };
          if (def.display_name) {
            (newRoom.data as Record<string, unknown>).display_name = def.display_name;
          }
          dbg("  WRITING create #" + newId, "name:", def.key);
          await dbojs.create(newRoom);
          dbg("  CREATE DONE #" + newId);
          nameToId.set(normKey, newId);
          report.push(`Created room: ${def.key} (#${newId})`);
        } else {
          dryRunCounter++;
          nameToId.set(normKey, `dry-${dryRunCounter}`);
          report.push(`Would create room: ${def.key}`);
        }
        roomsCreated++;
      }
    }
  }

  dbg("=== Pass 1 done. Created:", roomsCreated, "Adopted:", roomsAdopted,
    "Updated:", roomsUpdated, "Unchanged:", roomsUnchanged);

  // -------------------------------------------------------------------
  // Pass 2: Exits
  // -------------------------------------------------------------------
  dbg("=== Pass 2: Exits ===");
  const allExits = await dbojs.query({ flags: /exit/i });
  dbg("Existing exits in DB:", allExits.length);

  const exitIndex = new Map<string, IDBOBJ>();
  for (const ex of allExits) {
    if (ex.data?.grid_source) {
      // Exit name is "DestName;Alias" — extract the alias for matching
      const rawName = (ex.data?.name as string) || ex.name || "";
      const alias = rawName.includes(";") ? rawName.split(";").pop()! : rawName;
      const sig = `${ex.location}::${normalize(alias)}`;
      exitIndex.set(sig, ex);
    }
  }
  dbg("exitIndex entries:", exitIndex.size);

  let exitsCreated = 0;
  let exitsUpdated = 0;
  let exitsUnchanged = 0;
  let exitsMissing = 0;

  for (const def of rooms) {
    const normKey = normalize(def.key);
    const sourceId = nameToId.get(normKey);
    if (!sourceId) continue;

    const exitLists: Array<{ type: string; list: GridExit[] }> = [];
    if (def.locations?.length) exitLists.push({ type: "location", list: def.locations });
    if (def.directions?.length) exitLists.push({ type: "direction", list: def.directions });
    if (def.exits?.length) exitLists.push({ type: "exit", list: def.exits });

    for (const { type, list } of exitLists) {
      for (const exitDef of list) {
        const destNorm = normalize(exitDef.destination);
        const destId = nameToId.get(destNorm);

        if (!destId) {
          dbg("EXIT [MISSING DEST]:", def.key, "->", exitDef.key, "-> dest:", exitDef.destination);
          report.push(
            `%cy[WARN]%cn ${def.key} -> exit "${exitDef.key}" destination "${exitDef.destination}" not found`,
          );
          exitsMissing++;
          continue;
        }

        if (dryRun && (sourceId.startsWith("dry-") || destId.startsWith("dry-"))) {
          report.push(`Would create exit: "${exitDef.key}" in ${def.key} -> ${exitDef.destination}`);
          exitsCreated++;
          continue;
        }

        const exitNameNorm = normalize(exitDef.key);
        const sig = `${sourceId}::${exitNameNorm}`;
        const existing = exitIndex.get(sig);

        if (existing) {
          let changed = false;
          const updates: Record<string, unknown> = {};

          if ((existing.data?.destination as string) !== destId) {
            updates["data.destination"] = destId;
            changed = true;
          }

          if ((existing.data?.exit_type as string) !== type) {
            updates["data.exit_type"] = type;
            changed = true;
          }

          const shouldBeHidden = !!exitDef.hidden;
          const isHidden = hasFlag(existing.flags, "dark");
          if (shouldBeHidden && !isHidden) {
            updates["flags"] = addFlag(existing.flags, "dark");
            changed = true;
          } else if (!shouldBeHidden && isHidden) {
            updates["flags"] = removeFlag(existing.flags, "dark");
            changed = true;
          }

          if (changed) {
            if (!dryRun) {
              dbg("EXIT [UPDATE]:", exitDef.key, "in", def.key, "#" + existing.id);
              await dbojs.modify({ id: existing.id }, "$set", updates as Partial<IDBOBJ>);
            }
            exitsUpdated++;
            report.push(`${dryRun ? "Would update" : "Updated"} exit: "${exitDef.key}" in ${def.key}`);
          } else {
            exitsUnchanged++;
          }
        } else {
          if (!dryRun) {
            const newId = await getNextId("objid");
            const exitFlags = exitDef.hidden ? "exit dark" : "exit";
            // Build exit name as "DestName;alias" so rhost-vision displays
            // it as "DestName <ALIAS>".
            const destName = exitDef.destination;
            const exitName = `${destName};${exitDef.key}`;
            const newExit: IDBOBJ = {
              id: newId,
              flags: exitFlags,
              location: sourceId,
              data: {
                name: exitName,
                destination: destId,
                grid_source: def.key,
                exit_type: type,
                owner: "0",
              },
            };
            if (exitDef.hidden) {
              (newExit.data as Record<string, unknown>).hidden_criteria = exitDef.hidden;
            }
            dbg("EXIT [CREATE]:", exitDef.key, "in", def.key, "->", exitDef.destination,
              "(src #" + sourceId, "-> dst #" + destId + ") = #" + newId);
            await dbojs.create(newExit);
            report.push(`Created exit: "${exitDef.key}" in ${def.key} -> ${exitDef.destination}`);
          } else {
            report.push(`Would create exit: "${exitDef.key}" in ${def.key} -> ${exitDef.destination}`);
          }
          exitsCreated++;
        }
      }
    }
  }

  dbg("=== Pass 2 done. Created:", exitsCreated, "Updated:", exitsUpdated,
    "Unchanged:", exitsUnchanged, "Missing:", exitsMissing);

  // -------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------
  report.push("");
  report.push(
    `%ch--- ${dryRun ? "DRY RUN" : "APPLIED"} ---%cn`,
  );
  report.push(
    `Rooms: ${roomsCreated} created, ${roomsAdopted} adopted, ${roomsUpdated} updated, ${roomsUnchanged} unchanged`,
  );
  report.push(
    `Exits: ${exitsCreated} created, ${exitsUpdated} updated, ${exitsUnchanged} unchanged`,
  );
  if (exitsMissing > 0) {
    report.push(`%cy${exitsMissing} exit(s) skipped -- destination not found%cn`);
  }
  if (dryRun) {
    report.push("Use %ch@buildgrid/apply%cn to execute changes.");
  }

  dbg("=== buildGrid END ===");
  return report;
}

// ---- Reset ----

export async function resetGridTags(): Promise<string[]> {
  const report: string[] = [];
  let count = 0;

  const rooms = await dbojs.query({ flags: /room/i });
  for (const room of rooms) {
    if (room.data?.grid_key) {
      dbg("RESET room:", room.data?.name, "#" + room.id);
      await dbojs.modify(
        { id: room.id },
        "$unset",
        { "data.grid_key": "", "data.grid_area": "" } as unknown as Partial<IDBOBJ>,
      );
      report.push(`Untagged room: ${room.data?.name} (#${room.id})`);
      count++;
    }
  }

  const exits = await dbojs.query({ flags: /exit/i });
  for (const exit of exits) {
    if (exit.data?.grid_source) {
      dbg("RESET exit:", exit.data?.name, "#" + exit.id);
      await dbojs.modify(
        { id: exit.id },
        "$unset",
        { "data.grid_source": "", "data.exit_type": "" } as unknown as Partial<IDBOBJ>,
      );
      report.push(`Untagged exit: ${exit.data?.name} (#${exit.id})`);
      count++;
    }
  }

  report.push(`\nCleared ${count} grid tag(s).`);
  return report;
}

// ---- Nuke (destroy all grid rooms and exits) ----

export async function nukeGrid(): Promise<string[]> {
  const report: string[] = [];
  let roomCount = 0;
  let exitCount = 0;

  const gridRoomIds = new Set<string>();
  const rooms = await dbojs.query({ flags: /room/i });
  for (const room of rooms) {
    if (room.data?.grid_key) {
      gridRoomIds.add(room.id);
      dbg("NUKE target room:", room.data?.name, "#" + room.id);
    }
  }

  const allExits = await dbojs.query({ flags: /exit/i });
  for (const exit of allExits) {
    if (exit.data?.grid_source || gridRoomIds.has(exit.location || "")) {
      dbg("NUKE exit:", exit.data?.name, "#" + exit.id);
      await dbojs.delete({ id: exit.id });
      exitCount++;
    }
  }

  // Find safe room: prefer room #1, fall back to first non-grid room
  const safeRoom = rooms.find((r) => r.id === "1")?.id
    || rooms.find((r) => !r.data?.grid_key)?.id
    || "1";
  for (const room of rooms) {
    if (room.data?.grid_key && room.id !== safeRoom) {
      const contents = await dbojs.query({ location: room.id });
      for (const obj of contents) {
        dbg("NUKE move occupant:", obj.data?.name, "#" + obj.id, "from #" + room.id, "to #" + safeRoom);
        await dbojs.modify({ id: obj.id }, "$set", { location: safeRoom } as Partial<IDBOBJ>);
      }
      dbg("NUKE delete room:", room.data?.name, "#" + room.id);
      await dbojs.delete({ id: room.id });
      roomCount++;
    } else if (room.data?.grid_key && room.id === safeRoom) {
      dbg("NUKE preserve safe room #" + safeRoom);
      await dbojs.modify(
        { id: room.id },
        "$unset",
        { "data.grid_key": "", "data.grid_area": "" } as unknown as Partial<IDBOBJ>,
      );
      report.push(`Preserved safe room: ${room.data?.name} (#${safeRoom}) -- untagged only`);
    }
  }

  report.push(`Destroyed ${roomCount} grid room(s) and ${exitCount} grid exit(s).`);
  report.push(`All occupants moved to OOC Polis (#${safeRoom}).`);
  return report;
}

// ---- Command Registration ----

export function registerBuildGridCommand() {
  addCmd({
    name: "@buildgrid",
    pattern: /^@buildgrid(?:\/(apply|reset|nuke))?\s*$/i,
    lock: "connected",
    exec: async (u: IUrsamuSDK) => {
      const sid = u.socketId || "";

      if (!isStaffSDK(u)) {
        send([sid], ">GRID: Permission denied. Staff only.");
        return;
      }

      const switchArg = (u.cmd.args[0] || "").toLowerCase();

      if (switchArg === "reset") {
        const report = await resetGridTags();
        send([sid], "%ch>GRID RESET%cn");
        for (const line of report) send([sid], `  ${line}`);
        return;
      }

      if (switchArg === "nuke") {
        const report = await nukeGrid();
        send([sid], "%cr%ch>GRID NUKE%cn");
        for (const line of report) send([sid], `  ${line}`);
        return;
      }

      const dryRun = switchArg !== "apply";
      send([sid], dryRun ? "%ch>GRID DRY RUN%cn" : "%ch>GRID BUILD%cn");
      send([sid], "  Working...");

      const report = await buildGrid(dryRun);
      for (const line of report) send([sid], `  ${line}`);
    },
  });
}
