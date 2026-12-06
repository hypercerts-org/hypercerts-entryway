import { render } from "svelte/server";
import type { ComponentProps } from "svelte";
import Incoming from "./Incoming.svelte";
import IncomingOutcome from "./IncomingOutcome.svelte";

export const renderIncoming = (props: ComponentProps<typeof Incoming>) =>
  render(Incoming, { props });
export const renderIncomingOutcome = (
  props: ComponentProps<typeof IncomingOutcome>,
) => render(IncomingOutcome, { props });
