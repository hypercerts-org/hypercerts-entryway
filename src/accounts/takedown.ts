import { HttpError } from "../http/http-error.mjs";
import type { AccountRow } from "./types.js";

/** The one question every sign-in and account-management path asks. */
export const isTakenDown = (row: Pick<AccountRow, "takedownRef">): boolean =>
  row.takedownRef !== undefined;

export const accountTakenDown = (): HttpError =>
  new HttpError(401, "AccountTakedown", "Account has been taken down");

/** Shown on pages where a taken-down account's owner tried to sign in. */
export const takenDownMessage = "This account has been taken down.";
