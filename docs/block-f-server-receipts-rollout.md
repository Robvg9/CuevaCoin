# F-02 server receipts

Companion to Robvg9/battlecruiser#536. The existing Edge bridge issues an action- and UUID-bound HMAC only after successful CuevaCoin service RPC response. The key is a dedicated 32-byte secret, not a service-role key. Coordinate deployment with BC and provision the same secret separately; never include it in source or logs. Existing payroll paths unchanged. Do not deploy independently. Native PostgreSQL and isolated HTTP tests, plus end-to-end cutover/rollback required before production. #533 remains open.

F-03: after BC confirms the restoration, CC records the exact acknowledgement through a service-only RPC; only then issue the third receipt LIBERAR_RESTAURACION. Retry from RESTAURADO is explicitly supported. Companion F-03 SQL is in CuevaCoin #75 and BC #536.
