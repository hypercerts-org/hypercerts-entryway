import { z } from "zod";
import { hostedLabel } from "./hosted-domain.js";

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
  // Any matching domain may host the handle: nested domains share a suffix.
  const hosted = domains.some((domain) => {
    const label = hostedLabel(handle, domain);
    return (
      label !== null &&
      !label.includes(".") &&
      label.length >= 3 &&
      label.length <= 18
    );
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
