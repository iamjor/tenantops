import { z } from "zod";
import { api } from "@/server/http/api";
import { connectionView, getConnection, updateConnection } from "@/server/workspace/service";
import { workspaceAccess } from "@/server/rbac/access";
import { certificateInfo } from "@/server/microsoft/credentials";

export const GET = api({ auth: "user" }, async ({ actor, param }) => {
  const ws = await param("ws");
  const { connection, mode } = await getConnection(actor, ws);
  const access = await workspaceAccess(actor, ws);
  const canManage = access.capabilities.has("connector.manage");
  return {
    mode,
    canManage,
    connection: connectionView(connection, canManage),
    certificates: canManage
      ? {
          read: connection.readCertRef ? certificateInfo(connection.readCertRef) : null,
          write: connection.writeCertRef ? certificateInfo(connection.writeCertRef) : null,
          adminStorage: connection.adminStorageCertRef
            ? certificateInfo(connection.adminStorageCertRef)
            : null,
        }
      : null,
  };
});

const uuidOrEmpty = z.union([z.uuid(), z.literal(""), z.null()]).optional();
const body = z
  .object({
    displayName: z.string().max(120),
    tenantId: uuidOrEmpty,
    sharepointHost: z.string().max(120).nullish(),
    exchangeOrganization: z.string().max(120).nullish(),
    readClientId: uuidOrEmpty,
    readCertRef: z.string().max(300).nullish(),
    writeClientId: uuidOrEmpty,
    writeCertRef: z.string().max(300).nullish(),
    adminStorageClientId: uuidOrEmpty,
    adminStorageCertRef: z.string().max(300).nullish(),
    versionReportLocation: z.string().max(400).nullish(),
    writesEnabled: z.boolean().optional(),
    version: z.number().int(),
  })
  .strict();

export const PUT = api({ auth: "user", body }, async ({ body, actor, param }) => {
  const c = await updateConnection(actor, await param("ws"), {
    ...body,
    tenantId: body.tenantId || null,
    readClientId: body.readClientId || null,
    writeClientId: body.writeClientId || null,
    adminStorageClientId: body.adminStorageClientId || null,
  });
  return connectionView(c, true);
});
