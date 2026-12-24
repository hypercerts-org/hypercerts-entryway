import { createRawSnippet, type ComponentProps } from "svelte";
import { render } from "svelte/server";
import AccountDetail from "./AccountDetail.svelte";
import AccountsPage from "./AccountsPage.svelte";
import AdminLogin from "./AdminLogin.svelte";
import AdminShell from "./AdminShell.svelte";
import AdminsPage from "./AdminsPage.svelte";
import AuthorityPage from "./AuthorityPage.svelte";
import ClientsSettingsPage from "./ClientsSettingsPage.svelte";
import FleetOverview from "./FleetOverview.svelte";
import InvitesPage from "./InvitesPage.svelte";
import OperatorGroupDetail from "./OperatorGroupDetail.svelte";
import OperatorGroupsPage from "./OperatorGroupsPage.svelte";
import OperatorOverview from "./OperatorOverview.svelte";
import PdsDetail from "./PdsDetail.svelte";
import PdsOperatorView from "./PdsOperatorView.svelte";
import PdsStageForm from "./PdsStageForm.svelte";

export const renderAdminLogin = (props: ComponentProps<typeof AdminLogin>) =>
  render(AdminLogin, { props });

export const renderAdminShell = (
  props: Omit<ComponentProps<typeof AdminShell>, "content"> & {
    content: string;
  },
) => {
  const content = createRawSnippet(() => ({
    render: () => `<div>${props.content}</div>`,
  }));
  return render(AdminShell, { props: { ...props, content } });
};

export const renderFleetOverview = (
  props: ComponentProps<typeof FleetOverview>,
) => render(FleetOverview, { props });

export const renderPdsStageForm = (
  props: ComponentProps<typeof PdsStageForm>,
) => render(PdsStageForm, { props });

export const renderPdsDetail = (props: ComponentProps<typeof PdsDetail>) =>
  render(PdsDetail, { props });

export const renderOperatorOverview = (
  props: ComponentProps<typeof OperatorOverview>,
) => render(OperatorOverview, { props });

export const renderPdsOperatorView = (
  props: ComponentProps<typeof PdsOperatorView>,
) => render(PdsOperatorView, { props });

export const renderAuthorityPage = (
  props: ComponentProps<typeof AuthorityPage>,
) => render(AuthorityPage, { props });

export const renderAccountsPage = (
  props: ComponentProps<typeof AccountsPage>,
) => render(AccountsPage, { props });

export const renderAccountDetail = (
  props: ComponentProps<typeof AccountDetail>,
) => render(AccountDetail, { props });

export const renderInvitesPage = (props: ComponentProps<typeof InvitesPage>) =>
  render(InvitesPage, { props });

export const renderAdminsPage = (props: ComponentProps<typeof AdminsPage>) =>
  render(AdminsPage, { props });

export const renderOperatorGroupsPage = (
  props: ComponentProps<typeof OperatorGroupsPage>,
) => render(OperatorGroupsPage, { props });

export const renderOperatorGroupDetail = (
  props: ComponentProps<typeof OperatorGroupDetail>,
) => render(OperatorGroupDetail, { props });

export const renderClientsSettingsPage = (
  props: ComponentProps<typeof ClientsSettingsPage>,
) => render(ClientsSettingsPage, { props });
