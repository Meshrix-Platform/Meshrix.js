import { createHash } from "node:crypto";

import {
  MANAGED_ENDPOINT_ID_PATTERN, MANAGED_REQUEST_ID_PATTERN, MANAGED_TASK_IDENTITY_DOMAIN
} from "@meshrix/contracts/managed-endpoints";

function identityPart(value: string, field: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw Object.assign(new Error(`Field ${field} is invalid.`), { code: "managed_task_identity_invalid" });
  }
  return value;
}

/// Deterministic task identity for one scoped idempotent submission. The
/// exact preimage is UTF-8 of MANAGED_TASK_IDENTITY_DOMAIN, tenantId, NUL,
/// organizationId, NUL and requestId; the identity is `mtask_` followed by the
/// lowercase hexadecimal SHA-256 digest. Tenant, organization and request ids
/// cannot contain NUL, so the preimage is unambiguous and portable across
/// implementations. Existing randomly allocated tasks remain valid opaque
/// identities; new admissions use this derivation so signing authorities can
/// commit to the delivered task identity before submission.
export function managedTaskIdForRequest(tenantId: string, organizationId: string, requestId: string): string {
  const tenant = identityPart(tenantId, "tenantId", MANAGED_ENDPOINT_ID_PATTERN);
  const organization = identityPart(organizationId, "organizationId", MANAGED_ENDPOINT_ID_PATTERN);
  const request = identityPart(requestId, "requestId", MANAGED_REQUEST_ID_PATTERN);
  const digest = createHash("sha256")
    .update(MANAGED_TASK_IDENTITY_DOMAIN, "utf8")
    .update(tenant, "utf8")
    .update("\0", "utf8")
    .update(organization, "utf8")
    .update("\0", "utf8")
    .update(request, "utf8")
    .digest("hex");
  return `mtask_${digest}`;
}
