import { computed } from "vue";
import { useRoute, type LocationQuery } from "vue-router";
import { ADMIN_ROUTE_REGISTRY } from "../router/admin-route-registry";

// These destinations share a route and its existing access policy. Keep deep
// links, breadcrumbs and the active sidebar group in agreement.
export function adminDestination(view: string, query: LocationQuery = {}) {
  if (view === "operationPermission") {
    const value = query["op.section"];
    const section = Array.isArray(value) ? value[0] : value;
    if (section === "governance") return { id: "rolesAndTeams", section: "organization" };
    if (section === "verify") return { id: "toolGovernance", section: "permission" };
  }
  const route = ADMIN_ROUTE_REGISTRY.find(entry => entry.viewKey === view);
  return { id: view, section: route?.section ?? "" };
}

export function useCurrentAdminDestination() {
  const route = useRoute();
  return computed(() => adminDestination(String(route.meta.adminView ?? ""), route.query));
}
