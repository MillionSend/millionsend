import { describe, expect, it } from "vitest";
import {
  associateTenantResources,
  deleteTenant,
  disassociateIdentity,
  ensureTenant,
  type SesTenantClient,
  setTenantSendingStatus,
  tenantStop,
} from "../src/tenants.js";

const ARN = "arn:aws:ses:us-east-1:123456789012:tenant/team-1";
const named = (name: string) => Object.assign(new Error(name), { name });

/** Records every command; per-command answers or errors are injected. */
function fakeClient(behaviour: Record<string, unknown | Error> = {}) {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const client: SesTenantClient = {
    async send(command) {
      const name = command.constructor.name;
      calls.push({ name, input: (command as unknown as { input: Record<string, unknown> }).input });
      const answer = behaviour[name];
      if (answer instanceof Error) throw answer;
      return answer ?? {};
    },
  };
  return { client, calls };
}

describe("ensureTenant", () => {
  it("creates the tenant and reads the account id off its ARN", async () => {
    const { client, calls } = fakeClient({ CreateTenantCommand: { TenantArn: ARN } });
    expect(await ensureTenant(client, { tenantName: "team-1" })).toEqual({
      accountId: "123456789012",
    });
    expect(calls.map((c) => c.name)).toEqual(["CreateTenantCommand"]);
    expect(calls[0]?.input).toEqual({ TenantName: "team-1" });
  });

  it("adopts an existing tenant instead of failing", async () => {
    const { client, calls } = fakeClient({
      CreateTenantCommand: named("AlreadyExistsException"),
      GetTenantCommand: { Tenant: { TenantArn: ARN } },
    });
    expect(await ensureTenant(client, { tenantName: "team-1" })).toEqual({
      accountId: "123456789012",
    });
    expect(calls.map((c) => c.name)).toEqual(["CreateTenantCommand", "GetTenantCommand"]);
  });

  it("propagates other errors and refuses a response without an ARN", async () => {
    await expect(
      ensureTenant(fakeClient({ CreateTenantCommand: named("TooManyRequestsException") }).client, {
        tenantName: "team-1",
      }),
    ).rejects.toMatchObject({ name: "TooManyRequestsException" });
    await expect(ensureTenant(fakeClient().client, { tenantName: "team-1" })).rejects.toThrow(
      /no ARN/,
    );
  });
});

describe("associateTenantResources", () => {
  it("associates the identity and the configuration set by ARN, tolerating repeats", async () => {
    const { client, calls } = fakeClient();
    await associateTenantResources(client, {
      tenantName: "team-1",
      accountId: "123456789012",
      region: "sa-east-1",
      identity: "mail.acme.dev",
      configurationSet: "millionsend",
    });
    expect(calls.map((c) => c.input.ResourceArn)).toEqual([
      "arn:aws:ses:sa-east-1:123456789012:identity/mail.acme.dev",
      "arn:aws:ses:sa-east-1:123456789012:configuration-set/millionsend",
    ]);
    // Re-running is idempotent: AlreadyExists is the expected answer.
    const again = fakeClient({
      CreateTenantResourceAssociationCommand: named("AlreadyExistsException"),
    });
    await associateTenantResources(again.client, {
      tenantName: "team-1",
      accountId: "123456789012",
      region: "sa-east-1",
      identity: "mail.acme.dev",
    });
    expect(again.calls).toHaveLength(1);
  });
});

describe("disassociateIdentity / deleteTenant", () => {
  it("detaches the identity using the tenant's account id", async () => {
    const { client, calls } = fakeClient({ GetTenantCommand: { Tenant: { TenantArn: ARN } } });
    await disassociateIdentity(client, {
      tenantName: "team-1",
      region: "us-east-1",
      identity: "acme.dev",
    });
    expect(calls.map((c) => c.name)).toEqual([
      "GetTenantCommand",
      "DeleteTenantResourceAssociationCommand",
    ]);
    expect(calls[1]?.input).toEqual({
      TenantName: "team-1",
      ResourceArn: "arn:aws:ses:us-east-1:123456789012:identity/acme.dev",
    });
  });

  it("treats a tenant or association already gone as done", async () => {
    await expect(
      disassociateIdentity(fakeClient({ GetTenantCommand: named("NotFoundException") }).client, {
        tenantName: "team-1",
        region: "us-east-1",
        identity: "acme.dev",
      }),
    ).resolves.toBeUndefined();
    await expect(
      deleteTenant(fakeClient({ DeleteTenantCommand: named("NotFoundException") }).client, {
        tenantName: "team-1",
      }),
    ).resolves.toBeUndefined();
    await expect(
      deleteTenant(fakeClient({ DeleteTenantCommand: named("BadRequestException") }).client, {
        tenantName: "team-1",
      }),
    ).rejects.toMatchObject({ name: "BadRequestException" });
  });
});

