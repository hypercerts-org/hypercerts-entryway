declare module "#entryway-ssr/admin" {
  export interface RenderedHtml {
    body: string;
    head: string;
  }
  export function renderAdminLogin(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderAdminShell(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderFleetOverview(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderPdsStageForm(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderPdsDetail(props: Record<string, unknown>): RenderedHtml;
  export function renderOperatorOverview(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderPdsOperatorView(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderAuthorityPage(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderAccountsPage(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderAccountDetail(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderInvitesPage(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderAdminsPage(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderOperatorGroupsPage(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderOperatorGroupDetail(
    props: Record<string, unknown>,
  ): RenderedHtml;
  export function renderClientsSettingsPage(
    props: Record<string, unknown>,
  ): RenderedHtml;
}
