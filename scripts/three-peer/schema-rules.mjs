import {isSchemaPeer} from './schema.mjs';

// Hand-reviewed local constraints from migrations 202611050010/12,
// 202612020006 and 202612150027. A composite FK checks the Page explicitly
// instead of executing the source trigger that fills it in during insertion.
const required = `
    SET LOCAL search_path=pg_catalog;
    ALTER TABLE public.veo_orders
        ADD CHECK (length(btrim(description)) BETWEEN 1 AND 500),
        ADD CHECK (total_minor>0 AND total_minor<=9000000000000),
        ADD CHECK (currency ~ '^[A-Z]{3}$'),
        ADD UNIQUE (id,page_id);
    ALTER TABLE public.veo_payments
        ALTER COLUMN page_id SET NOT NULL,
        ADD FOREIGN KEY (order_id,page_id) REFERENCES public.veo_orders(id,page_id),
        ADD CHECK (kind IN ('deposit','balance','full','refund')),
        ADD CHECK (amount_minor>0),
        ADD CHECK (length(btrim(reference)) BETWEEN 3 AND 160);
    CREATE UNIQUE INDEX peer_payment_reference ON public.veo_payments(page_id,lower(btrim(reference)));
    ALTER TABLE app_private.veo_calendar_messages_compact
        ADD CHECK (octet_length(message_id)>0 AND octet_length(client_psid)>0),
        ADD CONSTRAINT calendar_history_complete CHECK (
            (history_number IS NULL AND history_received IS NULL AND history_digest IS NULL AND history_evidence IS NULL)
            OR (history_number IS NOT NULL AND history_received IS NOT NULL AND history_digest IS NOT NULL
                AND octet_length(history_digest)=32 AND NOT manual_source AND get_byte(message_id,0)=1
                AND (history_evidence IS DISTINCT FROM true OR NOT outbound)));
`;

// Older fixture schemas can predate these migrations. Never interpret a
// source-provided predicate, function, index definition or trigger.
const optional = {
    settlement: "ALTER TABLE public.veo_orders ADD CHECK (settlement_tolerance_minor IN (0,200))",
    mode: "ALTER TABLE public.veo_orders ADD CHECK (deal_mode IN ('new','existing'))",
    legacy: `ALTER TABLE public.contact_verified_payments
        ADD CHECK (kind IN ('deposit','balance','full','refund')),
        ADD CHECK (amount_minor>0 AND amount_minor<=1000000000000),
        ADD CHECK (currency ~ '^[A-Z]{3}$'),
        ADD CHECK (length(btrim(reference)) BETWEEN 3 AND 160);
        CREATE UNIQUE INDEX peer_verified_reference ON public.contact_verified_payments(page_id,lower(btrim(reference)))
            WHERE voided_at IS NULL`
};

export async function installSchemaRules(peer) {
    if (!isSchemaPeer(peer)) throw Error('Expected an isolated schema peer');
    return peer.transaction(async tx=>{
        await tx.exec(required);
        const {rows:[available]}=await tx.query(`
            SELECT count(*) FILTER (WHERE attname='settlement_tolerance_minor')=1 settlement,
                count(*) FILTER (WHERE attname='deal_mode')=1 mode,
                to_regclass('public.contact_verified_payments') IS NOT NULL legacy
            FROM pg_attribute WHERE attrelid='public.veo_orders'::regclass AND NOT attisdropped`);
        for (const [rule,sql] of Object.entries(optional)) if (available[rule]) await tx.exec(sql);
        return {paymentReference:true,orderPage:true,amounts:true,calendar:true,...available};
    });
}
