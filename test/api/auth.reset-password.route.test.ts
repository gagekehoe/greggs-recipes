import { beforeEach, describe, expect, it, vi } from "vitest";

const selectLimit = vi.fn();
const updateSet = vi.fn();
const deleteWhere = vi.fn();
const consumePasswordResetToken = vi.fn();
const ensureOwnerRole = vi.fn();
const mergeDuplicateEmailAccounts = vi.fn();
let databaseConfigured = true;

vi.mock("@/lib/auth/password-reset", () => ({
  consumePasswordResetToken: (...a: unknown[]) =>
    consumePasswordResetToken(...a),
}));

vi.mock("@/lib/auth/owner-bootstrap", () => ({
  ensureOwnerRole: (...a: unknown[]) => ensureOwnerRole(...a),
}));

vi.mock("@/lib/auth/duplicate-email-content", () => ({
  mergeDuplicateEmailAccounts: (...a: unknown[]) =>
    mergeDuplicateEmailAccounts(...a),
}));

vi.mock("@/lib/db", async () => {
  const schema = await import("@/lib/db/schema");
  return {
    isDatabaseConfigured: () => databaseConfigured,
    users: schema.users,
    sessions: schema.sessions,
    db: {
      select: () => ({
        from: () => ({
          where: (...a: unknown[]) => selectLimit(...a),
        }),
      }),
      update: () => ({
        set: (values: unknown) => {
          updateSet(values);
          return {
            where: () => Promise.resolve(),
          };
        },
      }),
      delete: () => ({
        where: () => {
          deleteWhere();
          return Promise.resolve();
        },
      }),
    },
  };
});

