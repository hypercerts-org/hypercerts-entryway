import { z } from "zod";

export const accountEmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(254))
  .refine((email) => email.indexOf("@") <= 64, {
    message: "The part before @ must contain at most 64 characters",
  });

export function validateHostedHandle(
  handle: string,
  domains: readonly string[],
): void {
  // Configured domains may include or omit the leading dot. Require that separator
  // so aliceexample.test cannot match example.test, and exclude it from the label.
  // Any matching domain may host the handle: nested domains share a suffix.
  const hosted = domains.some((candidate) => {
    const domain = candidate.startsWith(".") ? candidate : `.${candidate}`;
    if (!handle.endsWith(domain)) return false;
    const label = handle.slice(0, -domain.length);
    return !label.includes(".") && label.length >= 3 && label.length <= 18;
  });
  if (!hosted) throw new Error("InvalidHandle");
}

export const registrationInputSchema = z.strictObject({
  email: accountEmailSchema,
  handle: z.string(),
  pdsId: z.string(),
  pdsSelection: z.enum(["implicit", "explicit"]).optional(),
  recoveryKey: z.string().nullable().optional(),
  inviteCode: z.string().optional(),
});

export type RegistrationInput = z.infer<typeof registrationInputSchema>;
