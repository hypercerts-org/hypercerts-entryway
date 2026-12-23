import { render } from "svelte/server";
import type { ComponentProps } from "svelte";
import Recovery from "./Recovery.svelte";
import SetEmail from "./SetEmail.svelte";
export const renderRecovery = (props: ComponentProps<typeof Recovery>) =>
  render(Recovery, { props });
export const renderSetEmail = (props: ComponentProps<typeof SetEmail>) =>
  render(SetEmail, { props });