describe("setTenantSendingStatus", () => {
  it("addresses the tenant by the ARN GetTenant returns", async () => {
    const tenantArn = `${ARN}/tn-a96eac8820300bbb2fa111b73603b`;
    const { client, calls } = fakeClient({
      GetTenantCommand: { Tenant: { TenantArn: tenantArn } },
    });
    await setTenantSendingStatus(client, { tenantName: "team-1", status: "DISABLED" });
    expect(calls.filter((c) => c.name !== "GetReputationEntityCommand")).toEqual([
      { name: "GetTenantCommand", input: { TenantName: "team-1" } },
      {
        name: "UpdateReputationEntityCustomerManagedStatusCommand",
        input: {
          ReputationEntityType: "RESOURCE",
          ReputationEntityReference: tenantArn,
          SendingStatus: "DISABLED",
        },
      },
    ]);
  });

  it("propagates a missing tenant instead of updating nothing", async () => {
    const { client, calls } = fakeClient({ GetTenantCommand: named("NotFoundException") });
    await expect(
      setTenantSendingStatus(client, { tenantName: "team-1", status: "ENABLED" }),
    ).rejects.toMatchObject({ name: "NotFoundException" });
    expect(calls).toHaveLength(1);
  });
});

// Causes as live tenants answered them on 2026-12-29.
const BY_HAND = "Status manually updated.";
const BY_POLICY =
  "Entity is evaluated to be DISABLED by configured standard reputation policy and evaluated reputation findings";

function entityClient(ReputationEntity: Record<string, unknown> | Error) {
  return fakeClient({
    GetTenantCommand: { Tenant: { TenantArn: ARN, SendingStatus: "DISABLED" } },
    GetReputationEntityCommand:
      ReputationEntity instanceof Error ? ReputationEntity : { ReputationEntity },
  });
}

it.each([
  ["our own hold", { Status: "DISABLED", Cause: BY_HAND }, true],
  ["a tenant already enabled", { Status: "ENABLED", Cause: BY_HAND }, true],
  ["a cause AWS reworded", { Status: "DISABLED", Cause: "Updated by the account" }, true],
  ["SES's reputation policy", { Status: "DISABLED", Cause: BY_POLICY }, false],
  ["an operator's REINSTATED", { Status: "REINSTATED", Cause: BY_HAND }, false],
])("ENABLED over %s", async (_what, CustomerManagedStatus, updates) => {
  const byPolicy = CustomerManagedStatus.Cause === BY_POLICY;
  const { client, calls } = entityClient({ CustomerManagedStatus });
  const params = { tenantName: "team-1", status: "ENABLED" } as const;
  expect(await setTenantSendingStatus(client, params)).toBe(byPolicy);
  expect(calls.some((c) => c.name.startsWith("Update"))).toBe(updates);
  // The operator's own choices are never second-guessed, and DISABLED says what it wrote over.
  for (const status of ["DISABLED", "REINSTATED"] as const) {
    const direct = entityClient({ CustomerManagedStatus });
    expect(await setTenantSendingStatus(direct.client, { ...params, status })).toBe(
      byPolicy && status === "DISABLED",
    );
    expect(direct.calls.at(-1)?.input).toMatchObject({ SendingStatus: status });
  }
});

it("an unreadable reputation never holds back a suspension, and makes ENABLED try again", async () => {
  const throttled = () => entityClient(named("TooManyRequestsException"));
  const { client, calls } = throttled();
  await setTenantSendingStatus(client, { tenantName: "team-1", status: "DISABLED" });
  expect(calls.at(-1)?.input).toMatchObject({ SendingStatus: "DISABLED" });
  await expect(
    setTenantSendingStatus(throttled().client, { tenantName: "team-1", status: "ENABLED" }),
  ).rejects.toMatchObject({ name: "TooManyRequestsException" });
});

it.each([
  ["sending", { SendingStatusAggregate: "REINSTATED" }, null],
  ["our hold", { CustomerManagedStatus: { Status: "DISABLED", Cause: BY_HAND } }, "ours"],
  ["SES's policy", { CustomerManagedStatus: { Status: "DISABLED", Cause: BY_POLICY } }, "ses"],
  ["a cause AWS reworded", { CustomerManagedStatus: { Status: "DISABLED", Cause: "?" } }, "ses"],
  [
    "AWS's hold beside ours",
    {
      CustomerManagedStatus: { Status: "DISABLED", Cause: BY_HAND },
      AwsSesManagedStatus: { Status: "DISABLED" },
    },
    "ses",
  ],
  ["an IAM policy without GetReputationEntity", named("AccessDeniedException"), "ses"],
])("tenantStop reads %s", async (_what, entity, expected) => {
  const { client } = entityClient(
    entity instanceof Error ? entity : { SendingStatusAggregate: "DISABLED", ...entity },
  );
  expect(await tenantStop(client, { tenantName: "team-1" })).toBe(expected);
});
