import { DietType, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { hashPassword, signToken, verifyPassword } from "../lib/auth.js";
import { STANDARD_TOKEN_TTL_SECONDS, EVAL_TOKEN_TTL_SECONDS } from "../config/env.js";

export type ProfileInput = {
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens: string[];
  city: string;
  budget: number;
};

export async function signup(input: ProfileInput & { email: string; password: string }) {
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) throw new Error("EMAIL_IN_USE");

  const user = await prisma.user.create({
    data: {
      email: input.email,
      passwordHash: await hashPassword(input.password),
      diet: input.diet as DietType,
      allergens: input.allergens,
      city: input.city,
      budget: input.budget,
      isEvalUser: false,
    },
  });
  return { user, token: signToken(user.id, STANDARD_TOKEN_TTL_SECONDS) };
}

export async function login(email: string, password: string) {
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user?.passwordHash || !(await verifyPassword(password, user.passwordHash))) {
    throw new Error("INVALID_CREDENTIALS");
  }
  return { user, token: signToken(user.id, STANDARD_TOKEN_TTL_SECONDS) };
}

export async function getProfile(userId: string) {
  return prisma.user.findUniqueOrThrow({ where: { id: userId } });
}

export async function updateProfile(userId: string, input: Partial<ProfileInput>) {
  const data: Prisma.UserUpdateInput = {};
  if (input.diet !== undefined) data.diet = input.diet as DietType;
  if (input.allergens !== undefined) data.allergens = input.allergens;
  if (input.city !== undefined) data.city = input.city;
  if (input.budget !== undefined) data.budget = input.budget;

  return prisma.user.update({ where: { id: userId }, data });
}

export async function createEvalToken(input: ProfileInput) {
  const user = await prisma.user.create({
    data: {
      email: null,
      passwordHash: null,
      isEvalUser: true,
      diet: input.diet as DietType,
      allergens: input.allergens,
      city: input.city,
      budget: input.budget,
    },
  });
  return { userId: user.id, token: signToken(user.id, EVAL_TOKEN_TTL_SECONDS) };
}
