import { readFile } from "node:fs/promises";
import path from "node:path";

type JsonRecord = Record<string, unknown>;

export interface NormalizedBaseItem {
  key: string;
  name: string;
  itemClass: string;
  category: string;
  dropLevel: number | null;
  width: number | null;
  height: number | null;
  tagsJson: string[];
  propertiesJson: JsonRecord;
  iconPath: string | null;
}

export interface NormalizedItemModPool {
  baseKey: string;
  modGroup: string;
  modKeysJson: string[];
}

export interface NormalizedSkillGem {
  key: string;
  name: string;
  tagsJson: string[];
  gemTypesJson: string[];
  requirementsJson: JsonRecord;
  iconPath: string | null;
}

export interface NormalizedDump {
  baseItems: NormalizedBaseItem[];
  modPools: NormalizedItemModPool[];
  skillGems: NormalizedSkillGem[];
  warnings: string[];
  counts: {
    baseItems: number;
    modPools: number;
    skillGems: number;
  };
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim() !== ""))]
    .sort();
}

export function asInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

export async function readJsonObject(filePath: string): Promise<JsonRecord> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Unable to read JSON object at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Expected a JSON object in ${filePath}, received ${Array.isArray(parsed) ? "array" : typeof parsed}`);
  }
  return parsed;
}

export async function readOptionalJsonObject(filePath: string): Promise<JsonRecord | null> {
  try {
    return await readJsonObject(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function collectModKeys(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") {
    return value.trim() ? [prefix ? `${prefix}.${value}` : value] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectModKeys(item, prefix));
  }
  if (isRecord(value)) {
    return Object.keys(value)
      .map((key) => key.trim())
      .filter((key) => key !== "");
  }
  return [];
}

function applyLimit<T>(records: T[], limit: number | undefined): T[] {
  if (limit === undefined) return records;
  return records.slice(0, Math.max(0, limit));
}

export async function normalizeDump(dataDir: string, limit?: number): Promise<NormalizedDump> {
  const warnings: string[] = [];
  const ptDir = path.join(dataDir, "Portuguese");

  const basePayload = await readJsonObject(path.join(dataDir, "base_items.json"));
  const ptBasePayload = await readOptionalJsonObject(path.join(ptDir, "base_items.json")).catch((error) => {
    warnings.push(`Portuguese base_items fallback unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  const baseItems: NormalizedBaseItem[] = [];
  const seenBaseKeys = new Set<string>();

  for (const [key, raw] of Object.entries(basePayload)) {
    if (!isRecord(raw)) {
      warnings.push(`base_items entry "${key}" is not an object`);
      continue;
    }
    if (seenBaseKeys.has(key)) {
      warnings.push(`Duplicate base item key "${key}"`);
      continue;
    }
    seenBaseKeys.add(key);

    const localized = ptBasePayload?.[key];
    const localizedRecord = isRecord(localized) ? localized : null;
    const name = typeof localizedRecord?.name === "string"
      ? localizedRecord.name
      : typeof raw.name === "string"
        ? raw.name
        : key;
    if (typeof raw.name !== "string" && typeof localizedRecord?.name !== "string") {
      warnings.push(`base_items entry "${key}" has no name`);
    }

    const itemClass = typeof raw.item_class === "string" && raw.item_class.trim()
      ? raw.item_class
      : "Unknown";
    if (itemClass === "Unknown") warnings.push(`base_items entry "${key}" has no item_class`);

    const properties = isRecord(raw.properties) ? raw.properties : {};
    const visualIdentity = isRecord(raw.visual_identity) ? raw.visual_identity : null;
    const iconPath = typeof visualIdentity?.dds_file === "string"
      ? visualIdentity.dds_file
      : null;

    baseItems.push({
      key,
      name,
      itemClass,
      category: itemClass,
      dropLevel: asInteger(raw.drop_level),
      width: asInteger(raw.inventory_width),
      height: asInteger(raw.inventory_height),
      tagsJson: asStringArray(raw.tags),
      propertiesJson: properties,
      iconPath
    });
  }

  const modPayload = await readJsonObject(path.join(dataDir, "mods_by_base.json"));
  const modPools: NormalizedItemModPool[] = [];
  const seenPools = new Set<string>();

  for (const [baseCategory, rawCategory] of Object.entries(modPayload)) {
    if (!isRecord(rawCategory)) {
      warnings.push(`mods_by_base category "${baseCategory}" is not an object`);
      continue;
    }
    for (const [modGroup, rawPool] of Object.entries(rawCategory)) {
      if (!isRecord(rawPool)) {
        warnings.push(`mods_by_base pool "${baseCategory}.${modGroup}" is not an object`);
        continue;
      }
      const bases = Array.isArray(rawPool.bases)
        ? rawPool.bases.filter((item): item is string => typeof item === "string" && item.trim() !== "")
        : [];
      if (bases.length === 0) warnings.push(`mods_by_base pool "${baseCategory}.${modGroup}" has no bases`);

      const modKeys = [
        ...collectModKeys(rawPool.mods),
        ...collectModKeys(rawPool.conditional_mods)
      ].filter((key) => key !== "conditional_mods");
      const uniqueModKeys = [...new Set(modKeys)].sort();

      for (const baseKey of [...new Set(bases)]) {
        const poolKey = `${baseKey}\u0000${modGroup}`;
        if (seenPools.has(poolKey)) continue;
        seenPools.add(poolKey);
        modPools.push({ baseKey, modGroup, modKeysJson: uniqueModKeys });
      }
    }
  }

  const gemPayload = await readJsonObject(path.join(dataDir, "skill_gems.json"));
  const ptGemPayload = await readOptionalJsonObject(path.join(ptDir, "skill_gems.json")).catch((error) => {
    warnings.push(`Portuguese skill_gems fallback unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  const skillGems: NormalizedSkillGem[] = [];
  const seenGemKeys = new Set<string>();

  for (const [key, raw] of Object.entries(gemPayload)) {
    if (!isRecord(raw)) {
      warnings.push(`skill_gems entry "${key}" is not an object`);
      continue;
    }
    if (seenGemKeys.has(key)) {
      warnings.push(`Duplicate skill gem key "${key}"`);
      continue;
    }
    seenGemKeys.add(key);

    const baseItem = isRecord(raw.base_item) ? raw.base_item : null;
    const localized = ptGemPayload?.[key];
    const localizedRecord = isRecord(localized) ? localized : null;
    const localizedBaseItem = isRecord(localizedRecord?.base_item) ? localizedRecord.base_item : null;
    const englishName = typeof baseItem?.display_name === "string" ? baseItem.display_name : key;
    const name = typeof localizedBaseItem?.display_name === "string"
      ? localizedBaseItem.display_name
      : englishName;
    if (!baseItem?.display_name) warnings.push(`skill_gems entry "${key}" has no display_name`);

    const gemTypesJson = [
      typeof raw.gem_type === "string" ? raw.gem_type : null,
      typeof raw.color === "string" ? `color:${raw.color}` : null
    ].filter((value): value is string => value !== null);

    skillGems.push({
      key,
      name,
      tagsJson: asStringArray(raw.tags),
      gemTypesJson: [...new Set(gemTypesJson)].sort(),
      requirementsJson: isRecord(raw.requirement_weights) ? raw.requirement_weights : {},
      iconPath: typeof raw.icon_dds_file === "string" ? raw.icon_dds_file : null
    });
  }

  const normalizedItems = applyLimit(baseItems, limit);
  const normalizedGems = applyLimit(skillGems, limit);
  const allowedItemKeys = new Set(normalizedItems.map((item) => item.key));
  const normalizedPools = applyLimit(
    modPools.filter((pool) => normalizedItems.length === baseItems.length || allowedItemKeys.has(pool.baseKey)),
    limit
  );

  console.log(
    `[normalize] baseItems=${normalizedItems.length}, modPools=${normalizedPools.length}, skillGems=${normalizedGems.length}`
  );
  for (const warning of warnings) console.warn(`[normalize warning] ${warning}`);

  return {
    baseItems: normalizedItems,
    modPools: normalizedPools,
    skillGems: normalizedGems,
    warnings,
    counts: {
      baseItems: normalizedItems.length,
      modPools: normalizedPools.length,
      skillGems: normalizedGems.length
    }
  };
}
