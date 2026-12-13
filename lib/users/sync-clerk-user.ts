// lib/users/sync-clerk-user.ts
//
// Upsert the Prisma User row for a Clerk user without crashing when the email
// is already stored on a *different* User id (User.email is @unique).
//
// That happens when the same person has an older row, e.g. from another Clerk
// instance or an earlier account. We never move or merge that older row (that
// could hand one account's merchants to another). Instead the new row gets a
// placeholder email, and an existing row keeps its current email, so the
// request still succeeds.

export type ClerkUserInput = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
};

type UserRow = { id: string; email: string };

/** Minimal slice of PrismaClient["user"] this helper needs (easy to fake in tests). */
export type UserDelegate = {
  findUnique(args: { where: { email: string }; select: { id: true; email: true } }): Promise<UserRow | null>;
  upsert(args: {
    where: { id: string };
    create: { id: string; email: string; firstName: string | null; lastName: string | null };
    update: { email?: string; firstName: string | null; lastName: string | null };
  }): Promise<UserRow>;
};

export function placeholderEmailFor(userId: string): string {
  return `clerk-${userId}@cartrenew.local`;
}

function isUniqueEmailError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const e = error as { code?: unknown; meta?: { target?: unknown } };
  if (e.code !== "P2002") return false;
  const target = e.meta?.target;
  if (Array.isArray(target)) return target.includes("email");
  if (typeof target === "string") return target.includes("email");
  return true;
}

async function upsertWith(db: UserDelegate, input: ClerkUserInput, useRealEmail: boolean) {
  const createEmail = useRealEmail ? input.email : placeholderEmailFor(input.id);
  return db.upsert({
    where: { id: input.id },
    create: {
      id: input.id,
      email: createEmail,
      firstName: input.firstName,
      lastName: input.lastName,
    },
    update: {
      ...(useRealEmail ? { email: input.email } : {}),
      firstName: input.firstName,
      lastName: input.lastName,
    },
  });
}

export async function syncClerkUser(db: UserDelegate, input: ClerkUserInput) {
  const owner = await db.findUnique({
    where: { email: input.email },
    select: { id: true, email: true },
  });
  const emailFree = !owner || owner.id === input.id;

  if (!emailFree) {
    console.warn("syncClerkUser: email already on another user row; using placeholder", {
      userId: input.id,
      otherUserId: owner.id,
    });
    return upsertWith(db, input, false);
  }

  try {
    return await upsertWith(db, input, true);
  } catch (error) {
    // Another request claimed the email between the check and the write.
    if (!isUniqueEmailError(error)) throw error;
    console.warn("syncClerkUser: email taken during upsert; using placeholder", { userId: input.id });
    return upsertWith(db, input, false);
  }
}
