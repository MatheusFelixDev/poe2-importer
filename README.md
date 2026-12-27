# POE2 Importer

Independent Node.js/TypeScript service that ingests selected static Path of Exile 2
data and exposes a normalized API. It does not commit the raw game dump or import
art, audio, or UI payloads.

## Setup

1. Copy `.env.example` to `.env`.
2. Set `DATABASE_URL` to a Neon/PostgreSQL connection string.
3. Set `POE2_DATA_DIR` to the dump's `data` directory.
4. Install dependencies and generate Prisma Client:

```powershell
npm install
npm run db:generate
npm run db:push
```

## Import

```powershell
npm run ingest:dry
npm run ingest:dry -- --limit=50
npm run ingest:run
npm run ingest:run -- --limit=50
```

Portuguese localization is used only for item and gem display names when
`data\Portuguese\base_items.json` or `data\Portuguese\skill_gems.json` exists.
