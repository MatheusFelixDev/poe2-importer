import "dotenv/config";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { PrismaClient, Prisma } from "@prisma/client";
import { normalizeDump } from "./normalize.js";

const CHUNK_SIZE = 100;
const UPSERT_CONCURRENCY = 8;
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;

function parseArgs(argv: string[]) {
  const dryRun = argv.includes("--dry-run");
  const limitArg = argv.find((arg) => arg.startsWith("--limit="));
  const limit = limitArg ? Number.parseInt(limitArg.split("=")[1], 10) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
    throw new Error("--limit must be a non-negative integer");
  }
  return { dryRun, limit };
}

async function findPatchVersion(dataDir: string): Promise<string> {
  const candidates = [
    path.join(path.dirname(dataDir), "exported-version.txt"),
    path.join(path.dirname(dataDir), "version.txt"),
    path.join(dataDir, "exported-version.txt"),
    path.join(dataDir, "version.txt")
  ];
  for (const candidate of candidates) {
    try {
      const version = (await readFile(candidate, "utf8")).trim();
      if (version) return version;
    } catch {
      // Try the next supported location.
    }
  }
  return process.env.POE2_VERSION?.trim() || "1.0.1.2.2";
}

function isTransientConnectionError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return ["P1001", "P1002", "P1008", "P1017", "P2024"].includes(error.code);
  }
  if (error instanceof Prisma.PrismaClientInitializationError) return true;
  if (error instanceof Prisma.PrismaClientRustPanicError) return true;

  const message = error instanceof Error ? error.message : String(error);
  return /(?:can't reach database|connection (?:closed|reset|terminated)|timeout|timed out|transaction not found|server has closed|pool timeout|broken pipe)/i.test(message);
}

async function retryTransientOperation<T>(
  prisma: PrismaClient,
  label: string,
  operation: () => Promise<T>
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientConnectionError(error) || attempt >= MAX_RETRIES) throw error;
      attempt += 1;
      console.warn(
        `[import warning] ${label}: transient connection error (attempt ${attempt}/${MAX_RETRIES}); reconnecting`
      );
      await prisma.$disconnect().catch(() => undefined);
      await prisma.$connect();
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
    }
  }
}

async function importChunk<T>(
  prisma: PrismaClient,
  records: T[],
  chunkSize: number,
  concurrency: number,
  label: string,
  operation: (prisma: PrismaClient, record: T) => Promise<unknown>
) {
  const chunkCount = Math.ceil(records.length / chunkSize);
  for (let offset = 0, chunkIndex = 1; offset < records.length; offset += chunkSize, chunkIndex += 1) {
    const chunk = records.slice(offset, offset + chunkSize);
    let nextIndex = 0;

    await Promise.all(
      Array.from({ length: Math.min(concurrency, chunk.length) }, async () => {
        while (nextIndex < chunk.length) {
          const recordIndex = nextIndex;
          nextIndex += 1;
          await retryTransientOperation(
            prisma,
            `${label} chunk ${chunkIndex}/${chunkCount} record ${offset + recordIndex + 1}/${records.length}`,
            () => operation(prisma, chunk[recordIndex])
          );
        }
      })
    );

    console.log(
      `[import] ${label} chunk ${chunkIndex}/${chunkCount} complete ` +
      `(records ${offset + 1}-${Math.min(offset + chunkSize, records.length)} of ${records.length})`
    );
  }
}

async function main() {
  const { dryRun, limit } = parseArgs(process.argv.slice(2));
  const dataDir = process.env.POE2_DATA_DIR?.trim();
  if (!dataDir) throw new Error("POE2_DATA_DIR is required");

  const patchVersion = await findPatchVersion(dataDir);
  console.log(`[import] patchVersion=${patchVersion}, dataDir=${dataDir}, mode=${dryRun ? "dry-run" : "database"}`);

  const dump = await normalizeDump(dataDir, limit);
  console.log(
    `[import] normalized warnings=${dump.warnings.length}, ` +
    `baseItems=${dump.counts.baseItems}, modPools=${dump.counts.modPools}, skillGems=${dump.counts.skillGems}`
  );

  if (dryRun) {
    console.log("[import] dry-run complete; no database writes performed");
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");

  const prisma = new PrismaClient();
  try {
    await retryTransientOperation(prisma, "patch catalog", () =>
      prisma.patchCatalog.upsert({
        where: { version: patchVersion },
        update: {},
        create: { version: patchVersion }
      })
    );

    await importChunk(prisma, dump.baseItems, CHUNK_SIZE, UPSERT_CONCURRENCY, "baseItems", (client, item) =>
      client.baseItem.upsert({
        where: { patchVersion_key: { patchVersion, key: item.key } },
        update: {
          name: item.name,
          itemClass: item.itemClass,
          category: item.category,
          dropLevel: item.dropLevel,
          width: item.width,
          height: item.height,
          tagsJson: item.tagsJson as Prisma.JsonArray,
          propertiesJson: item.propertiesJson as Prisma.JsonObject,
          iconPath: item.iconPath
        },
        create: {
          patchVersion,
          key: item.key,
          name: item.name,
          itemClass: item.itemClass,
          category: item.category,
          dropLevel: item.dropLevel,
          width: item.width,
          height: item.height,
          tagsJson: item.tagsJson as Prisma.JsonArray,
          propertiesJson: item.propertiesJson as Prisma.JsonObject,
          iconPath: item.iconPath
        }
      })
    );

    await importChunk(prisma, dump.modPools, CHUNK_SIZE, UPSERT_CONCURRENCY, "modPools", (client, pool) =>
      client.itemModPool.upsert({
        where: {
          patchVersion_baseKey_modGroup: {
            patchVersion,
            baseKey: pool.baseKey,
            modGroup: pool.modGroup
          }
        },
        update: { modKeysJson: pool.modKeysJson as Prisma.JsonArray },
        create: {
          patchVersion,
          baseKey: pool.baseKey,
          modGroup: pool.modGroup,
          modKeysJson: pool.modKeysJson as Prisma.JsonArray
        }
      })
    );

    await importChunk(prisma, dump.skillGems, CHUNK_SIZE, UPSERT_CONCURRENCY, "skillGems", (client, gem) =>
      client.skillGem.upsert({
        where: { patchVersion_key: { patchVersion, key: gem.key } },
        update: {
          name: gem.name,
          tagsJson: gem.tagsJson as Prisma.JsonArray,
          gemTypesJson: gem.gemTypesJson as Prisma.JsonArray,
          requirementsJson: gem.requirementsJson as Prisma.JsonObject,
          iconPath: gem.iconPath
        },
        create: {
          patchVersion,
          key: gem.key,
          name: gem.name,
          tagsJson: gem.tagsJson as Prisma.JsonArray,
          gemTypesJson: gem.gemTypesJson as Prisma.JsonArray,
          requirementsJson: gem.requirementsJson as Prisma.JsonObject,
          iconPath: gem.iconPath
        }
      })
    );

    console.log("[import] import complete");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(`[import fatal] ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exitCode = 1;
});