function post(body: unknown) {
  return new Request("http://x/api/auth/reset-password", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/auth/reset-password", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    databaseConfigured = true;
    consumePasswordResetToken.mockResolvedValue(true);
    ensureOwnerRole.mockResolvedValue(undefined);
    mergeDuplicateEmailAccounts.mockResolvedValue(undefined);
    selectLimit.mockResolvedValue([
      {
        id: "u1",
        email: "cook@example.com",
        passwordHash: "old-hash",
        role: "cook",
        name: "Cook",
        image: null,
      },
    ]);
  });

  it("returns 503 when the database is unavailable", async () => {
    databaseConfigured = false;
    const { POST } = await import("@/app/api/auth/reset-password/route");
    const res = await POST(
      post({
        email: "cook@example.com",
        token: "tok",
        password: "password123",
      })
    );
    expect(res.status).toBe(503);
  });

  it("rejects invalid payloads and weak passwords", async () => {
    const { POST } = await import("@/app/api/auth/reset-password/route");

    expect(
      (
        await POST(
          new Request("http://x/api/auth/reset-password", {
            method: "POST",
            body: "{",
          })
        )
      ).status
    ).toBe(400);

    const missingToken = await POST(
      post({ email: "cook@example.com", token: "", password: "password123" })
    );
    expect(missingToken.status).toBe(400);

    const tooLong = await POST(
      post({
        email: "cook@example.com",
        token: "tok",
        password: "x".repeat(201),
      })
    );
    expect(tooLong.status).toBe(400);
  });

  it("rejects invalid or expired tokens", async () => {
    const { POST } = await import("@/app/api/auth/reset-password/route");
    consumePasswordResetToken.mockResolvedValue(false);

    const res = await POST(
      post({
        email: "cook@example.com",
        token: "bad-or-expired",
        password: "password123",
      })
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        "This reset link is invalid or expired. Request a new one from Forgot password.",
    });
    expect(updateSet).not.toHaveBeenCalled();
  });

  it("returns 404 when the token is valid but the user is gone", async () => {
    const { POST } = await import("@/app/api/auth/reset-password/route");
    consumePasswordResetToken.mockResolvedValue(true);
    selectLimit.mockResolvedValue([]);

    const res = await POST(
      post({
        email: "ghost@example.com",
        token: "tok",
        password: "password123",
      })
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: "No account found for that email.",
    });
  });

  it("sets a new password with a valid token", async () => {
    const { POST } = await import("@/app/api/auth/reset-password/route");
    consumePasswordResetToken.mockResolvedValue(true);
    selectLimit.mockResolvedValue([
      { id: "u1", email: "cook@example.com", passwordHash: "old-hash" },
    ]);

    const res = await POST(
      post({
        email: "Cook@Example.COM",
        token: "good-token",
        password: "new-password-99",
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(consumePasswordResetToken).toHaveBeenCalledWith(
      "cook@example.com",
      "good-token"
    );
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        passwordHash: expect.any(String),
        emailVerified: expect.any(Date),
        passwordUpdatedAt: expect.any(Date),
      })
    );
    const updated = updateSet.mock.calls[0][0] as {
      emailVerified: Date;
      passwordUpdatedAt: Date;
    };
    expect(updated.passwordUpdatedAt.getTime()).toBe(
      updated.emailVerified.getTime()
    );
    expect(deleteWhere).toHaveBeenCalled();
    expect(ensureOwnerRole).toHaveBeenCalledWith("u1", "cook@example.com");
  });

  it("canonicalizes case-variant duplicates onto the password-bearing survivor", async () => {
    const { POST } = await import("@/app/api/auth/reset-password/route");
    consumePasswordResetToken.mockResolvedValue(true);
    selectLimit.mockResolvedValue([
      {
        id: "u-legacy",
        email: "Cook@Example.COM",
        passwordHash: null,
        role: "cook",
        name: "Legacy Cook",
        image: null,
      },
      {
        id: "u-new",
        email: "cook@example.com",
        passwordHash: "$2a$12$alreadyhashedpasswordvalue",
        role: "viewer",
        name: "Cook",
        image: null,
      },
    ]);

    const res = await POST(
      post({
        email: "cook@example.com",
        token: "good-token",
        password: "new-password-99",
      })
    );
    expect(res.status).toBe(200);
    expect(updateSet).toHaveBeenCalledTimes(2);
    expect(updateSet).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        passwordHash: expect.any(String),
        emailVerified: expect.any(Date),
        passwordUpdatedAt: expect.any(Date),
      })
    );
    expect(updateSet.mock.calls[0][0].passwordHash).not.toBeNull();
    expect(updateSet).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        passwordHash: null,
        passwordUpdatedAt: expect.any(Date),
        emailVerified: expect.any(Date),
        role: "viewer",
      })
    );
    expect(deleteWhere).toHaveBeenCalledTimes(2);
    // Only the password-bearing survivor is the live account (Owner promote).
    expect(ensureOwnerRole).toHaveBeenCalledTimes(1);
    expect(ensureOwnerRole).toHaveBeenCalledWith("u-new", "cook@example.com");
    expect(mergeDuplicateEmailAccounts).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "u-new",
        email: "cook@example.com",
        role: "viewer",
      }),
      [
        expect.objectContaining({
          id: "u-legacy",
          email: "Cook@Example.COM",
          role: "cook",
        }),
      ]
    );
  });

  it("picks a stable survivor by id when no row has a password yet", async () => {
    const { POST } = await import("@/app/api/auth/reset-password/route");
    consumePasswordResetToken.mockResolvedValue(true);
    // Lexicographically larger id first — survivor must still be u-aaa.
    selectLimit.mockResolvedValue([
      {
        id: "u-zzz",
        email: "Cook@Example.COM",
        passwordHash: null,
        role: "viewer",
        name: null,
        image: null,
      },
      {
        id: "u-aaa",
        email: "cook@example.com",
        passwordHash: null,
        role: "viewer",
        name: null,
        image: null,
      },
    ]);

    const res = await POST(
      post({
        email: "cook@example.com",
        token: "good-token",
        password: "new-password-99",
      })
    );
    expect(res.status).toBe(200);
    expect(ensureOwnerRole).toHaveBeenCalledTimes(1);
    expect(ensureOwnerRole).toHaveBeenCalledWith("u-aaa", "cook@example.com");
    expect(updateSet.mock.calls[0][0].passwordHash).toEqual(expect.any(String));
    expect(updateSet.mock.calls[1][0].passwordHash).toBeNull();
  });
});
