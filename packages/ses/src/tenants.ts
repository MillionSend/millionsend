import {
  CreateTenantCommand,
  type CreateTenantCommandOutput,
  CreateTenantResourceAssociationCommand,
  DeleteTenantCommand,
  DeleteTenantResourceAssociationCommand,
  GetReputationEntityCommand,
  type GetReputationEntityCommandOutput,
  GetTenantCommand,
  type GetTenantCommandOutput,
  type ReputationEntity,
  UpdateReputationEntityCustomerManagedStatusCommand,
} from "@aws-sdk/client-sesv2";
import type { TenantSendingStatus } from "@millionsend/core";

/**
 * SES tenant management: one tenant per team so SES tracks reputation and
 * suppression per customer instead of per account. A send that names a
 * tenant only succeeds when its identity AND configuration set are
 * associated with it, so association is a precondition, not a nicety.
 *
 * Reputation policies are not set here: SES gives every new tenant its
 * Standard policy, which stops the tenant by itself on a high-severity
 * finding (hard bounces around 15%, measured over as little as a few hundred
 * emails).
 */

export type TenantCommand =
  | CreateTenantCommand
  | GetTenantCommand
  | GetReputationEntityCommand
  | DeleteTenantCommand
  | CreateTenantResourceAssociationCommand
  | DeleteTenantResourceAssociationCommand
  | UpdateReputationEntityCustomerManagedStatusCommand;

export interface SesTenantClient {
  send(command: TenantCommand): Promise<unknown>;
}

const errorName = (error: unknown): string | undefined => (error as { name?: string }).name;

/** Account id is the 5th segment of any SES ARN: arn:aws:ses:<region>:<account>:… */
function accountIdFromArn(arn: string | undefined): string {
  const accountId = arn?.split(":")[4];
  if (!accountId) throw new Error("SES tenant response carried no ARN");
  return accountId;
}

export const identityArn = (region: string, accountId: string, identity: string): string =>
  `arn:aws:ses:${region}:${accountId}:identity/${identity}`;
export const configurationSetArn = (region: string, accountId: string, name: string): string =>
  `arn:aws:ses:${region}:${accountId}:configuration-set/${name}`;

/** Creates the tenant, or adopts the existing one; either way returns the account id. */
export async function ensureTenant(
  client: SesTenantClient,
  params: { tenantName: string },
): Promise<{ accountId: string }> {
  try {
    const out = (await client.send(
      new CreateTenantCommand({ TenantName: params.tenantName }),
    )) as CreateTenantCommandOutput;
    return { accountId: accountIdFromArn(out.TenantArn) };
  } catch (error) {
    if (errorName(error) !== "AlreadyExistsException") throw error;
    const out = (await client.send(
      new GetTenantCommand({ TenantName: params.tenantName }),
    )) as GetTenantCommandOutput;
    return { accountId: accountIdFromArn(out.Tenant?.TenantArn) };
  }
}

/** Associates the domain identity and (when set) the shared configuration set. */
export async function associateTenantResources(
  client: SesTenantClient,
  params: {
    tenantName: string;
    accountId: string;
    region: string;
    identity: string;
    configurationSet?: string | undefined;
  },
): Promise<void> {
  const arns = [
    identityArn(params.region, params.accountId, params.identity),
    ...(params.configurationSet
      ? [configurationSetArn(params.region, params.accountId, params.configurationSet)]
      : []),
  ];
  for (const ResourceArn of arns) {
    try {
      await client.send(
        new CreateTenantResourceAssociationCommand({ TenantName: params.tenantName, ResourceArn }),
      );
    } catch (error) {
      if (errorName(error) !== "AlreadyExistsException") throw error;
    }
  }
}

/** ensureTenant + associateTenantResources for one domain of one team. */
export async function provisionDomainTenant(
  client: SesTenantClient,
  params: { teamId: string; region: string; domain: string; configurationSet?: string | undefined },
): Promise<void> {
  const { accountId } = await ensureTenant(client, { tenantName: params.teamId });
  await associateTenantResources(client, {
    tenantName: params.teamId,
    accountId,
    region: params.region,
    identity: params.domain,
    configurationSet: params.configurationSet,
  });
}

/** Drops the identity's association; a tenant or association already gone is fine. */
export async function disassociateIdentity(
  client: SesTenantClient,
  params: { tenantName: string; region: string; identity: string },
): Promise<void> {
  try {
    const out = (await client.send(
      new GetTenantCommand({ TenantName: params.tenantName }),
    )) as GetTenantCommandOutput;
    await client.send(
      new DeleteTenantResourceAssociationCommand({
        TenantName: params.tenantName,
        ResourceArn: identityArn(
          params.region,
          accountIdFromArn(out.Tenant?.TenantArn),
          params.identity,
        ),
      }),
    );
  } catch (error) {
    if (errorName(error) !== "NotFoundException") throw error;
  }
}

