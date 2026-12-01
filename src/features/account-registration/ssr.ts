import { render } from "svelte/server";
import type { ComponentProps } from "svelte";
import Signup from "./Signup.svelte";

export const renderSignup = (props: ComponentProps<typeof Signup>) =>
  render(Signup, { props });
