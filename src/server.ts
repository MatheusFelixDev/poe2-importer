import "dotenv/config";
import express, { type Request, type Response } from "express";
import { PrismaClient } from "@prisma/client";

const app = express();
const prisma = new PrismaClient();
const port = Number.parseInt(process.env.PORT || "3000", 10);

app.use(express.json());

function parsePagination(query: Request["query"]):
  { page: number; pageSize: number } | null {
  const pageValue = query.page ?? "1";
  const pageSizeValue = query.pageSize ?? "25";

  if (typeof pageValue !== "string" || typeof pageSizeValue !== "string") return null;
  if (!/^\d+$/.test(pageValue) || !/^\d+$/.test(pageSizeValue)) return null;

  const page = Number(pageValue);
  const pageSize = Number(pageSizeValue);
  if (!Number.isSafeInteger(page) || page < 1) return null;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) return null;

  return { page, pageSize };
}

function parseSort(
  query: Request["query"],
  allowed: readonly string[],
  defaultSortBy: string
): { sortBy: string; sortDir: "asc" | "desc" } | null {
  const sortByValue = query.sortBy ?? defaultSortBy;
  const sortDirValue = query.sortDir ?? "asc";
  if (typeof sortByValue !== "string" || typeof sortDirValue !== "string") return null;
  if (!allowed.includes(sortByValue)) return null;
  if (sortDirValue !== "asc" && sortDirValue !== "desc") return null;
  return { sortBy: sortByValue, sortDir: sortDirValue };
}

function parseTagFilter(query: Request["query"]):
  { tags: string[]; tagMode: "any" | "all" } | null {
  const tagValue = query.tag;
  const tagsValue = query.tags;
  const tagModeValue = query.tagMode ?? "any";

  if (tagValue !== undefined && typeof tagValue !== "string") return null;
  if (tagsValue !== undefined && typeof tagsValue !== "string") return null;
  if (typeof tagModeValue !== "string" || !["any", "all"].includes(tagModeValue)) return null;

  const tags = [
    ...(typeof tagValue === "string" ? [tagValue] : []),
    ...(typeof tagsValue === "string" ? tagsValue.split(",") : [])
  ]
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag !== "");

  return { tags: [...new Set(tags)], tagMode: tagModeValue as "any" | "all" };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((tag): tag is string => typeof tag === "string");
}

function matchesTags(
  availableValues: unknown[],
  requestedTags: string[],
  tagMode: "any" | "all"
): boolean {
  if (requestedTags.length === 0) return true;
  const available = new Set(
    availableValues
      .flatMap((value) => stringArray(value))
      .map((tag) => tag.trim().toLowerCase())
  );
  if (tagMode === "all") return requestedTags.every((tag) => available.has(tag));
  return requestedTags.some((tag) => available.has(tag));
}

function stableCompare(
  sortBy: string,
  sortDir: "asc" | "desc",
  left: Record<string, unknown>,
  right: Record<string, unknown>
): number {
  const leftValue = left[sortBy];
  const rightValue = right[sortBy];

  if (leftValue === null || leftValue === undefined) {
    if (rightValue === null || rightValue === undefined) return String(left.key).localeCompare(String(right.key));
    return 1;
  }
  if (rightValue === null || rightValue === undefined) return -1;

  let comparison = 0;
  if (typeof leftValue === "number" && typeof rightValue === "number") {
    comparison = leftValue - rightValue;
  } else {
    comparison = String(leftValue).localeCompare(String(rightValue), undefined, { sensitivity: "base" });
  }

  if (comparison === 0) return String(left.key).localeCompare(String(right.key), undefined, { sensitivity: "base" });
  return sortDir === "asc" ? comparison : -comparison;
}

async function resolvePatchVersion(requested: unknown): Promise<string | null> {
  if (typeof requested === "string" && requested.trim()) return requested.trim();
  const latest = await prisma.patchCatalog.findFirst({
    orderBy: { createdAt: "desc" },
    select: { version: true }
  });
  return latest?.version ?? null;
}

app.get("/health", (_request: Request, response: Response) => {
  response.json({ ok: true });
});

