import type { ComponentProps } from "svelte";
import { render } from "svelte/server";
import PreviewIndex from "./PreviewIndex.svelte";

export const renderPreviewIndex = (
  props: ComponentProps<typeof PreviewIndex>,
) => render(PreviewIndex, { props });
