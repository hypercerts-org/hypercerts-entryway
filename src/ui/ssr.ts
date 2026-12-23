import { render } from "svelte/server";
import AccountChooser from "./AccountChooser.svelte";
import FlowError from "./FlowError.svelte";
import LearnMore from "./LearnMore.svelte";
import Notice from "./Notice.svelte";
import type { ComponentProps } from "svelte";

export function renderLearnMore(props: ComponentProps<typeof LearnMore>) {
  const { body, head } = render(LearnMore, { props });
  return { body, head };
}

export function renderAccountChooser(
  props: ComponentProps<typeof AccountChooser>,
) {
  const { body, head } = render(AccountChooser, { props });
  return { body, head };
}

export function renderFlowError(props: ComponentProps<typeof FlowError>) {
  const { body, head } = render(FlowError, { props });
  return { body, head };
}

export function renderNotice(props: ComponentProps<typeof Notice>) {
  const { body, head } = render(Notice, { props });
  return { body, head };
}