export async function deleteTenant(
  client: SesTenantClient,
  params: { tenantName: string },
): Promise<void> {
  try {
    await client.send(new DeleteTenantCommand({ TenantName: params.tenantName }));
  } catch (error) {
    if (errorName(error) !== "NotFoundException") throw error;
  }
}

/** Who stops a tenant's mail: our own hold, or SES (its reputation policy, or AWS itself). */
export type TenantStop = "ours" | "ses";

// SES's reputation policy writes the same customer-managed status we do, and
// only the cause tells them apart. Read from live tenants on 2026-12-29:
// "Status manually updated." after our update, "Entity is evaluated to be
// ENABLED by configured standard reputation policy and evaluated reputation
// findings" after the policy's. AWS documents neither text, so each reader
// below matches the one whose absence is the safe answer for it.
const SET_THROUGH_API = /manually updated/i;
const SET_BY_POLICY = /reputation policy/i;

async function readTenant(client: SesTenantClient, tenantName: string) {
  const out = (await client.send(
    new GetTenantCommand({ TenantName: tenantName }),
  )) as GetTenantCommandOutput;
  return out.Tenant;
}

/** The tenant's reputation entity; undefined under an IAM policy from before ses:GetReputationEntity was asked for. */
async function readReputation(
  client: SesTenantClient,
  tenantArn: string | undefined,
): Promise<ReputationEntity | undefined> {
  try {
    const out = (await client.send(
      new GetReputationEntityCommand({
        ReputationEntityType: "RESOURCE",
        ReputationEntityReference: tenantArn,
      }),
    )) as GetReputationEntityCommandOutput;
    return out.ReputationEntity;
  } catch (error) {
    const name = errorName(error);
    if (name !== "AccessDeniedException" && name !== "NotFoundException") throw error;
    console.warn(
      `ses tenant: ses:GetReputationEntity answered ${name}; reading the tenant's own status, which may leave out a hold AWS made`,
    );
    return undefined;
  }
}

/**
 * Sets the tenant's customer-managed sending status. The reputation entity is
 * addressed by the ARN GetTenant returns, which carries an id SES assigns.
 * ENABLED lifts our own hold alone: a tenant an operator REINSTATED keeps
 * that, and one SES's reputation policy stopped stays stopped, so a retry
 * that comes back to a region already settled never undoes either. Lifting
 * SES's pause takes REINSTATED, which overrides its reputation findings
 * until they resolve and is for an operator to choose. True when the policy
 * has the tenant stopped: DISABLED writes over its cause, so the caller has
 * to remember it.
 */
export async function setTenantSendingStatus(
  client: SesTenantClient,
  params: { tenantName: string; status: TenantSendingStatus | "REINSTATED" },
): Promise<boolean> {
  const arn = (await readTenant(client, params.tenantName))?.TenantArn;
  if (!arn) throw new Error("SES tenant response carried no ARN");
  let byPolicy = false;
  if (params.status !== "REINSTATED") {
    const entity = await readReputation(client, arn).catch((error: unknown) => {
      // A suspension never waits on a read.
      if (params.status === "DISABLED") return undefined;
      throw error;
    });
    const held = entity?.CustomerManagedStatus;
    byPolicy = held?.Status === "DISABLED" && SET_BY_POLICY.test(held.Cause ?? "");
    if (params.status === "ENABLED" && (byPolicy || held?.Status === "REINSTATED")) return byPolicy;
  }
  await client.send(
    new UpdateReputationEntityCustomerManagedStatusCommand({
      ReputationEntityType: "RESOURCE",
      ReputationEntityReference: arn,
      SendingStatus: params.status,
    }),
  );
  return byPolicy;
}

/**
 * Who stops the tenant's mail, the customer-managed status and SES's own
 * combined; null while SES takes it. A tenant AWS Trust & Safety stopped
 * stays DISABLED whatever setTenantSendingStatus sets, and that call still
 * succeeds: read this after it.
 */
export async function tenantStop(
  client: SesTenantClient,
  params: { tenantName: string },
): Promise<TenantStop | null> {
  const tenant = await readTenant(client, params.tenantName);
  const entity = await readReputation(client, tenant?.TenantArn);
  // AWS does not say the tenant's own status includes a hold it made, so it only stands in.
  if ((entity?.SendingStatusAggregate ?? tenant?.SendingStatus) !== "DISABLED") return null;
  const own = entity?.CustomerManagedStatus;
  return own?.Status === "DISABLED" &&
    SET_THROUGH_API.test(own.Cause ?? "") &&
    entity?.AwsSesManagedStatus?.Status !== "DISABLED"
    ? "ours"
    : "ses";
}
