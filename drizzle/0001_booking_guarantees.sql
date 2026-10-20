-- Guarantees the ORM schema can't express.

-- No double booking: a staff member can't hold two confirmed bookings whose busy ranges
-- (start → end + buffer) overlap. Enforced by Postgres, so it holds under any concurrency.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_no_overlap"
  EXCLUDE USING gist ("staff_id" WITH =, tstzrange("starts_at", "blocked_until", '[)') WITH &&)
  WHERE ("status" = 'CONFIRMED');
--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_time_order"
  CHECK ("ends_at" > "starts_at" AND "blocked_until" >= "ends_at");
--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_positive"
  CHECK ("duration_min" > 0 AND "price_cents" >= 0 AND "buffer_min" >= 0);
--> statement-breakpoint
ALTER TABLE "opening_hours" ADD CONSTRAINT "opening_hours_weekday" CHECK ("weekday" BETWEEN 1 AND 7);
--> statement-breakpoint
ALTER TABLE "staff_hours" ADD CONSTRAINT "staff_hours_weekday" CHECK ("weekday" BETWEEN 1 AND 7);
--> statement-breakpoint
-- users ↔ businesses reference each other; this side is added here to keep the ORM schema acyclic.
ALTER TABLE "users" ADD CONSTRAINT "users_business_fk"
  FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE SET NULL;
