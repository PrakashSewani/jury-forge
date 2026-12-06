-- Up Migration
--
-- Webhook ingest (WP 1-23; technical-approach §3.3 and §5). Expand-only: the intent a delivery was
-- mapped to, kept next to its event and action, so a delivery's outcome can be read without opening its
-- payload artefact (for example `review_requested`, `pr_closed`, `ignored:other_label`).

alter table webhook_deliveries add column intent text;
alter table webhook_deliveries add constraint webhook_deliveries_processed_has_time check (
  status = 'received' or processed_at is not null
);

-- Down Migration

alter table webhook_deliveries drop constraint webhook_deliveries_processed_has_time;
alter table webhook_deliveries drop column intent;
