import { z } from "zod";

const id = z.string().uuid().transform(value => value.toLowerCase());
const name = z.string().trim().min(1).max(100);
const level = z.enum(["none", "read", "write"]);
export const localOwnerEmail = "owner@local";
const grant = z.strictObject({ node_id: id, level });
const person = z.strictObject({
  issuer: z.string().url(),
  subject: z.string().min(1),
  email: z.string().trim().pipe(z.union([z.literal(localOwnerEmail), z.string().email().max(255)])),
  name,
  admin: z.boolean(),
  grants: z.array(grant),
  take_over: z.boolean().default(false),
});
const key = z.strictObject({
  agent_id: name,
  name,
  scope: z.enum(["read", "write"]),
  access_scope: z.enum(["all", "branches"]),
  grants: z.array(grant),
});
const adoption = grant.extend({
  id,
  subject: z.enum(["user", "key", "group", "everyone"]),
  subject_id: id.optional(),
}).refine(row => row.subject === "everyone" ? row.subject_id === undefined : row.subject_id !== undefined);

export const descriptionSchema = z.strictObject({
  people: z.array(person),
  keys: z.array(key),
  adopt: z.array(adoption).default([]),
});
export const applySchema = descriptionSchema.extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
export type Description = z.infer<typeof descriptionSchema>;

export function fail(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

export function validateDescription(input: Description, issuer: string | undefined) {
  const unique = (values: string[]) => new Set(values).size === values.length;
  if (!input.people.some(row => row.admin)) fail(400, "At least one Admin must be described");
  if (!issuer || input.people.some(row => row.issuer !== issuer)) fail(400, "Issuer must match the configured issuer");
  if (!unique(input.people.map(row => row.subject)) ||
      !unique(input.people.map(row => row.email.toLowerCase())) ||
      !unique(input.keys.map(row => row.agent_id)) ||
      !unique(input.adopt.map(row => row.id)) ||
      [...input.people, ...input.keys].some(row => !unique(row.grants.map(grant => grant.node_id))) ||
      input.keys.some(row => row.access_scope === "all" && row.grants.length)) {
    fail(400, "Repeated or incompatible permission entries");
  }
}
