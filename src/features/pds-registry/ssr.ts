import { render } from "svelte/server";
import type { ComponentProps } from "svelte";
import QualificationForm from "./QualificationForm.svelte";

export const renderQualificationForm = (
  props: ComponentProps<typeof QualificationForm>,
) => render(QualificationForm, { props });
