import { adminDestination } from "./console-admin-destination";
import { computed, type ComputedRef, type Ref } from "vue";
import type { RouteLocationNormalizedLoaded } from "vue-router";
import type { consoleMessages } from "../i18n/console";

type ConsoleShellRouteMessages = (typeof consoleMessages)[keyof typeof consoleMessages];

type LabeledTab = {
  id: string;
  label: string;
};

type ConsoleShellRouteControllerOptions = {
  adminView: Ref<string>;
  currentView: Ref<string>;
  debugTab: Ref<string>;
  msg: ComputedRef<ConsoleShellRouteMessages>;
  route: RouteLocationNormalizedLoaded;
};

function adminRouteTitle(adminView: string, messages: ConsoleShellRouteMessages) : any {
  switch (adminView) {
    case "rolesAndTeams":
      return messages.nav.rolesAndTeams;
    case "recordingGovernance":
      return messages.nav.recordingGovernance;
    case "operationPermission":
      return messages.nav.operationPermission;
    case "tools":
    case "toolList":
      return messages.nav.toolList;
    case "toolGovernance":
      return messages.nav.toolGovernance;
    case "toolStats":
      return messages.nav.toolStats;
    case "upstreamServices":
      return messages.nav.upstreamServices;
    case "upstreamServicePublish":
      return messages.nav.upstreamServicePublish;
    case "jobs":
      return messages.nav.jobs;
    case "logs":
      return messages.nav.logs;
    case "opsMonitor":
      return messages.nav.opsMonitor;
    case "managedEndpoints":
      return messages.nav.managedEndpoints;
    case "strategyManagement":
      return messages.nav.strategyManagement;
    case "tagManagement":
      return messages.nav.tagManagement;
    case "organizationGovernance":
      return messages.nav.organizationGovernance;
    case "apiKeyDistribution":
      return messages.nav.apiKeyDistribution;
    case "versionRelease":
      return messages.nav.versionRelease;
    case "versionAssembly":
      return messages.nav.versionAssembly;
    case "productionHealth":
      return messages.nav.productionHealth;
    case "modules":
      return messages.title.modules;
    case "storage":
      return messages.title.storage;
    default:
      return messages.title.admin;
  }
}

function routeViewTitle(view: string, messages: ConsoleShellRouteMessages) : any {
  switch (view) {
    case "dashboard":
      return messages.nav.dashboard;
    case "approval":
      return messages.nav.approvalFlow;
    case "workspaces":
      return messages.nav.workspaces;
    case "debug":
      return messages.nav.debugPanel;
    default:
      return "";
  }
}

export function createConsoleShellRouteController(options: ConsoleShellRouteControllerOptions) : any {
  const activeRouteView: any = computed(() : any => String(options.route.meta?.viewId || options.currentView.value));
  const activeRouteDebugTab: any = computed(() : any => String(options.route.params.tab || options.debugTab.value));
  const activeRouteAdminView: any = computed(() : any => String(options.route.meta?.adminView || options.adminView.value));
  const activeRouteFullPath: any = computed(() : any => options.route.fullPath);

  const localizedViewTitle: any = computed(() : any => {
    const messages: any = options.msg.value;
    const contributedTitle: any = String(options.route.meta?.title || "").trim();
    if (contributedTitle) return contributedTitle;
    if (activeRouteView.value === "admin") {
      return adminRouteTitle(adminDestination(activeRouteAdminView.value, options.route.query).id, messages);
    }
    return routeViewTitle(activeRouteView.value, messages);
  });

  function localizedDebugTabLabel(tab: LabeledTab) : any {
    switch (tab.id) {
      case "gatewayReview":
        return options.msg.value.nav.gatewayReview;
      default:
        return tab.label;
    }
  }

  return {
    activeRouteAdminView,
    activeRouteDebugTab,
    activeRouteFullPath,
    activeRouteView,
    localizedDebugTabLabel,
    localizedViewTitle,
  };
}
