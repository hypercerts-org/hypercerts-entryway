import { copyFile, cp, mkdir } from "node:fs/promises";
await mkdir("dist/src/database/schema", { recursive: true });
for (const backend of ["sqlite", "postgresql"])
  await copyFile(
    `src/database/schema/${backend}.sql`,
    `dist/src/database/schema/${backend}.sql`,
  );
await cp("src/database/migrations", "dist/src/database/migrations", {
  recursive: true,
});