app.get("/api/items", async (request: Request, response: Response) => {
  try {
    const pagination = parsePagination(request.query);
    if (!pagination) {
      response.status(400).json({
        error: "Invalid pagination: page must be an integer >= 1 and pageSize must be an integer between 1 and 100"
      });
      return;
    }
    const { page, pageSize } = pagination;
    const sort = parseSort(request.query, ["name", "dropLevel", "itemClass", "category", "key"], "name");
    if (!sort) {
      response.status(400).json({
        error: "Invalid sorting: sortBy must be one of name, dropLevel, itemClass, category, key; sortDir must be asc or desc"
      });
      return;
    }
    const tagFilter = parseTagFilter(request.query);
    if (!tagFilter) {
      response.status(400).json({ error: "Invalid tag filter: tag and tags must be strings; tagMode must be any or all" });
      return;
    }
    const patchVersion = await resolvePatchVersion(request.query.patchVersion);
    if (!patchVersion) {
      response.status(404).json({ error: "No patch catalog entry found" });
      return;
    }

    const q = typeof request.query.q === "string" ? request.query.q.trim() : "";
    const category = typeof request.query.category === "string" ? request.query.category.trim() : "";
    const itemClass = typeof request.query.itemClass === "string" ? request.query.itemClass.trim() : "";
    const maxDropLevel = typeof request.query.maxDropLevel === "string"
      ? Number.parseInt(request.query.maxDropLevel, 10)
      : null;

    const where = {
      patchVersion,
      ...(q ? { OR: [
        { name: { contains: q, mode: "insensitive" as const } },
        { key: { contains: q, mode: "insensitive" as const } }
      ] } : {}),
      ...(category ? { category } : {}),
      ...(itemClass ? { itemClass } : {}),
      ...(maxDropLevel !== null && Number.isInteger(maxDropLevel) && maxDropLevel >= 0
        ? { dropLevel: { lte: maxDropLevel } }
        : {})
    };

    const matchingRows = await prisma.baseItem.findMany({ where });
    const filteredRows = matchingRows.filter((item) =>
      matchesTags([item.tagsJson], tagFilter.tags, tagFilter.tagMode)
    );
    const sortedRows = [...filteredRows].sort((left, right) =>
      stableCompare(
        sort.sortBy,
        sort.sortDir,
        left as unknown as Record<string, unknown>,
        right as unknown as Record<string, unknown>
      )
    );
    const total = sortedRows.length;
    const rows = sortedRows.slice((page - 1) * pageSize, page * pageSize);

    response.json({
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
      items: rows.map((item) => ({
        key: item.key,
        name: item.name,
        itemClass: item.itemClass,
        category: item.category,
        dropLevel: item.dropLevel,
        width: item.width,
        height: item.height,
        tags: item.tagsJson,
        properties: item.propertiesJson,
        iconPath: item.iconPath
      }))
    });
  } catch (error) {
    console.error(error);
    response.status(500).json({ error: "Unable to list base items" });
  }
});

app.get("/api/gems", async (request: Request, response: Response) => {
  try {
    const pagination = parsePagination(request.query);
    if (!pagination) {
      response.status(400).json({
        error: "Invalid pagination: page must be an integer >= 1 and pageSize must be an integer between 1 and 100"
      });
      return;
    }
    const { page, pageSize } = pagination;
    const sort = parseSort(request.query, ["name", "key"], "name");
    if (!sort) {
      response.status(400).json({
        error: "Invalid sorting: sortBy must be one of name, key; sortDir must be asc or desc"
      });
      return;
    }
    const tagFilter = parseTagFilter(request.query);
    if (!tagFilter) {
      response.status(400).json({ error: "Invalid tag filter: tag and tags must be strings; tagMode must be any or all" });
      return;
    }
    const patchVersion = await resolvePatchVersion(request.query.patchVersion);
    if (!patchVersion) {
      response.status(404).json({ error: "No patch catalog entry found" });
      return;
    }

    const q = typeof request.query.q === "string" ? request.query.q.trim() : "";
    const where = {
      patchVersion,
      ...(q ? { OR: [
        { name: { contains: q, mode: "insensitive" as const } },
        { key: { contains: q, mode: "insensitive" as const } }
      ] } : {})
    };

    const matchingRows = await prisma.skillGem.findMany({ where });
    const filteredRows = matchingRows.filter((gem) =>
      matchesTags([gem.tagsJson, gem.gemTypesJson], tagFilter.tags, tagFilter.tagMode)
    );
    const sortedRows = [...filteredRows].sort((left, right) =>
      stableCompare(
        sort.sortBy,
        sort.sortDir,
        left as unknown as Record<string, unknown>,
        right as unknown as Record<string, unknown>
      )
    );
    const total = sortedRows.length;
    const rows = sortedRows.slice((page - 1) * pageSize, page * pageSize);

    response.json({
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
      items: rows.map((gem) => ({
        key: gem.key,
        name: gem.name,
        tags: gem.tagsJson,
        gemTypes: gem.gemTypesJson,
        requirements: gem.requirementsJson,
        iconPath: gem.iconPath
      }))
    });
  } catch (error) {
    console.error(error);
    response.status(500).json({ error: "Unable to list skill gems" });
  }
});

app.get("/api/items/:key/mods", async (request: Request, response: Response) => {
  try {
    const patchVersion = await resolvePatchVersion(request.query.patchVersion);
    if (!patchVersion) {
      response.status(404).json({ error: "No patch catalog entry found" });
      return;
    }

    const key = Array.isArray(request.params.key) ? request.params.key[0] : request.params.key;
    const item = await prisma.baseItem.findUnique({
      where: {
        patchVersion_key: { patchVersion, key }
      },
      select: { key: true }
    });
    if (!item) {
      response.status(404).json({ error: "Base item not found for the requested patch version" });
      return;
    }

    const pools = await prisma.itemModPool.findMany({
      where: { patchVersion, baseKey: key },
      orderBy: { modGroup: "asc" }
    });

    response.json({
      patchVersion,
      key,
      modPools: pools.map((pool) => ({
        modGroup: pool.modGroup,
        modKeys: pool.modKeysJson
      }))
    });
  } catch (error) {
    console.error(error);
    response.status(500).json({ error: "Unable to read item mod pools" });
  }
});

app.listen(port, () => {
  console.log(`POE2 importer API listening on http://localhost:${port}`);
});
