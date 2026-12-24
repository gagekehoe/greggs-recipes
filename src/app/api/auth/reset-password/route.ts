import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  hashPassword,
  MIN_PASSWORD_LENGTH,
  normalizeEmail,
  pickCanonicalEmailSurvivor,
  sqlEmailEqualsNormalized,
  validatePassword,
} from "@/lib/auth/password";
import { mergeDuplicateEmailAccounts } from "@/lib/auth/duplicate-email-content";
import { consumePasswordResetToken } from "@/lib/auth/password-reset";
import { ensureOwnerRole } from "@/lib/auth/owner-bootstrap";
import { isRole } from "@/lib/auth/roles";
import { db, isDatabaseConfigured, sessions, users } from "@/lib/db";
import type { Role } from "@/lib/db/schema";

const schema = z.object({
  email: z.string().email(),
  token: z.string().min(1),
  password: z.string().min(MIN_PASSWORD_LENGTH).max(200),
});

export async function POST(request: Request) {
  if (!isDatabaseConfigured()) {
    return NextResponse.json(
      { error: "Password reset is temporarily unavailable." },
      { status: 503 }
    );
  }

  let json: unknown;
  try {
    json = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: `Enter a valid reset link and a password of at least ${MIN_PASSWORD_LENGTH} characters.`,
      },
      { status: 400 }
    );
  }

  const email = normalizeEmail(parsed.data.email);
  const passwordError = validatePassword(parsed.data.password);
  if (passwordError) {
    return NextResponse.json({ error: passwordError }, { status: 400 });
  }

  const valid = await consumePasswordResetToken(email, parsed.data.token);
  if (!valid) {
    return NextResponse.json(
      {
        error:
          "This reset link is invalid or expired. Request a new one from Forgot password.",
      },
      { status: 400 }
    );
  }

  const existing = (await db
    .select({
      id: users.id,
      email: users.email,
      passwordHash: users.passwordHash,
      role: users.role,
      name: users.name,
      image: users.image,
    })
    .from(users)
    .where(sqlEmailEqualsNormalized(users.email, email))) as Array<{
    id: string;
    email: string;
    passwordHash: string | null;
    role: Role;
    name: string | null;
    image: string | null;
  }>;

  if (!existing[0]) {
    return NextResponse.json(
      { error: "No account found for that email." },
      { status: 404 }
    );
  }

  // Mixed-case Auth.js leftover + lowercase register share one inbox. Stamping
  // the new hash on every match leaves two password-loginable ids and a
  // non-deterministic session (empty legacy row → looks like recipe lockout).
  // Canonicalize: one survivor keeps the password; siblings lose theirs.
  // Move recipes/reviews/comments/shares onto the survivor first — otherwise
  // the leftover Auth.js id (often the one that published) is unreachable.
  const survivor = pickCanonicalEmailSurvivor(existing);
  await mergeDuplicateEmailAccounts(
    {
      id: survivor.id,
      email: survivor.email,
      role: isRole(survivor.role) ? survivor.role : "viewer",
      name: survivor.name,
      image: survivor.image,
    },
    existing
      .filter((row) => row.id !== survivor.id)
      .map((row) => ({
        id: row.id,
        email: row.email,
        role: isRole(row.role) ? row.role : "viewer",
        name: row.name,
        image: row.image,
      }))
  );
  const passwordHash = await hashPassword(parsed.data.password);
  const passwordUpdatedAt = new Date();

  await db
    .update(users)
    .set({ passwordHash, emailVerified: passwordUpdatedAt, passwordUpdatedAt })
    .where(eq(users.id, survivor.id));
  await db.delete(sessions).where(eq(sessions.userId, survivor.id));
  await ensureOwnerRole(survivor.id, survivor.email);

  for (const row of existing) {
    if (row.id === survivor.id) continue;
    await db
      .update(users)
      .set({
        passwordHash: null,
        passwordUpdatedAt,
        // Inbox proven via the shared reset token — mark verified on siblings
        // too so leftover Auth.js rows are not stuck unverified forever.
        emailVerified: passwordUpdatedAt,
        // Privileges already copied onto the survivor. Leaving cook/admin/owner
        // on this passwordless id lets a later reset undo a People demotion.
        role: "viewer",
      })
      .where(eq(users.id, row.id));
    await db.delete(sessions).where(eq(sessions.userId, row.id));
  }

  return NextResponse.json({ ok: true });
}
