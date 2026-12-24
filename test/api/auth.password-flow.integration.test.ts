import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const sendPasswordResetEmail = vi.fn();

vi.mock("@/lib/auth/send-password-reset", () => ({
  sendPasswordResetEmail: (...a: unknown[]) => sendPasswordResetEmail(...a),
}));

vi.mock("@/lib/db", async () => {
  const { createTestDb } = await import("../helpers/test-db");
  const testDb = createTestDb();
  return {
    db: testDb.db,
    schema: testDb.schema,
    users: testDb.schema.users,
    sessions: testDb.schema.sessions,
    verificationTokens: testDb.schema.verificationTokens,
    recipes: testDb.schema.recipes,
    recipeReviews: testDb.schema.recipeReviews,
    recipeComments: testDb.schema.recipeComments,
    recipeShares: testDb.schema.recipeShares,
    accounts: testDb.schema.accounts,
    isDatabaseConfigured: () => true,
    getDbDialect: () => "sqlite" as const,
    __testSqlite: testDb.sqlite,
  };
});

/**
 * End-to-end auth path using in-memory SQLite + mocked email:
 * register → login → forgot → reset → login with new password.
 */
describe(
  "auth password flow (integration)",
  // bcrypt + multi-step register/login/reset exceeds the default 5s under CI coverage.
  { timeout: 20_000 },
  () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    delete process.env.AUTH_RESEND_KEY;
    delete process.env.RESEND_API_KEY;
    process.env.AUTH_URL = "http://127.0.0.1:43127";
    process.env.ADMIN_EMAIL = "owner@example.com";
    const mod = (await import("@/lib/db")) as unknown as {
      __testSqlite: { exec: (sql: string) => void };
    };
    mod.__testSqlite.exec(
      `DELETE FROM recipe_share; DELETE FROM recipe_review_image; DELETE FROM recipe_review; DELETE FROM recipe_comment; DELETE FROM recipe; DELETE FROM account; DELETE FROM verificationToken; DELETE FROM session; DELETE FROM user;`
    );
  });

  it("registers, signs in, resets password, then signs in with the new password", async () => {
    const { POST: register } = await import("@/app/api/auth/register/route");
    const { POST: forgot } = await import(
      "@/app/api/auth/forgot-password/route"
    );
    const { POST: reset } = await import("@/app/api/auth/reset-password/route");
    const { authorizeCredentials } = await import("@/lib/auth/credentials");
    const { db, users } = await import("@/lib/db");
    const { isPasswordSessionStale, passwordStampFromUser } = await import(
      "@/lib/auth/password-session"
    );

    const registerRes = await register(
      new Request("http://x/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "cook@example.com",
          password: "first-pass-1",
        }),
      })
    );
    expect(registerRes.status).toBe(200);

    await expect(
      authorizeCredentials({
        email: "cook@example.com",
        password: "first-pass-1",
      })
    ).resolves.toMatchObject({ email: "cook@example.com" });

    const beforeReset = await authorizeCredentials({
      email: "cook@example.com",
      password: "first-pass-1",
    });
    expect(beforeReset?.passwordUpdatedAt).toBeTruthy();
    const attackerJwtPwdAt = passwordStampFromUser(
      beforeReset!.passwordUpdatedAt
    );

    await expect(
      authorizeCredentials({
        email: "cook@example.com",
        password: "wrong",
      })
    ).resolves.toBeNull();

    const forgotRes = await forgot(
      new Request("http://x/api/auth/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "cook@example.com" }),
      })
    );
    expect(forgotRes.status).toBe(200);
    expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1);

    const rawToken = new URL(
      (sendPasswordResetEmail.mock.calls[0][0] as { url: string }).url
    ).searchParams.get("token")!;

    const resetRes = await reset(
      new Request("http://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "cook@example.com",
          token: rawToken,
          password: "second-pass-2",
        }),
      })
    );
    expect(resetRes.status).toBe(200);

    const afterResetRows = await db
      .select({ passwordUpdatedAt: users.passwordUpdatedAt })
      .from(users)
      .where(eq(users.email, "cook@example.com"))
      .limit(1);
    expect(afterResetRows[0]?.passwordUpdatedAt).toBeTruthy();
    expect(
      isPasswordSessionStale(
        attackerJwtPwdAt,
        afterResetRows[0]!.passwordUpdatedAt
      )
    ).toBe(true);

    await expect(
      authorizeCredentials({
        email: "cook@example.com",
        password: "first-pass-1",
      })
    ).resolves.toBeNull();

    const freshLogin = await authorizeCredentials({
      email: "cook@example.com",
      password: "second-pass-2",
    });
    expect(freshLogin).toMatchObject({ email: "cook@example.com" });
    expect(
      isPasswordSessionStale(
        passwordStampFromUser(freshLogin!.passwordUpdatedAt),
        afterResetRows[0]!.passwordUpdatedAt
      )
    ).toBe(false);

    // Token is one-shot
    const reuse = await reset(
      new Request("http://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "cook@example.com",
          token: rawToken,
          password: "third-pass-3",
        }),
      })
    );
    expect(reuse.status).toBe(400);

    // Duplicate register rejected
    const dup = await register(
      new Request("http://x/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "cook@example.com",
          password: "another-pass",
        }),
      })
    );
    expect(dup.status).toBe(409);
  });

  it("does not let register take over a passwordless legacy account", async () => {
    const { db, users } = await import("@/lib/db");
    const { POST: register } = await import("@/app/api/auth/register/route");
    const { POST: forgot } = await import(
      "@/app/api/auth/forgot-password/route"
    );
    const { POST: reset } = await import("@/app/api/auth/reset-password/route");
    const { authorizeCredentials } = await import("@/lib/auth/credentials");

    await db.insert(users).values({
      id: "u-legacy",
      email: "legacy@example.com",
      name: "Legacy Cook",
      role: "cook",
      passwordHash: null,
    });

    const takeover = await register(
      new Request("http://x/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "legacy@example.com",
          password: "attacker-pass",
        }),
      })
    );
    expect(takeover.status).toBe(409);
    await expect(
      authorizeCredentials({
        email: "legacy@example.com",
        password: "attacker-pass",
      })
    ).resolves.toBeNull();

    const forgotRes = await forgot(
      new Request("http://x/api/auth/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "legacy@example.com" }),
      })
    );
    expect(forgotRes.status).toBe(200);
    expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1);

    const rawToken = new URL(
      (sendPasswordResetEmail.mock.calls[0][0] as { url: string }).url
    ).searchParams.get("token")!;

    const resetRes = await reset(
      new Request("http://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "legacy@example.com",
          token: rawToken,
          password: "owner-pass-9",
        }),
      })
    );
    expect(resetRes.status).toBe(200);

    await expect(
      authorizeCredentials({
        email: "legacy@example.com",
        password: "owner-pass-9",
      })
    ).resolves.toMatchObject({ email: "legacy@example.com", role: "cook" });

    // Unknown email still gets generic forgot success
    const unknown = await forgot(
      new Request("http://x/api/auth/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "nobody@example.com" }),
      })
    );
    expect(unknown.status).toBe(200);
    expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1);
  });

  it("finds mixed-case stored emails for login, forgot, reset, and register", async () => {
    const { db, users } = await import("@/lib/db");
    const { POST: register } = await import("@/app/api/auth/register/route");
    const { POST: forgot } = await import(
      "@/app/api/auth/forgot-password/route"
    );
    const { POST: reset } = await import("@/app/api/auth/reset-password/route");
    const { authorizeCredentials } = await import("@/lib/auth/credentials");
    const { hashPassword } = await import("@/lib/auth/password");

    await db.insert(users).values({
      id: "u-legacy-case",
      email: "Legacy.Cook@Example.COM",
      name: "Legacy Cook",
      role: "cook",
      passwordHash: await hashPassword("first-pass-1"),
    });

    await expect(
      authorizeCredentials({
        email: "legacy.cook@example.com",
        password: "first-pass-1",
      })
    ).resolves.toMatchObject({
      id: "u-legacy-case",
      email: "Legacy.Cook@Example.COM",
    });

    const duplicate = await register(
      new Request("http://x/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "legacy.cook@example.com",
          password: "other-pass-9",
        }),
      })
    );
    expect(duplicate.status).toBe(409);

    const forgotRes = await forgot(
      new Request("http://x/api/auth/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "legacy.cook@example.com" }),
      })
    );
    expect(forgotRes.status).toBe(200);
    expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1);

    const rawToken = new URL(
      (sendPasswordResetEmail.mock.calls[0][0] as { url: string }).url
    ).searchParams.get("token")!;

    const resetRes = await reset(
      new Request("http://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "legacy.cook@example.com",
          token: rawToken,
          password: "second-pass-2",
        }),
      })
    );
    expect(resetRes.status).toBe(200);

    await expect(
      authorizeCredentials({
        email: "Legacy.Cook@Example.COM",
        password: "second-pass-2",
      })
    ).resolves.toMatchObject({ id: "u-legacy-case" });
  });

  it("logs in and resets when a mixed-case Auth.js row and lowercase duplicate both exist", async () => {
    const { db, users, sessions } = await import("@/lib/db");
    const { POST: forgot } = await import(
      "@/app/api/auth/forgot-password/route"
    );
    const { POST: reset } = await import("@/app/api/auth/reset-password/route");
    const { POST: register } = await import("@/app/api/auth/register/route");
    const { authorizeCredentials } = await import("@/lib/auth/credentials");
    const { hashPassword } = await import("@/lib/auth/password");
    const { isPasswordSessionStale, passwordStampFromUser } = await import(
      "@/lib/auth/password-session"
    );

    // Passwordless Auth.js leftover inserted first (typical order).
    await db.insert(users).values({
      id: "u-legacy-mixed",
      email: "Dup.Cook@Example.COM",
      name: "Legacy Cook",
      role: "cook",
      passwordHash: null,
    });
    await db.insert(users).values({
      id: "u-dup-lower",
      email: "dup.cook@example.com",
      name: "Cook",
      role: "cook",
      passwordHash: await hashPassword("first-pass-1"),
      passwordUpdatedAt: new Date(Date.now() - 60_000),
    });

    await db.insert(sessions).values({
      sessionToken: "legacy-adapter-session",
      userId: "u-legacy-mixed",
      expires: new Date(Date.now() + 86_400_000),
    });
    await db.insert(sessions).values({
      sessionToken: "password-adapter-session",
      userId: "u-dup-lower",
      expires: new Date(Date.now() + 86_400_000),
    });

    await expect(
      authorizeCredentials({
        email: "dup.cook@example.com",
        password: "first-pass-1",
      })
    ).resolves.toMatchObject({ id: "u-dup-lower" });

    const beforeReset = await authorizeCredentials({
      email: "dup.cook@example.com",
      password: "first-pass-1",
    });
    const oldPwdAt = passwordStampFromUser(beforeReset!.passwordUpdatedAt);

    // Register still 409s on any case-variant — including passwordless leftovers.
    const dupRegister = await register(
      new Request("http://x/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "DUP.COOK@example.com",
          password: "other-pass-9",
        }),
      })
    );
    expect(dupRegister.status).toBe(409);

    const forgotRes = await forgot(
      new Request("http://x/api/auth/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "dup.cook@example.com" }),
      })
    );
    expect(forgotRes.status).toBe(200);
    const rawToken = new URL(
      (sendPasswordResetEmail.mock.calls[0][0] as { url: string }).url
    ).searchParams.get("token")!;

    const resetRes = await reset(
      new Request("http://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "dup.cook@example.com",
          token: rawToken,
          password: "second-pass-2",
        }),
      })
    );
    expect(resetRes.status).toBe(200);

    const allMatches = await db
      .select({
        id: users.id,
        email: users.email,
        passwordHash: users.passwordHash,
        passwordUpdatedAt: users.passwordUpdatedAt,
      })
      .from(users);
    const matches = allMatches.filter(
      (r) => r.email.toLowerCase() === "dup.cook@example.com"
    );
    expect(matches).toHaveLength(2);

    const survivor = matches.find((r) => r.id === "u-dup-lower")!;
    const leftover = matches.find((r) => r.id === "u-legacy-mixed")!;
    expect(survivor.passwordHash).toBeTruthy();
    expect(leftover.passwordHash).toBeNull();
    expect(survivor.passwordUpdatedAt).toBeTruthy();
    expect(leftover.passwordUpdatedAt).toBeTruthy();
    expect(
      isPasswordSessionStale(oldPwdAt, survivor.passwordUpdatedAt)
    ).toBe(true);
    expect(
      isPasswordSessionStale(oldPwdAt, leftover.passwordUpdatedAt)
    ).toBe(true);

    // Adapter sessions cleared on both ids.
    expect(await db.select().from(sessions)).toHaveLength(0);

    // Login always lands on the canonical password-bearing survivor — never the
    // empty legacy Auth.js row.
    await expect(
      authorizeCredentials({
        email: "dup.cook@example.com",
        password: "second-pass-2",
      })
    ).resolves.toMatchObject({ id: "u-dup-lower" });
    await expect(
      authorizeCredentials({
        email: "Dup.Cook@Example.COM",
        password: "second-pass-2",
      })
    ).resolves.toMatchObject({ id: "u-dup-lower" });

    // Old password fails on both rows.
    await expect(
      authorizeCredentials({
        email: "dup.cook@example.com",
        password: "first-pass-1",
      })
    ).resolves.toBeNull();

    // Only one password-bearing row remains for this email.
    expect(matches.filter((r) => r.passwordHash)).toHaveLength(1);
  });

  it("moves leftover Auth.js recipes onto the password-bearing survivor on reset", async () => {
    const { db, users, recipes } = await import("@/lib/db");
    const { POST: forgot } = await import(
      "@/app/api/auth/forgot-password/route"
    );
    const { POST: reset } = await import("@/app/api/auth/reset-password/route");
    const { authorizeCredentials } = await import("@/lib/auth/credentials");
    const { hashPassword } = await import("@/lib/auth/password");

    await db.insert(users).values({
      id: "u-legacy-mixed",
      email: "Dup.Cook@Example.COM",
      name: "Legacy Cook",
      role: "cook",
      passwordHash: null,
    });
    await db.insert(users).values({
      id: "u-dup-lower",
      email: "dup.cook@example.com",
      name: null,
      role: "viewer",
      passwordHash: await hashPassword("first-pass-1"),
      passwordUpdatedAt: new Date(Date.now() - 60_000),
    });

    const now = new Date();
    await db.insert(recipes).values({
      id: "r-secret-stew",
      slug: "secret-stew",
      title: "Secret Stew",
      summary: "Published on the mixed-case Auth.js row before the duplicate.",
      ingredients: '["beef"]',
      steps: '["simmer"]',
      tags: "[]",
      prepMinutes: 15,
      cookMinutes: 60,
      servings: 4,
      imageUrl: "",
      imageAlt: "",
      authorId: "u-legacy-mixed",
      authorName: "Legacy Cook",
      isPrivate: true,
      inspiredBy: "",
      inspiredByUrl: "",
      createdAt: now,
      updatedAt: now,
    });

    const forgotRes = await forgot(
      new Request("http://x/api/auth/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "dup.cook@example.com" }),
      })
    );
    expect(forgotRes.status).toBe(200);
    const rawToken = new URL(
      (sendPasswordResetEmail.mock.calls[0][0] as { url: string }).url
    ).searchParams.get("token")!;

    const resetRes = await reset(
      new Request("http://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "dup.cook@example.com",
          token: rawToken,
          password: "second-pass-2",
        }),
      })
    );
    expect(resetRes.status).toBe(200);

    const login = await authorizeCredentials({
      email: "dup.cook@example.com",
      password: "second-pass-2",
    });
    expect(login).toMatchObject({ id: "u-dup-lower", role: "cook" });

    const stew = await db
      .select({ authorId: recipes.authorId })
      .from(recipes)
      .where(eq(recipes.id, "r-secret-stew"));
    expect(stew[0]?.authorId).toBe("u-dup-lower");

    const survivor = await db
      .select({ role: users.role, name: users.name })
      .from(users)
      .where(eq(users.id, "u-dup-lower"));
    expect(survivor[0]).toMatchObject({
      role: "cook",
      name: "Legacy Cook",
    });

    const leftover = await db
      .select({ role: users.role, passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, "u-legacy-mixed"));
    expect(leftover[0]).toMatchObject({
      role: "viewer",
      passwordHash: null,
    });
  });

  it("does not restore cook on a second reset after staff demoted the survivor", async () => {
    const { db, users } = await import("@/lib/db");
    const { POST: forgot } = await import(
      "@/app/api/auth/forgot-password/route"
    );
    const { POST: reset } = await import("@/app/api/auth/reset-password/route");
    const { authorizeCredentials } = await import("@/lib/auth/credentials");
    const { hashPassword } = await import("@/lib/auth/password");

    await db.insert(users).values({
      id: "u-legacy-mixed",
      email: "Dup.Cook@Example.COM",
      name: "Legacy Cook",
      role: "cook",
      passwordHash: null,
    });
    await db.insert(users).values({
      id: "u-dup-lower",
      email: "dup.cook@example.com",
      name: "Cook",
      role: "viewer",
      passwordHash: await hashPassword("first-pass-1"),
      passwordUpdatedAt: new Date(Date.now() - 60_000),
    });

    async function resetOnce(password: string) {
      const forgotRes = await forgot(
        new Request("http://x/api/auth/forgot-password", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "dup.cook@example.com" }),
        })
      );
      expect(forgotRes.status).toBe(200);
      const rawToken = new URL(
        (sendPasswordResetEmail.mock.calls.at(-1)![0] as { url: string }).url
      ).searchParams.get("token")!;
      const resetRes = await reset(
        new Request("http://x/api/auth/reset-password", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "dup.cook@example.com",
            token: rawToken,
            password,
          }),
        })
      );
      expect(resetRes.status).toBe(200);
    }

    await resetOnce("second-pass-2");
    await expect(
      authorizeCredentials({
        email: "dup.cook@example.com",
        password: "second-pass-2",
      })
    ).resolves.toMatchObject({ id: "u-dup-lower", role: "cook" });

    await db
      .update(users)
      .set({ role: "viewer" })
      .where(eq(users.id, "u-dup-lower"));

    await resetOnce("third-pass-3");
    await expect(
      authorizeCredentials({
        email: "dup.cook@example.com",
        password: "third-pass-3",
      })
    ).resolves.toMatchObject({ id: "u-dup-lower", role: "viewer" });

    const leftover = await db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, "u-legacy-mixed"));
    expect(leftover[0]?.role).toBe("viewer");
  });

  it("registers ADMIN_EMAIL as viewer until reset proves the inbox", async () => {
    const { db, users } = await import("@/lib/db");
    const { POST: register } = await import("@/app/api/auth/register/route");
    const { POST: forgot } = await import(
      "@/app/api/auth/forgot-password/route"
    );
    const { POST: reset } = await import("@/app/api/auth/reset-password/route");
    const { authorizeCredentials } = await import("@/lib/auth/credentials");

    const registerRes = await register(
      new Request("http://x/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "owner@example.com",
          password: "first-pass-1",
        }),
      })
    );
    expect(registerRes.status).toBe(200);

    const rows = await db
      .select({
        role: users.role,
        emailVerified: users.emailVerified,
      })
      .from(users)
      .where(eq(users.email, "owner@example.com"))
      .limit(1);
    expect(rows[0]).toMatchObject({
      role: "viewer",
      emailVerified: null,
    });

    await expect(
      authorizeCredentials({
        email: "owner@example.com",
        password: "first-pass-1",
      })
    ).resolves.toMatchObject({ role: "viewer" });

    const forgotRes = await forgot(
      new Request("http://x/api/auth/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "owner@example.com" }),
      })
    );
    expect(forgotRes.status).toBe(200);
    const rawToken = new URL(
      (sendPasswordResetEmail.mock.calls[0][0] as { url: string }).url
    ).searchParams.get("token")!;

    const resetRes = await reset(
      new Request("http://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "owner@example.com",
          token: rawToken,
          password: "verified-pass-2",
        }),
      })
    );
    expect(resetRes.status).toBe(200);

    const after = await db
      .select({
        role: users.role,
        emailVerified: users.emailVerified,
      })
      .from(users)
      .where(eq(users.email, "owner@example.com"))
      .limit(1);
    expect(after[0]?.emailVerified).toBeTruthy();
    expect(after[0]?.role).toBe("owner");

    await expect(
      authorizeCredentials({
        email: "owner@example.com",
        password: "verified-pass-2",
      })
    ).resolves.toMatchObject({ role: "owner" });
  });

  it("invalidates prior JWT stamps and deletes adapter sessions on reset", async () => {
    const { db, users, sessions } = await import("@/lib/db");
    const { POST: register } = await import("@/app/api/auth/register/route");
    const { POST: forgot } = await import(
      "@/app/api/auth/forgot-password/route"
    );
    const { POST: reset } = await import("@/app/api/auth/reset-password/route");
    const { authorizeCredentials } = await import("@/lib/auth/credentials");
    const { isPasswordSessionStale, passwordStampFromUser } = await import(
      "@/lib/auth/password-session"
    );

    await register(
      new Request("http://x/api/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "victim@example.com",
          password: "attacker-pass-1",
        }),
      })
    );

    const attackerSession = await authorizeCredentials({
      email: "victim@example.com",
      password: "attacker-pass-1",
    });
    expect(attackerSession).toBeTruthy();
    const oldPwdAt = passwordStampFromUser(attackerSession!.passwordUpdatedAt);

    const userRows = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, "victim@example.com"))
      .limit(1);
    const userId = userRows[0]!.id;

    await db.insert(sessions).values({
      sessionToken: "adapter-session-before-reset",
      userId,
      expires: new Date(Date.now() + 86_400_000),
    });

    await forgot(
      new Request("http://x/api/auth/forgot-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "victim@example.com" }),
      })
    );
    const rawToken = new URL(
      (sendPasswordResetEmail.mock.calls[0][0] as { url: string }).url
    ).searchParams.get("token")!;

    const resetRes = await reset(
      new Request("http://x/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "victim@example.com",
          token: rawToken,
          password: "victim-new-pass-9",
        }),
      })
    );
    expect(resetRes.status).toBe(200);

    const after = await db
      .select({ passwordUpdatedAt: users.passwordUpdatedAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    expect(after[0]?.passwordUpdatedAt).toBeTruthy();
    expect(isPasswordSessionStale(oldPwdAt, after[0]!.passwordUpdatedAt)).toBe(
      true
    );

    expect(await db.select().from(sessions)).toHaveLength(0);

    await expect(
      authorizeCredentials({
        email: "victim@example.com",
        password: "attacker-pass-1",
      })
    ).resolves.toBeNull();

    const victimLogin = await authorizeCredentials({
      email: "victim@example.com",
      password: "victim-new-pass-9",
    });
    expect(victimLogin).toMatchObject({ email: "victim@example.com" });
    expect(
      isPasswordSessionStale(
        passwordStampFromUser(victimLogin!.passwordUpdatedAt),
        after[0]!.passwordUpdatedAt
      )
    ).toBe(false);
  });
});
