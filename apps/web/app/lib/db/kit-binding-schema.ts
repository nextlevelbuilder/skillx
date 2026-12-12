import { sqliteTable, text, integer, index, primaryKey } from "drizzle-orm/sqlite-core";
import { packageReleases } from "./registry-schema";

// Signed `skillx.kit-binding/v1` of an `@agentkit/*` kit release: the AgentKit kit and the
// agentkit.best kit release digests the publisher declared. Written once with the release
// (lib/releases/kit-binding-store.ts) and never changed; deleting the release drops it.
export const releaseKitBindings = sqliteTable("release_kit_bindings", {
  release_id: text("release_id")
    .primaryKey()
    .references(() => packageReleases.id, { onDelete: "cascade" }),
  kit: text("kit").notNull(),
  document: text("document").notNull(), // canonical JSON of the signed binding, served byte for byte
  created_at: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

// One row per bound kit release digest. Entitlement leases name `{kit, digest}`; this is how a
// lease finds the releases it covers (lib/releases/kit-entitlement-sql.ts `leaseEntitled`).
export const releaseKitBindingDigests = sqliteTable(
  "release_kit_binding_digests",
  {
    release_id: text("release_id")
      .notNull()
      .references(() => packageReleases.id, { onDelete: "cascade" }),
    kit: text("kit").notNull(),
    kit_release_digest: text("kit_release_digest").notNull(), // sha256:<64 hex> of an agentkit.best kit release
  },
  (table) => [
    primaryKey({ columns: [table.kit, table.kit_release_digest, table.release_id] }),
    index("idx_release_kit_binding_digests_release").on(table.release_id),
  ]
);
