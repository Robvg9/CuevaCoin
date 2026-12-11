import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createHmac, webcrypto } from "node:crypto";
import vm from "node:vm";

const source = readFileSync(new URL("../supabase/functions/bc-payroll-bridge/index.ts", import.meta.url), "utf8");
const keyBytes = Buffer.alloc(32, 0x42);
const keyHex = keyBytes.toString("hex");
let syntheticPayrollKey = keyHex;
const sandbox = {
  crypto: webcrypto,
  TextEncoder,
  Deno: {
    serve() {},
    env: { get(name) { return name === "BC_PAYROLL_RECEIPT_KEY" ? syntheticPayrollKey : undefined; } },
  },
};
vm.createContext(sandbox);
vm.runInContext(stripTypeScriptTypes(source), sandbox, { filename: "bc-payroll-bridge/index.ts" });
vm.runInContext("globalThis.ccRequest = async () => globalThis.__syntheticRows", sandbox);
const signReceipt = vm.runInContext("signPayrollReceipt", sandbox);

const ids = [
  "10000000-0000-4000-8000-000000000001",
  "10000000-0000-4000-8000-000000000002",
  "10000000-0000-4000-8000-000000000003",
  "10000000-0000-4000-8000-000000000004",
  "10000000-0000-4000-8000-000000000005",
];
const [ownerId, ccId, adminId, operationId, transactionId] = ids;
const reference = "synthetic-payroll-receipt-contract";

for (const [type, amount] of [["DEPOSITO", 137.25], ["RETIRO", 42.60]]) {
  const key = type === "DEPOSITO" ? ids[4] : ids[3];
  const payload = { usuarioId: ccId, tipo: type, cantidad: amount, motivo: "synthetic QA", key, reference };
  const result = { ok: true, tipo: type, referencia_externa: reference, usuario_id: ccId, transaccion_id: transactionId, cantidad: amount };
  const row = {
    idempotency_key: key,
    admin_id: adminId,
    usuario_id: ccId,
    tipo: type,
    cantidad: amount,
    referencia_externa: reference,
    transaccion_id: transactionId,
    completada: true,
  };
  sandbox.__syntheticRows = [row];

  const receipt = await signReceipt(ownerId, operationId, payload, adminId, result);
  const cents = Math.round(amount * 100);
  const action = type === "DEPOSITO" ? "CREDIT" : "WITHDRAWAL";
  const message = ["bc-cc-payroll-v1", action, operationId, ownerId, ccId, type, String(cents), key, reference, transactionId].join("|");
  const expected = createHmac("sha256", keyBytes).update(message).digest("hex");
  assert.equal(receipt, expected, `wrong ${type} receipt bytes`);

  const wrongType = type === "DEPOSITO" ? "RETIRO" : "DEPOSITO";
  for (const badResult of [
    { ...result, ok: false },
    { ...result, tipo: wrongType },
    { ...result, cantidad: amount + 1 },
    { ...result, usuario_id: ownerId },
    { ...result, referencia_externa: "synthetic-other-reference" },
    { ...result, transaccion_id: operationId },
    { ...result, transaccion_id: "not-a-uuid" },
  ]) {
    await assert.rejects(
      signReceipt(ownerId, operationId, payload, adminId, badResult),
      /CuevaCoin no confirmó|identificador inválido|registro durable.*no coincide/,
    );
  }

  await assert.rejects(
    signReceipt(ownerId, operationId, { ...payload, cantidad: amount + 0.001 }, adminId, result),
    /importe inválido/,
  );

  for (const [field, value] of [
    ["idempotency_key", ownerId],
    ["admin_id", ownerId],
    ["usuario_id", ownerId],
    ["tipo", wrongType],
    ["cantidad", amount + 1],
    ["referencia_externa", "synthetic-other-reference"],
    ["transaccion_id", ownerId],
    ["completada", false],
  ]) {
    sandbox.__syntheticRows = [{ ...row, [field]: value }];
    await assert.rejects(
      signReceipt(ownerId, operationId, payload, adminId, result),
      /registro durable.*no coincide/,
      `accepted mismatched durable ${field}`,
    );
  }

  sandbox.__syntheticRows = [];
  await assert.rejects(
    signReceipt(ownerId, operationId, payload, adminId, result),
    /Falta el registro durable/,
  );

  sandbox.__syntheticRows = [row, row];
  await assert.rejects(
    signReceipt(ownerId, operationId, payload, adminId, result),
    /Falta el registro durable/,
  );

  sandbox.__syntheticRows = [row];
  for (const invalidKey of ["", "not-hex", "f".repeat(63)]) {
    syntheticPayrollKey = invalidKey;
    await assert.rejects(
      signReceipt(ownerId, operationId, payload, adminId, result),
      /configurar|no configurada/i,
      "signed a receipt without a valid dedicated HMAC key",
    );
  }
  syntheticPayrollKey = keyHex;
}

console.log("PASS: synthetic deposit and withdrawal receipts match canonical HMAC; wrong result and durable-row variants fail closed");
