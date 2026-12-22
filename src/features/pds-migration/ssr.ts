import MigrationResult from "./MigrationResult.svelte";
import { render } from "svelte/server";
import type { ComponentProps } from "svelte";
import MigrationPanel from "./MigrationPanel.svelte";
export const renderMigrationPanel = (
  props: ComponentProps<typeof MigrationPanel>,
) => render(MigrationPanel, { props });

export const renderMigrationResult = (
  props: ComponentProps<typeof MigrationResult>,
) => render(MigrationResult, { props });
