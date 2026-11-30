import {
  closePublicAuditQuotaPool,
  consumePublicAuditGatewayNonce,
} from "./public-audit-quota";

async function run(): Promise<void> {
  const nonce = process.env.PUBLIC_AUDIT_GATEWAY_NONCE;
  if (!nonce) throw new Error("PUBLIC_AUDIT_GATEWAY_NONCE is required.");
  try {
    const accepted = await consumePublicAuditGatewayNonce(nonce);
    process.stdout.write(`${JSON.stringify({ accepted })}\n`);
  } finally {
    await closePublicAuditQuotaPool();
  }
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
