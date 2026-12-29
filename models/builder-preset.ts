// models/builder-preset.ts
//
// A saved Section Builder configuration, SHARED across everyone with builder
// access (not user-scoped — the section gate in lib/access.ts is the ACL). The
// `config` is the builder's own state blob (opaque to the server). Each save
// also carries a notes thread and a capped version history so any teammate can
// see who changed what and revert.
import { newId, toId } from "@/lib/db";
import { date, list, record, text, verbatim } from "@/lib/schema";
import { defineTable } from "@/lib/table";

// Who did something — stamped server-side from the Auth0 session.
export interface IPresetActor {
  id: string; // Auth0 sub
  name: string;
  email: string;
}

export interface IPresetNote {
  _id: string;
  author: IPresetActor;
  text: string;
  createdAt: Date;
}

// A superseded snapshot of `config`: the state as it existed before an edit
// replaced it, stamped with the version name it was saved under, who had saved
// that state, and when.
export interface IPresetVersion {
  _id: string;
  config: unknown;
  label: string; // the version name that state was saved under
  savedBy: IPresetActor;
  savedAt: Date;
}

export interface IBuilderPreset {
  _id: string;
  userId: string; // Auth0 sub — the creator (kept for legacy docs)
  userEmail?: string | null;
  userName?: string | null;
  builder: string; // "radar-chart" | "range-bars"
  name: string;
  config: unknown; // the builder's current state, stored verbatim
  versionLabel?: string | null; // the version name the current state was saved under
  updatedBy?: IPresetActor | null; // who last edited (config or rename)
  notes: IPresetNote[];
  versions: IPresetVersion[];
  createdAt: Date;
  updatedAt: Date;
}

const actorFields = { id: text({ default: "" }), name: text({ default: "" }), email: text({ default: "" }) };
const actor = record(actorFields, { required: true });

export const builderPresets = defineTable<IBuilderPreset>(
  "builder_presets",
  {
    userId: text({ required: true }),
    userEmail: text({ default: null }),
    userName: text({ default: null }),
    builder: text({ required: true }),
    name: text({ required: true }),
    config: verbatim({ required: true }),
    versionLabel: text({ default: null }),
    updatedBy: record(actorFields, { default: null }),
    notes: list(record({ _id: text({ default: newId }), author: actor, text: text({ required: true }), createdAt: date({ default: () => new Date() }) })),
    versions: list(
      record({ _id: text({ default: newId }), config: verbatim({ required: true }), label: text({ default: "" }), savedBy: actor, savedAt: date({ required: true }) }),
    ),
  },
  { config: "json", updatedBy: "jsonb", notes: "jsonb", versions: "json" },
);

export const MAX_PRESET_VERSIONS = 30;

/** One saved build; null for an unknown or malformed id. */
export async function findPreset(id: string): Promise<IBuilderPreset | null> {
  const key = toId(id);
  return key ? builderPresets.findById(key) : null;
}
