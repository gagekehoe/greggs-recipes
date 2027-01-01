import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.mock("@/lib/db", async () => {
  const { createTestDb } = await import("../../helpers/test-db");
  const testDb = createTestDb();
  return {
    db: testDb.db,
    users: testDb.schema.users,
    recipes: testDb.schema.recipes,
    recipeShares: testDb.schema.recipeShares,
    isDatabaseConfigured: () => true,
  };
});

function recipeRow(authorId: string) {
  const now = new Date();
  return {
    id: "r-secret",
    slug: "secret-stew",
    title: "Secret stew",
    summary: "A private dish shared with one inbox.",
    ingredients: '["salt"]',
    steps: '["cook"]',
    tags: "[]",
    prepMinutes: 5,
    cookMinutes: 10,
    servings: 2,
    imageUrl: "",
    imageAlt: "",
    authorId,
    authorName: "Bob",
    isPrivate: true,
    inspiredBy: "",
    inspiredByUrl: "",
    createdAt: now,
    updatedAt: now,
  };
}

describe("addUserShare leftover email rows", () => {
  beforeEach(async () => {
    const { db, users, recipes, recipeShares } = await import("@/lib/db");
    await db.delete(recipeShares);
    await db.delete(recipes);
    await db.delete(users);
  });

  it("rejects leftover mixed-case siblings and keeps sharing with the live id", async () => {
    const { db, users, recipes, recipeShares } = await import("@/lib/db");
    const { addUserShare } = await import("@/lib/recipes/shares");

    await db.insert(users).values([
      {
        id: "u-author",
        email: "bob@example.com",
        name: "Bob",
        role: "cook",
        passwordHash: "hash",
      },
      {
        id: "u-legacy",
        email: "Cook@example.com",
        name: "Alice",
        role: "cook",
        passwordHash: null,
      },
      {
        id: "u-live",
        email: "cook@example.com",
        name: "Alice",
        role: "viewer",
        passwordHash: "hash",
      },
    ]);
    await db.insert(recipes).values(recipeRow("u-author"));

    await expect(addUserShare("r-secret", "u-legacy")).rejects.toThrow(
      "User not found"
    );

    const share = await addUserShare("r-secret", "u-live");
    expect(share.userId).toBe("u-live");
    expect(share.userEmail).toBe("cook@example.com");

    const rows = await db
      .select({ userId: recipeShares.userId })
      .from(recipeShares)
      .where(eq(recipeShares.recipeId, "r-secret"));
    expect(rows).toEqual([{ userId: "u-live" }]);
  });

  it("still shares with a passwordless-only magic-link account", async () => {
    const { db, users, recipes } = await import("@/lib/db");
    const { addUserShare } = await import("@/lib/recipes/shares");

    await db.insert(users).values([
      {
        id: "u-author",
        email: "bob@example.com",
        name: "Bob",
        role: "cook",
        passwordHash: "hash",
      },
      {
        id: "u-magic",
        email: "Legacy@example.com",
        name: "Pat",
        role: "viewer",
        passwordHash: null,
      },
    ]);
    await db.insert(recipes).values(recipeRow("u-author"));

    const share = await addUserShare("r-secret", "u-magic");
    expect(share.userId).toBe("u-magic");
    expect(share.userEmail).toBe("Legacy@example.com");
  });
});
